// reader-computer: show a markdown document rendered by Writer's editor UI
// inside the terminal, via headless Chrome and the kitty graphics protocol.

import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import type { HostMessage, ReaderInit, ReaderTheme, ScrollAction } from "../src/protocol.ts";
import { launchChrome, type ChromeHandle, type PageSession } from "./chrome.ts";
import type { InputEvent, Modifiers } from "./input.ts";
import { KittyPresenter, type Medium } from "./kitty.ts";
import { startServer, type FileServer } from "./server.ts";
import { Terminal } from "./terminal.ts";

const APP_DIR = fileURLToPath(new URL("../dist", import.meta.url));
const DEV_URL = "http://localhost:1431/";

const USAGE = `Usage: reader-computer <file.md | folder> [options]

Shows a markdown document rendered by Writer's editor inside a terminal that
speaks the kitty graphics protocol (kitty, Ghostty, WezTerm, Rex, ...).

Options:
  --theme light|dark   Theme (default: follows the terminal background, then macOS)
  --scale N            Device pixel ratio (default: guessed from the cell size)
  --medium M           Force image transmission: temp-file | direct
  --wheel-step PX      CSS pixels scrolled per wheel tick (default 48)
  --dev                Load the page from the Vite dev server (vp run reader#dev)
  --dump-frame FILE    Render the first frame to a PNG and exit (no terminal needed)
  --size WxH           Viewport in CSS pixels for --dump-frame (default 1000x1200)
  --log FILE           Append per-frame timings and page errors to FILE
  --record DIR         Also save every frame as DIR/frame-NNNN.png (debugging)
  --stats              Print frame size / latency stats after exit

Keys: q / Ctrl-C quit · t theme · / search, n / N next / previous, Esc close
      arrows j k PgUp PgDn Space Home End g G scroll · b / Backspace back · r reload`;

interface Options {
  target: string;
  theme?: ReaderTheme;
  scale?: number;
  medium?: Medium;
  wheelStep: number;
  dev: boolean;
  dumpFrame?: string;
  size: { width: number; height: number };
  log?: string;
  record?: string;
  stats: boolean;
}

class UsageError extends Error {}

/** Teardown that must run before anything is printed on a fatal error
 *  (restoring the terminal, killing Chrome). Each step is idempotent. */
const teardown: Array<() => void> = [];
function runTeardown() {
  for (const step of teardown.splice(0).reverse()) step();
}

function parseArgs(argv: string[]): Options {
  const options: Partial<Options> & { wheelStep: number; dev: boolean; stats: boolean } = {
    wheelStep: 48,
    dev: false,
    stats: false,
    size: { width: 1000, height: 1200 },
  };
  const value = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new UsageError(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    switch (arg) {
      case "-h":
      case "--help":
        console.log(USAGE);
        process.exit(0);
        break;
      case "--theme": {
        const theme = value(i++, arg);
        if (theme !== "light" && theme !== "dark") throw new UsageError("--theme is light or dark");
        options.theme = theme;
        break;
      }
      case "--scale":
        options.scale = Number(value(i++, arg));
        if (!(options.scale > 0)) throw new UsageError("--scale must be a positive number");
        break;
      case "--medium": {
        const medium = value(i++, arg);
        if (medium !== "temp-file" && medium !== "direct") {
          throw new UsageError("--medium is temp-file or direct");
        }
        options.medium = medium;
        break;
      }
      case "--wheel-step":
        options.wheelStep = Number(value(i++, arg));
        if (!(options.wheelStep > 0)) throw new UsageError("--wheel-step must be positive");
        break;
      case "--dev":
        options.dev = true;
        break;
      case "--dump-frame":
        options.dumpFrame = resolve(value(i++, arg));
        break;
      case "--size": {
        const match = /^(\d+)x(\d+)$/.exec(value(i++, arg));
        if (!match) throw new UsageError("--size is WIDTHxHEIGHT, e.g. 1000x1200");
        options.size = { width: Number(match[1]), height: Number(match[2]) };
        break;
      }
      case "--log":
        options.log = resolve(value(i++, arg));
        break;
      case "--record":
        options.record = resolve(value(i++, arg));
        mkdirSync(options.record, { recursive: true });
        break;
      case "--stats":
        options.stats = true;
        break;
      default:
        if (arg.startsWith("-")) throw new UsageError(`Unknown option ${arg}`);
        if (options.target) throw new UsageError("Pass one file or folder");
        options.target = arg;
    }
  }
  if (!options.target) throw new UsageError("Pass a markdown file or a folder");
  return options as Options;
}

