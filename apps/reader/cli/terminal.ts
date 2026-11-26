// Owns the controlling terminal: raw mode, the alt screen and input modes,
// capability queries, and a restore path that is synchronous and idempotent
// so it can run from signal and crash handlers.

import { unlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InputParser, type InputEvent } from "./input.ts";

export interface TerminalCaps {
  cols: number;
  rows: number;
  /** Cell size in device pixels, or null if the terminal didn't say. */
  cell: { width: number; height: number } | null;
  /** Text area size in device pixels from CSI 14 t, or null. */
  window: { width: number; height: number } | null;
  kittyGraphics: boolean;
  /** The terminal read an image from a temp file we named (`t=t`). */
  tempFile: boolean;
  /** SGR-pixels mouse reporting (mode 1016) is supported. */
  pixelMouse: boolean;
  kittyKeyboard: boolean;
  /** Relative luminance (0–1) of the terminal background, if it answered OSC 11. */
  backgroundLuminance: number | null;
}

const ESC = "\x1b";
const APC = (body: string) => `${ESC}_G${body}${ESC}\\`;

/** Every mode the reader turns on, paired with how to turn it off. */
const ENTER_SEQUENCE =
  `${ESC}[?1049h` + // alt screen
  `${ESC}[?25l` + // hide cursor
  `${ESC}[2J` +
  `${ESC}[?1000h${ESC}[?1002h${ESC}[?1003h` + // press/release, drag, any-motion
  `${ESC}[?1006h`; // SGR encoding
const PIXEL_MOUSE_ON = `${ESC}[?1016h`;
const KITTY_KEYBOARD_PUSH = `${ESC}[>1u`; // disambiguate escape codes
const RESTORE_SEQUENCE =
  `${ESC}[?1016l${ESC}[?1006l${ESC}[?1003l${ESC}[?1002l${ESC}[?1000l` +
  `${ESC}[?25h` +
  `${ESC}[?1049l`;
const KITTY_KEYBOARD_POP = `${ESC}[<u`;

const PROBE_DIRECT_ID = 7311;
const PROBE_FILE_ID = 7312;

export class Terminal {
  readonly parser = new InputParser();
  private entered = false;
  private kittyKeyboardPushed = false;
  private onEvents: ((events: InputEvent[]) => void) | null = null;
  private escTimer: ReturnType<typeof setTimeout> | undefined;
  /** Extra teardown escapes (e.g. deleting our images), run before leaving
   *  the alt screen. */
  private teardown: string[] = [];
  private readonly stdin: NodeJS.ReadStream;
  private readonly stdout: NodeJS.WriteStream;

  /** File descriptor of `stdout`, for the synchronous writes restore needs. */
  private readonly outFd: number;

  constructor(stdin: NodeJS.ReadStream, stdout: NodeJS.WriteStream, outFd = 1) {
    this.stdin = stdin;
    this.stdout = stdout;
    this.outFd = outFd;
  }

  get size(): { cols: number; rows: number } {
    return { cols: this.stdout.columns, rows: this.stdout.rows };
  }

