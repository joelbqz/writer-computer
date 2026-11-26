// Headless Chrome over the DevTools protocol, spoken on the `--remote-debugging-pipe`
// file descriptors (3 = commands in, 4 = responses out, NUL-delimited JSON).
// A pipe needs no port, no WebSocket and no discovery, and Chrome exits on its
// own when the pipe closes, so a crashed CLI can't leave it running.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";

const CHROME_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

export function findChrome(): string {
  const fromEnv = process.env.READER_CHROME;
  if (fromEnv) {
    if (!existsSync(fromEnv)) throw new Error(`READER_CHROME=${fromEnv} does not exist`);
    return fromEnv;
  }
  const found = CHROME_CANDIDATES.find((path) => existsSync(path));
  if (!found) {
    throw new Error(
      "Google Chrome not found. Install it or point READER_CHROME at a Chrome/Chromium binary.",
    );
  }
  return found;
}

type Params = Record<string, unknown>;
type EventHandler = (params: Params, sessionId: string | undefined) => void;

interface Pending {
  method: string;
  resolve: (result: Params) => void;
  reject: (error: Error) => void;
}

export class Cdp {
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private handlers = new Map<string, Set<EventHandler>>();
  private buffer = "";
  private closedError: Error | null = null;
  private readonly input: Writable;

  constructor(input: Writable, output: Readable) {
    this.input = input;
    output.setEncoding("utf8");
    output.on("data", (chunk: string) => this.onData(chunk));
    output.on("close", () => this.close(new Error("Chrome closed the DevTools pipe")));
  }

  private onData(chunk: string) {
    this.buffer += chunk;
    let end: number;
    while ((end = this.buffer.indexOf("\0")) !== -1) {
      const raw = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      this.dispatch(JSON.parse(raw) as Params);
    }
  }

  private dispatch(message: Params) {
    const id = message.id as number | undefined;
    if (id !== undefined) {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      const error = message.error as { message: string } | undefined;
      if (error) pending.reject(new Error(`${pending.method}: ${error.message}`));
      else pending.resolve((message.result as Params) ?? {});
      return;
    }
    const method = message.method as string;
    const handlers = this.handlers.get(method);
    if (!handlers) return;
    for (const handler of handlers) {
      handler((message.params as Params) ?? {}, message.sessionId as string | undefined);
    }
  }

  close(error: Error) {
    if (this.closedError) return;
    this.closedError = error;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    for (const handler of this.handlers.get("__closed") ?? []) handler({}, undefined);
  }

  get closed(): boolean {
    return this.closedError !== null;
  }

  send<T = Params>(method: string, params: Params = {}, sessionId?: string): Promise<T> {
    if (this.closedError) return Promise.reject(this.closedError);
    const id = this.nextId++;
    const message = JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) });
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, resolve: resolve as (r: Params) => void, reject });
      this.input.write(message + "\0");
    });
  }

  /** Subscribe to a CDP event; `"__closed"` fires once when the pipe dies. */
  on(method: string, handler: EventHandler): () => void {
    let set = this.handlers.get(method);
    if (!set) this.handlers.set(method, (set = new Set()));
    set.add(handler);
    return () => set.delete(handler);
  }
}

/** A CDP client bound to one page session. */
export class PageSession {
  readonly cdp: Cdp;
  readonly sessionId: string;

  constructor(cdp: Cdp, sessionId: string) {
    this.cdp = cdp;
    this.sessionId = sessionId;
  }

  send<T = Params>(method: string, params: Params = {}): Promise<T> {
    return this.cdp.send<T>(method, params, this.sessionId);
  }

  on(method: string, handler: (params: Params) => void): () => void {
    return this.cdp.on(method, (params, sessionId) => {
      if (sessionId === this.sessionId) handler(params);
    });
  }
}

export interface ChromeHandle {
  cdp: Cdp;
  page: PageSession;
  process: ChildProcess;
  /** Kill Chrome and remove its profile. Safe to call more than once, and
   *  synchronous so it can run from a process `exit` handler. */
  kill(): void;
}

/** `deviceScaleFactor` is fixed at launch: screencast frames are captured at
 *  the browser's own scale factor and ignore `Emulation` overrides, so a
 *  Retina terminal needs Chrome started at 2x to get 2x frames. */
export async function launchChrome(options: { deviceScaleFactor: number }): Promise<ChromeHandle> {
  const binary = findChrome();
  const profile = mkdtempSync(join(tmpdir(), "reader-computer-chrome-"));
  const child = spawn(
    binary,
    [
      "--headless=new",
      "--remote-debugging-pipe",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-sync",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-default-apps",
      "--disable-renderer-backgrounding",
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      // Wheel and key scrolls land in one frame instead of an animation:
      // each terminal frame costs a full PNG, so fewer, final frames win.
      "--disable-smooth-scrolling",
      "--hide-scrollbars",
      "--mute-audio",
      "--force-color-profile=srgb",
      `--force-device-scale-factor=${options.deviceScaleFactor}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] },
  );

  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    // Keep only the tail; it's surfaced if Chrome fails to start.
    stderr = (stderr + chunk).slice(-4000);
  });

  const pipeIn = child.stdio[3] as Writable;
  const pipeOut = child.stdio[4] as Readable;
  const cdp = new Cdp(pipeIn, pipeOut);

  let killed = false;
  const kill = () => {
    if (killed) return;
    killed = true;
    cdp.close(new Error("Chrome was shut down"));
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    // Chrome may still be flushing its profile for a moment after SIGKILL.
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };
  child.on("exit", () => cdp.close(new Error(`Chrome exited. ${stderr.trim()}`)));

  try {
    const { targetInfos } = await cdp.send<{
      targetInfos: Array<{ targetId: string; type: string }>;
    }>("Target.getTargets");
    let targetId = targetInfos.find((t) => t.type === "page")?.targetId;
    if (!targetId) {
      ({ targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", {
        url: "about:blank",
      }));
    }
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    return { cdp, page: new PageSession(cdp, sessionId), process: child, kill };
  } catch (error) {
    kill();
    throw error;
  }
}