// ---- Documents ---------------------------------------------------------------

const INDEX_NAMES = ["readme.md", "readme.markdown", "index.md", "index.markdown"];
const MARKDOWN = /\.(md|markdown)$/i;

function gitRoot(dir: string): string | null {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

function listMarkdown(root: string, limit = 200): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (found.length >= limit || depth > 3) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path, depth + 1);
      else if (MARKDOWN.test(entry.name)) found.push(relative(root, path));
      if (found.length >= limit) return;
    }
  };
  walk(root, 0);
  return found.sort();
}

/** The document to open and the root its links and images may reach, or
 *  null when a folder has no README/index (its markdown files are listed). */
function resolveDocument(target: string): { path: string; workspaceRoot: string } | null {
  const path = resolve(target);
  if (!existsSync(path)) throw new UsageError(`${target}: no such file or folder`);
  if (statSync(path).isDirectory()) {
    const index = readdirSync(path).find((name) => INDEX_NAMES.includes(name.toLowerCase()));
    if (index) return { path: join(path, index), workspaceRoot: path };
    const files = listMarkdown(path);
    console.log(
      files.length
        ? `No README.md or index.md in ${target}. Markdown files:\n\n${files.map((f) => `  ${f}`).join("\n")}\n\nOpen one with: reader-computer ${join(target, files[0]!)}`
        : `No markdown files in ${target}.`,
    );
    return null;
  }
  return { path, workspaceRoot: gitRoot(dirname(path)) ?? dirname(path) };
}

function systemTheme(): ReaderTheme {
  if (process.platform !== "darwin") return "light";
  const result = spawnSync("defaults", ["read", "-g", "AppleInterfaceStyle"], { encoding: "utf8" });
  return result.stdout.trim() === "Dark" ? "dark" : "light";
}

// ---- Page --------------------------------------------------------------------

class Log {
  private readonly path: string | undefined;
  constructor(path: string | undefined) {
    this.path = path;
  }
  write(...parts: unknown[]) {
    if (!this.path) return;
    const line = parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ");
    appendFileSync(this.path, `${new Date().toISOString()} ${line}\n`);
  }
}

interface Viewport {
  width: number;
  height: number;
  deviceScaleFactor: number;
}

const THEME_BACKGROUND: Record<ReaderTheme, { r: number; g: number; b: number; a: number }> = {
  light: { r: 255, g: 255, b: 255, a: 1 },
  dark: { r: 17, g: 17, b: 17, a: 1 },
};

async function setViewport(page: PageSession, viewport: Viewport) {
  await page.send("Emulation.setDeviceMetricsOverride", { ...viewport, mobile: false });
}

async function callReader(page: PageSession, method: string, ...args: unknown[]) {
  const argList = args.map((a) => JSON.stringify(a)).join(",");
  const result = await page.send<{ exceptionDetails?: { text: string } }>("Runtime.evaluate", {
    expression: `window.__reader.${method}(${argList})`,
  });
  if (result.exceptionDetails) {
    throw new Error(`__reader.${method} threw: ${result.exceptionDetails.text}`);
  }
}