  /** Raw mode + alt screen + mouse. Input is parsed from here on. */
  enter() {
    if (this.entered) return;
    this.entered = true;
    this.stdin.setRawMode(true);
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => this.onData(chunk));
    this.stdin.resume();
    this.writeSync(ENTER_SEQUENCE);
  }

  private onData(chunk: string) {
    clearTimeout(this.escTimer);
    const events = this.parser.feed(chunk);
    if (events.length) this.onEvents?.(events);
    if (this.parser.hasPending) {
      // A lone ESC with nothing after it within 30 ms is the Escape key.
      this.escTimer = setTimeout(() => {
        const flushed = this.parser.flush();
        if (flushed.length) this.onEvents?.(flushed);
      }, 30);
    }
  }

  /** Route parsed input to `handler` (replaces the previous handler). */
  listen(handler: (events: InputEvent[]) => void) {
    this.onEvents = handler;
  }

  /** Ask the terminal about itself. Replies arrive on stdin; DA1 is sent
   *  last as a sentinel since every terminal answers it. Keys typed while
   *  waiting are returned so the caller can replay them. */
  async query(timeoutMs = 1000): Promise<{ caps: TerminalCaps; typed: InputEvent[] }> {
    const probeFile = join(tmpdir(), `tty-graphics-protocol-reader-probe-${process.pid}.rgb`);
    writeFileSync(probeFile, Buffer.from([0, 0, 0]));
    const { cols, rows } = this.size;
    const caps: TerminalCaps = {
      cols,
      rows,
      cell: null,
      window: null,
      kittyGraphics: false,
      tempFile: false,
      pixelMouse: false,
      kittyKeyboard: false,
      backgroundLuminance: null,
    };
    const typed: InputEvent[] = [];

    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      this.listen((events) => {
        for (const event of events) {
          if (event.kind !== "report") {
            typed.push(event);
            continue;
          }
          switch (event.type) {
            case "cell-size":
              if (event.width > 0 && event.height > 0) caps.cell = event;
              break;
            case "window-size":
              if (event.width > 0 && event.height > 0) caps.window = event;
              break;
            case "kitty-graphics":
              if (event.id === PROBE_DIRECT_ID) caps.kittyGraphics = event.ok;
              if (event.id === PROBE_FILE_ID) caps.tempFile = event.ok;
              break;
            case "decrqm":
              if (event.mode === 1016) caps.pixelMouse = event.value === 1 || event.value === 2;
              break;
            case "kitty-keyboard":
              caps.kittyKeyboard = true;
              break;
            case "background":
              caps.backgroundLuminance = 0.2126 * event.r + 0.7152 * event.g + 0.0722 * event.b;
              break;
            case "da1":
              clearTimeout(timer);
              resolve();
              break;
          }
        }
      });
      this.writeSync(
        `${ESC}[14t` +
          `${ESC}[16t` +
          `${ESC}[?1016$p` +
          `${ESC}[?u` +
          APC(`i=${PROBE_DIRECT_ID},s=1,v=1,a=q,t=d,f=24;AAAA`) +
          APC(
            `i=${PROBE_FILE_ID},s=1,v=1,a=q,t=t,f=24;${Buffer.from(probeFile).toString("base64")}`,
          ) +
          `${ESC}]11;?${ESC}\\` +
          `${ESC}[c`,
      );
    });
    this.listen(() => {});
    try {
      unlinkSync(probeFile);
    } catch {
      // The terminal deletes `t=t` files once it has read them.
    }

    if (caps.pixelMouse) this.writeSync(PIXEL_MOUSE_ON);
    if (caps.kittyKeyboard) {
      this.writeSync(KITTY_KEYBOARD_PUSH);
      this.kittyKeyboardPushed = true;
    }
    return { caps, typed };
  }

  /** Re-request the cell size (after a resize or font zoom). The reply comes
   *  back through the input handler as a `cell-size` report. */
  requestCellSize() {
    this.write(`${ESC}[16t`);
  }

  addTeardown(sequence: string) {
    this.teardown.push(sequence);
  }

  write(data: string | Buffer, callback?: () => void) {
    if (!this.stdout.write(data) && callback) {
      this.stdout.once("drain", callback);
    } else if (callback) {
      queueMicrotask(callback);
    }
  }

  private writeSync(data: string) {
    writeSync(this.outFd, data);
  }

  /** Put the terminal back the way we found it. Synchronous and idempotent. */
  restore() {
    if (!this.entered) return;
    this.entered = false;
    clearTimeout(this.escTimer);
    try {
      this.writeSync(
        this.teardown.join("") +
          (this.kittyKeyboardPushed ? KITTY_KEYBOARD_POP : "") +
          RESTORE_SEQUENCE,
      );
    } catch {
      // stdout is gone (terminal closed); nothing left to restore.
    }
    try {
      this.stdin.setRawMode(false);
    } catch {
      // Same as above.
    }
    this.stdin.pause();
  }
}