/** Load the reader page with `init` and wait for it to mount the editor. */
async function openPage(options: {
  page: PageSession;
  url: string;
  init: ReaderInit;
  viewport: Viewport;
  log: Log;
  onMessage: (message: HostMessage) => void;
}): Promise<void> {
  const { page, url, init, viewport, log } = options;
  await Promise.all([page.send("Page.enable"), page.send("Runtime.enable")]);
  await page.send("Runtime.addBinding", { name: "__readerHost" });
  await setViewport(page, viewport);
  // Headless pages report themselves unfocused, which dims selection styles
  // and stops focus-driven behavior.
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await page.send("Emulation.setDefaultBackgroundColorOverride", {
    color: THEME_BACKGROUND[init.theme],
  });
  await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `window.__READER_INIT__ = ${JSON.stringify(init)};`,
  });

  const ready = new Promise<void>((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error("The reader page didn't load in 20 s")), 20000);
    page.on("Runtime.bindingCalled", (params) => {
      if (params.name !== "__readerHost") return;
      const message = JSON.parse(params.payload as string) as HostMessage;
      if (message.type === "ready") {
        clearTimeout(timer);
        resolveReady();
      }
      options.onMessage(message);
    });
    page.on("Runtime.exceptionThrown", (params) => {
      const details = params.exceptionDetails as {
        text: string;
        exception?: { description?: string };
      };
      const text = details.exception?.description ?? details.text;
      log.write("page exception", text);
      if (text.includes("reader:")) {
        clearTimeout(timer);
        reject(new Error(`The reader page failed: ${text}`));
      }
    });
    page.on("Runtime.consoleAPICalled", (params) => {
      const args = (params.args as Array<{ value?: unknown; description?: string }>).map(
        (a) => a.value ?? a.description,
      );
      log.write(`console.${params.type as string}`, ...args);
    });
  });
  const nav = await page.send<{ errorText?: string }>("Page.navigate", { url });
  if (nav.errorText) throw new Error(`Couldn't load ${url}: ${nav.errorText}`);
  await ready;
}

/** Resolve once the DOM has been quiet for `quietMs` (Mermaid and images
 *  render asynchronously after mount), or after `maxMs`. */
async function waitForSettle(page: PageSession, quietMs = 500, maxMs = 8000) {
  await page.send("Runtime.evaluate", {
    awaitPromise: true,
    expression: `new Promise((done) => {
      const start = performance.now();
      let timer;
      const settle = () => {
        clearTimeout(timer);
        if (performance.now() - start > ${maxMs}) return finish();
        timer = setTimeout(finish, ${quietMs});
      };
      const observer = new MutationObserver(settle);
      const finish = () => { observer.disconnect(); document.fonts.ready.then(() => done(true)); };
      observer.observe(document.body, { subtree: true, childList: true, attributes: true });
      settle();
    })`,
  });
}

// ---- Dump mode ---------------------------------------------------------------

async function dumpFrame(options: Options, doc: { path: string; workspaceRoot: string }) {
  const log = new Log(options.log);
  const server = await startServer({
    appDir: APP_DIR,
    workspaceRoot: doc.workspaceRoot,
    cors: options.dev,
  });
  const deviceScaleFactor = options.scale ?? 2;
  const chrome = await launchChrome({ deviceScaleFactor });
  try {
    const theme = options.theme ?? systemTheme();
    await openPage({
      page: chrome.page,
      url: options.dev ? DEV_URL : server.appUrl,
      init: {
        path: doc.path,
        content: readFileSync(doc.path, "utf8"),
        theme,
        fsBase: server.fsBase,
        workspaceRoot: doc.workspaceRoot,
      },
      viewport: { ...options.size, deviceScaleFactor },
      log,
      onMessage: (message) => log.write("host message", message),
    });
    await waitForSettle(chrome.page);
    const { data } = await chrome.page.send<{ data: string }>("Page.captureScreenshot", {
      format: "png",
    });
    writeFileSync(options.dumpFrame!, Buffer.from(data, "base64"));
    console.log(`Wrote ${options.dumpFrame} (${Math.round((data.length * 3) / 4 / 1024)} KB)`);
  } finally {
    chrome.kill();
    server.close();
  }
}

// ---- Interactive mode --------------------------------------------------------

interface Geometry {
  cols: number;
  rows: number;
  cell: { width: number; height: number };
  /** The cell grid in device pixels: what each frame is rendered at. */
  gridWidth: number;
  gridHeight: number;
  viewport: Viewport;
}

function computeGeometry(
  cols: number,
  rows: number,
  cell: { width: number; height: number },
  scale: number | undefined,
): Geometry {
  // Terminals report device pixels; Retina cells are roughly twice the
  // ~8×16 of a 1x display.
  const deviceScaleFactor = scale ?? (cell.height >= 24 ? 2 : 1);
  const gridWidth = cols * cell.width;
  const gridHeight = rows * cell.height;
  return {
    cols,
    rows,
    cell,
    gridWidth,
    gridHeight,
    viewport: {
      width: Math.max(1, Math.round(gridWidth / deviceScaleFactor)),
      height: Math.max(1, Math.round(gridHeight / deviceScaleFactor)),
      deviceScaleFactor,
    },
  };
}

const KEY_CODES: Record<string, { code: string; vk: number }> = {
  ArrowUp: { code: "ArrowUp", vk: 38 },
  ArrowDown: { code: "ArrowDown", vk: 40 },
  ArrowLeft: { code: "ArrowLeft", vk: 37 },
  ArrowRight: { code: "ArrowRight", vk: 39 },
  PageUp: { code: "PageUp", vk: 33 },
  PageDown: { code: "PageDown", vk: 34 },
  Home: { code: "Home", vk: 36 },
  End: { code: "End", vk: 35 },
};

/** Reader keys that scroll, as page scroll actions (animated by the page). */
const SCROLL_KEYS: Record<string, ScrollAction> = {
  ArrowDown: { kind: "lines", delta: 1 },
  ArrowUp: { kind: "lines", delta: -1 },
  j: { kind: "lines", delta: 1 },
  k: { kind: "lines", delta: -1 },
  PageDown: { kind: "pages", delta: 1 },
  PageUp: { kind: "pages", delta: -1 },
  " ": { kind: "pages", delta: 1 },
  "shift+space": { kind: "pages", delta: -1 },
  Home: { kind: "edge", edge: "top" },
  g: { kind: "edge", edge: "top" },
  End: { kind: "edge", edge: "bottom" },
  G: { kind: "edge", edge: "bottom" },
};

function cdpModifiers(mods: Modifiers): number {
  return (mods.alt ? 1 : 0) | (mods.ctrl ? 2 : 0) | (mods.meta ? 4 : 0) | (mods.shift ? 8 : 0);
}

const MOUSE_BUTTONS = ["left", "middle", "right", "none"] as const;
const BUTTON_MASKS = [1, 4, 2, 0];

type InputTask =
  | { kind: "wheel"; x: number; y: number; dx: number; dy: number; modifiers: number }
  | { kind: "move"; params: Record<string, unknown> }
  | { kind: "scroll"; action: ScrollAction }
  | { kind: "run"; run: () => Promise<unknown> };

function percentile(values: number[], p: number): number {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

async function interactive(options: Options, doc: { path: string; workspaceRoot: string }) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new UsageError("stdin and stdout must be a terminal (or use --dump-frame FILE)");
  }
  const log = new Log(options.log);
  const terminal = new Terminal(process.stdin, process.stdout);
  let chrome: ChromeHandle | null = null;
  let server: FileServer | null = null;
  let presenter: KittyPresenter | null = null;
  let exiting = false;
  const frameStats = { count: 0, pngBytes: [] as number[], writeMs: [] as number[] };
  const latencies: number[] = [];

  const cleanup = () => {
    terminal.restore();
    presenter?.cleanup();
    chrome?.kill();
    server?.close();
  };
  const exit = (code: number, message?: string) => {
    if (exiting) return;
    exiting = true;
    cleanup();
    if (message) console.error(message);
    if (options.stats && presenter) {
      const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
      console.error(
        [
          `medium: ${presenter.medium}`,
          `frames: ${frameStats.count}`,
          `png bytes: avg ${Math.round(avg(frameStats.pngBytes))}, max ${Math.max(0, ...frameStats.pngBytes)}`,
          `terminal write: avg ${avg(frameStats.writeMs).toFixed(1)} ms`,
          `input → frame on screen: p50 ${percentile(latencies, 50).toFixed(1)} ms, p95 ${percentile(latencies, 95).toFixed(1)} ms (n=${latencies.length})`,
        ].join("\n"),
      );
    }
    process.exit(code);
  };
  teardown.push(cleanup);
  process.on("exit", cleanup);
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const) {
    process.on(signal, () => exit(code));
  }
  process.on("uncaughtException", (error) => exit(1, `reader-computer: ${error.stack ?? error}`));
  process.on("unhandledRejection", (error) =>
    exit(1, `reader-computer: ${(error as Error)?.stack ?? String(error)}`),
  );

  // The server starts while the terminal answers its queries; Chrome waits
  // for them, since its scale factor comes from the cell size.
  const serverPromise = startServer({
    appDir: APP_DIR,
    workspaceRoot: doc.workspaceRoot,
    cors: options.dev,
  });
  serverPromise.then((s) => (server = s)).catch(() => {});

  terminal.enter();
  const { caps, typed } = await terminal.query();
  log.write("terminal caps", caps);
  if (!caps.kittyGraphics) {
    exit(
      1,
      "reader-computer: this terminal didn't answer the kitty graphics query. Use a terminal " +
        "with kitty graphics support (kitty, Ghostty, WezTerm, Rex), or --dump-frame FILE.",
    );
    return;
  }
  presenter = new KittyPresenter(options.medium ?? (caps.tempFile ? "temp-file" : "direct"));
  terminal.addTeardown(presenter.deleteAll);

  const initialCell = caps.cell ??
    (caps.window
      ? {
          width: Math.floor(caps.window.width / caps.cols),
          height: Math.floor(caps.window.height / caps.rows),
        }
      : null) ?? { width: 8, height: 16 };
  let geometry = computeGeometry(caps.cols, caps.rows, initialCell, options.scale);
  log.write("geometry", geometry, "medium", presenter.medium);

  let theme: ReaderTheme =
    options.theme ??
    (caps.backgroundLuminance !== null
      ? caps.backgroundLuminance < 0.5
        ? "dark"
        : "light"
      : systemTheme());

  // Chrome's scale factor can't change after launch, so later geometry (a
  // resize, a font zoom, a move to another display) keeps it; the terminal
  // scales the frame to the cell grid if the display density changed.
  const scale = geometry.viewport.deviceScaleFactor;
  const chromePromise = launchChrome({ deviceScaleFactor: scale });
  chromePromise.then((c) => (chrome = c)).catch(() => {});
  [chrome, server] = await Promise.all([chromePromise, serverPromise]);
  const { page } = chrome;
  chrome.cdp.on("__closed", () => exit(1, "reader-computer: Chrome exited unexpectedly"));

  let current = { path: doc.path, content: readFileSync(doc.path, "utf8") };
  const history: Array<typeof current> = [];

  const notice = (text: string) => void callReader(page, "notice", text).catch(() => {});

  const navigate = (path: string, anchor?: string) => {
    let content: string;
    try {
      content = readFileSync(path, "utf8");
    } catch (error) {
      notice(`Couldn't open ${relative(doc.workspaceRoot, path)}: ${(error as Error).message}`);
      return;
    }
    history.push(current);
    current = { path, content };
    void callReader(page, "load", { path, content, ...(anchor ? { anchor } : {}) });
  };

  /** OSC 52 reaches the clipboard of the machine the terminal runs on (also
   *  over SSH); a local macOS session also gets pbcopy, for terminals that
   *  gate or ignore OSC 52. */
  const copyToClipboard = (text: string) => {
    terminal.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`);
    if (process.platform === "darwin" && !process.env.SSH_CONNECTION) {
      const pbcopy = spawn("pbcopy", [], { stdio: ["pipe", "ignore", "ignore"] });
      pbcopy.on("error", (error) => log.write("pbcopy failed", String(error)));
      pbcopy.stdin.end(text);
    }
  };

  const onMessage = (message: HostMessage) => {
    log.write("host message", message);
    switch (message.type) {
      case "navigate":
        navigate(message.path, message.anchor);
        break;
      case "open-url":
      case "open-path": {
        const target = message.type === "open-url" ? message.url : message.path;
        const opener = process.platform === "darwin" ? "open" : "xdg-open";
        spawn(opener, [target], { detached: true, stdio: "ignore" }).unref();
        notice(`Opened ${target}`);
        break;
      }
      case "notice":
        notice(message.text);
        break;
      case "selection":
        copyToClipboard(message.text);
        notice(`Copied ${message.text.length} characters`);
        break;
      case "ready":
        break;
    }
  };

  await openPage({
    page,
    url: options.dev ? DEV_URL : server.appUrl,
    init: {
      path: current.path,
      content: current.content,
      theme,
      fsBase: server.fsBase,
      workspaceRoot: doc.workspaceRoot,
    },
    viewport: geometry.viewport,
    log,
    onMessage,
  });

  // ---- Frames ----

  // Set when input arrives; the next frame written closes the measurement.
  // Input that changes nothing on screen produces no frame, so an open
  // measurement expires instead of being closed by an unrelated later frame.
  let inputAt: number | null = null;
  let inputExpiry: ReturnType<typeof setTimeout> | undefined;
  const markInput = () => {
    if (inputAt !== null) return;
    inputAt = performance.now();
    inputExpiry = setTimeout(() => (inputAt = null), 250);
  };

  // Frame pacing. The terminal confirms each frame (`OK`) once it has
  // decoded and placed it. One frame is in the terminal and at most one
  // waits here unacknowledged, which holds Chrome's screencast: Chrome renders
  // the next frame while the terminal decodes this one, and a terminal slower
  // than Chrome drops frames instead of falling behind.
  const FRAME_TIMEOUT_MS = 250;
  interface Frame {
    data: string;
    sessionId: number;
  }
  let inFlight: {
    id: number;
    sentAt: number;
    inputAt: number | null;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  let waiting: Frame | null = null;
  const ackFrame = (frame: Frame) =>
    void page.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => {});

  const present = (frame: Frame) => {
    const start = performance.now();
    const { data, stats } = presenter!.frame(frame.data, geometry.cols, geometry.rows);
    terminal.write(data);
    const end = performance.now();
    frameStats.count++;
    frameStats.pngBytes.push(stats.pngBytes);
    frameStats.writeMs.push(end - start);
    const frameInputAt = inputAt;
    if (inputAt !== null) {
      inputAt = null;
      clearTimeout(inputExpiry);
    }
    inFlight = {
      id: stats.id,
      sentAt: end,
      inputAt: frameInputAt,
      timer: setTimeout(() => frameDone(stats.id, "timeout"), FRAME_TIMEOUT_MS),
    };
    log.write(
      "frame",
      `png=${stats.pngBytes}B wire=${stats.wireBytes}B write=${(end - start).toFixed(1)}ms`,
    );
    if (options.record) {
      const name = `frame-${String(frameStats.count).padStart(4, "0")}.png`;
      writeFileSync(join(options.record, name), Buffer.from(frame.data, "base64"));
    }
    ackFrame(frame);
  };

  const frameDone = (id: number, reply: string) => {
    if (inFlight?.id !== id) return;
    clearTimeout(inFlight.timer);
    const now = performance.now();
    let latency = "";
    if (reply === "OK" && inFlight.inputAt !== null) {
      latencies.push(now - inFlight.inputAt);
      latency = ` latency=${(now - inFlight.inputAt).toFixed(1)}ms`;
    }
    log.write(`frame ${reply} after ${(now - inFlight.sentAt).toFixed(1)}ms${latency}`);
    inFlight = null;
    if (waiting) {
      const next = waiting;
      waiting = null;
      present(next);
    }
  };

  page.on("Page.screencastFrame", (params) => {
    const frame = { data: params.data as string, sessionId: params.sessionId as number };
    if (!inFlight) return present(frame);
    // Normally Chrome holds further frames until `waiting` is acked; a
    // screencast restart (resize) can still deliver one, and only the newest
    // is worth showing.
    if (waiting) ackFrame(waiting);
    waiting = frame;
  });

  const startScreencast = () =>
    page.send("Page.startScreencast", {
      format: "png",
      maxWidth: geometry.gridWidth,
      maxHeight: geometry.gridHeight,
      everyNthFrame: 1,
    });
  await startScreencast();

  const sameGeometry = (a: Geometry, b: Geometry) =>
    a.cols === b.cols &&
    a.rows === b.rows &&
    a.cell.width === b.cell.width &&
    a.cell.height === b.cell.height;
  // A resize arrives as SIGWINCH and then, for font changes, a new cell size;
  // both request a geometry. One loop applies them in order and always ends
  // on the latest, so screencast stop/start pairs never interleave.
  let wantedGeometry = geometry;
  let applyingGeometry = false;
  const applyGeometry = async (next: Geometry) => {
    wantedGeometry = next;
    if (applyingGeometry) return;
    applyingGeometry = true;
    try {
      while (!sameGeometry(wantedGeometry, geometry)) {
        geometry = wantedGeometry;
        log.write("geometry", geometry);
        await page.send("Page.stopScreencast");
        await setViewport(page, geometry.viewport);
        await startScreencast();
      }
    } finally {
      applyingGeometry = false;
    }
  };

  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  process.on("SIGWINCH", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const { cols, rows } = terminal.size;
      terminal.requestCellSize();
      void applyGeometry(computeGeometry(cols, rows, geometry.cell, scale));
    }, 30);
  });

  // ---- Input ----

  const queue: InputTask[] = [];
  let pumping = false;
  const pump = async () => {
    if (pumping) return;
    pumping = true;
    while (queue.length) {
      const task = queue.shift()!;
      try {
        if (task.kind === "wheel") {
          await page.send("Input.dispatchMouseEvent", {
            type: "mouseWheel",
            x: task.x,
            y: task.y,
            deltaX: task.dx,
            deltaY: task.dy,
            modifiers: task.modifiers,
          });
        } else if (task.kind === "scroll") {
          await callReader(page, "scroll", task.action);
        } else if (task.kind === "move") {
          await page.send("Input.dispatchMouseEvent", task.params);
        } else {
          await task.run();
        }
      } catch (error) {
        log.write("input error", String(error));
      }
    }
    pumping = false;
  };
  /** Queue input for Chrome in order; consecutive wheel ticks merge and
   *  consecutive moves collapse to the latest, so a fast trackpad never
   *  builds a backlog. */
  const enqueue = (task: InputTask) => {
    const last = queue.at(-1);
    if (task.kind === "wheel" && last?.kind === "wheel") {
      last.dx += task.dx;
      last.dy += task.dy;
      last.x = task.x;
      last.y = task.y;
    } else if (
      task.kind === "scroll" &&
      last?.kind === "scroll" &&
      task.action.kind === last.action.kind &&
      "delta" in task.action &&
      "delta" in last.action
    ) {
      last.action.delta += task.action.delta;
    } else if (task.kind === "move" && last?.kind === "move") {
      last.params = task.params;
    } else {
      queue.push(task);
    }
    void pump();
  };
  const run = (fn: () => Promise<unknown>) => enqueue({ kind: "run", run: fn });

  const pressKey = (key: string, mods: Modifiers) => {
    const info = KEY_CODES[key];
    if (!info) return;
    const base = {
      key,
      code: info.code,
      windowsVirtualKeyCode: info.vk,
      nativeVirtualKeyCode: info.vk,
      modifiers: cdpModifiers(mods),
    };
    run(async () => {
      await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
      await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    });
  };

  /** Terminal mouse coordinates → CSS pixels in the page. */
  const toPage = (x: number, y: number) => {
    const { cell, gridWidth, gridHeight, viewport } = geometry;
    const px = caps.pixelMouse ? x : (x - 0.5) * cell.width;
    const py = caps.pixelMouse ? y : (y - 0.5) * cell.height;
    return {
      x: Math.max(0, Math.min(viewport.width - 1, (px * viewport.width) / gridWidth)),
      y: Math.max(0, Math.min(viewport.height - 1, (py * viewport.height) / gridHeight)),
    };
  };

  let lastPress = { time: 0, x: 0, y: 0, button: -1, count: 0 };
  let heldButton = -1;
  let clickCount = 1;
  let search: { query: string; prompt: boolean } | null = null;

  const toggleTheme = () => {
    theme = theme === "light" ? "dark" : "light";
    run(async () => {
      await page.send("Emulation.setDefaultBackgroundColorOverride", {
        color: THEME_BACKGROUND[theme],
      });
      await callReader(page, "setTheme", theme);
    });
  };

  const handleSearchKey = (key: string, mods: Modifiers): boolean => {
    if (!search?.prompt) return false;
    if (key === "Escape") {
      search = null;
      run(() => callReader(page, "closeSearch"));
    } else if (key === "Enter") {
      search.prompt = false;
    } else if (key === "Backspace") {
      search.query = search.query.slice(0, -1);
      const query = search.query;
      run(() => callReader(page, "search", query));
    } else if (key.length >= 1 && Array.from(key).length === 1 && !mods.ctrl && !mods.alt) {
      search.query += key;
      const query = search.query;
      run(() => callReader(page, "search", query));
    } else {
      return false;
    }
    return true;
  };

  const handleKey = (key: string, mods: Modifiers) => {
    if (mods.ctrl && key === "c") return exit(0);
    if (handleSearchKey(key, mods)) return;
    if (mods.ctrl || mods.alt || mods.meta) {
      if (KEY_CODES[key]) pressKey(key, mods);
      return;
    }
    switch (key) {
      case "q":
        return exit(0);
      case "t":
        return toggleTheme();
      case "/":
        search = { query: "", prompt: true };
        return run(() => callReader(page, "search", ""));
      case "n":
      case "N":
        if (search) run(() => callReader(page, "searchStep", key === "n" ? 1 : -1));
        return;
      case "Escape":
        if (search) {
          search = null;
          run(() => callReader(page, "closeSearch"));
        }
        return;
      case "b":
      case "Backspace": {
        const previous = history.pop();
        if (!previous) return notice("No previous document");
        current = previous;
        return run(() => callReader(page, "load", previous));
      }
      case "r":
        try {
          current = { path: current.path, content: readFileSync(current.path, "utf8") };
        } catch (error) {
          return notice(`Couldn't reload: ${(error as Error).message}`);
        }
        return run(() => callReader(page, "load", current));
      default: {
        const action = SCROLL_KEYS[key === " " && mods.shift ? "shift+space" : key];
        if (action) enqueue({ kind: "scroll", action: { ...action } });
        else pressKey(key, mods);
      }
    }
  };

  const handleMouse = (event: Extract<InputEvent, { kind: "mouse" }>) => {
    const { x, y } = toPage(event.x, event.y);
    const modifiers = cdpModifiers(event.mods);
    if (event.action === "wheel" && (event.wheel === "up" || event.wheel === "down")) {
      // Vertical wheel scrolls the document through the page's smooth
      // scroller rather than as a raw wheel event that jumps a whole step.
      const delta = event.wheel === "up" ? -options.wheelStep : options.wheelStep;
      enqueue({ kind: "scroll", action: { kind: "pixels", delta } });
      return;
    }
    if (event.action === "wheel") {
      const step = options.wheelStep;
      enqueue({
        kind: "wheel",
        x,
        y,
        dx: event.wheel === "left" ? -step : event.wheel === "right" ? step : 0,
        dy: event.wheel === "up" ? -step : event.wheel === "down" ? step : 0,
        modifiers,
      });
      return;
    }
    if (event.action === "move") {
      const button = heldButton >= 0 ? heldButton : 3;
      enqueue({
        kind: "move",
        params: {
          type: "mouseMoved",
          x,
          y,
          modifiers,
          button: MOUSE_BUTTONS[button],
          buttons: BUTTON_MASKS[button],
        },
      });
      return;
    }
    if (event.action === "press") {
      const now = performance.now();
      const near = Math.abs(x - lastPress.x) < 5 && Math.abs(y - lastPress.y) < 5;
      clickCount =
        near && event.button === lastPress.button && now - lastPress.time < 400
          ? Math.min(3, lastPress.count + 1)
          : 1;
      lastPress = { time: now, x, y, button: event.button, count: clickCount };
      heldButton = event.button;
    } else {
      heldButton = -1;
    }
    const params = {
      type: event.action === "press" ? "mousePressed" : "mouseReleased",
      x,
      y,
      modifiers,
      button: MOUSE_BUTTONS[event.button],
      buttons: event.action === "press" ? BUTTON_MASKS[event.button] : 0,
      clickCount,
    };
    run(() => page.send("Input.dispatchMouseEvent", params));
  };

  const handleEvents = (events: InputEvent[]) => {
    for (const event of events) {
      if (event.kind === "report") {
        if (event.type === "kitty-graphics") {
          frameDone(event.id, event.message);
        } else if (event.type === "cell-size") {
          const { cols, rows } = terminal.size;
          void applyGeometry(
            computeGeometry(cols, rows, { width: event.width, height: event.height }, scale),
          );
        }
        continue;
      }
      if (event.kind === "key") {
        markInput();
        handleKey(event.key, event.mods);
      } else {
        if (event.action !== "move") markInput();
        handleMouse(event);
      }
    }
  };
  terminal.listen(handleEvents);
  if (typed.length) handleEvents(typed);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options.dev && !existsSync(join(APP_DIR, "index.html"))) {
    throw new UsageError(
      `The reader page isn't built (${APP_DIR} missing). Run: vp run reader#build`,
    );
  }
  const doc = resolveDocument(options.target);
  if (!doc) return;
  if (options.dumpFrame) await dumpFrame(options, doc);
  else await interactive(options, doc);
}

main().catch((error: unknown) => {
  runTeardown();
  if (error instanceof UsageError) {
    console.error(`reader-computer: ${error.message}\n\n${USAGE}`);
    process.exit(2);
  }
  console.error(`reader-computer: ${(error as Error)?.stack ?? String(error)}`);
  process.exit(1);
});
