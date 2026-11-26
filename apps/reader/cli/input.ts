// Parser for what a terminal sends on stdin in raw mode: keys (legacy and
// kitty keyboard protocol), SGR mouse reports, and replies to the queries the
// CLI sends (window/cell size, DA1, DECRQM, kitty graphics and keyboard).
// Stateful only to carry an incomplete escape sequence across reads.

export interface Modifiers {
  shift: boolean;
  alt: boolean;
  ctrl: boolean;
  meta: boolean;
}

export type InputEvent =
  | { kind: "key"; key: string; mods: Modifiers }
  | {
      kind: "mouse";
      /** 0 left, 1 middle, 2 right, 3 none (motion without a button). */
      button: number;
      action: "press" | "release" | "move" | "wheel";
      /** Wheel direction for `wheel`: up / down / left / right. */
      wheel?: "up" | "down" | "left" | "right";
      x: number;
      y: number;
      mods: Modifiers;
    }
  | { kind: "report"; type: "cell-size" | "window-size"; width: number; height: number }
  | { kind: "report"; type: "da1" }
  | { kind: "report"; type: "decrqm"; mode: number; value: number }
  | { kind: "report"; type: "kitty-keyboard"; flags: number }
  /** OSC 11 reply: the terminal's background color, channels 0–1. */
  | { kind: "report"; type: "background"; r: number; g: number; b: number }
  | { kind: "report"; type: "kitty-graphics"; id: number; ok: boolean; message: string };

const NO_MODS: Modifiers = { shift: false, alt: false, ctrl: false, meta: false };

/** CSI-u / xterm modifier parameter (1 + bitmask) → modifiers. */
function parseModParam(param: number | undefined): Modifiers {
  if (!param || param <= 1) return NO_MODS;
  const bits = param - 1;
  return {
    shift: (bits & 1) !== 0,
    alt: (bits & 2) !== 0,
    ctrl: (bits & 4) !== 0,
    meta: (bits & 8) !== 0,
  };
}

const CSI_LETTER_KEYS: Record<string, string> = {
  A: "ArrowUp",
  B: "ArrowDown",
  C: "ArrowRight",
  D: "ArrowLeft",
  H: "Home",
  F: "End",
};

const CSI_TILDE_KEYS: Record<number, string> = {
  1: "Home",
  2: "Insert",
  3: "Delete",
  4: "End",
  5: "PageUp",
  6: "PageDown",
  7: "Home",
  8: "End",
};

/** Kitty keyboard protocol functional key codes that matter to the reader. */
const KITTY_CODEPOINT_KEYS: Record<number, string> = {
  9: "Tab",
  13: "Enter",
  27: "Escape",
  127: "Backspace",
  57414: "Enter",
};

function keyFromCodepoint(code: number): string {
  return KITTY_CODEPOINT_KEYS[code] ?? String.fromCodePoint(code);
}

export class InputParser {
  private pending = "";

  /** Feed raw stdin text; returns complete events. A trailing partial escape
   *  sequence is held until the next call (or `flush`). */
  feed(chunk: string): InputEvent[] {
    const data = this.pending + chunk;
    this.pending = "";
    const events: InputEvent[] = [];
    let i = 0;
    while (i < data.length) {
      const ch = data[i]!;
      if (ch !== "\x1b") {
        i = this.parsePlain(data, i, events);
        continue;
      }
      const consumed = this.parseEscape(data, i, events);
      if (consumed === null) {
        this.pending = data.slice(i);
        break;
      }
      i = consumed;
    }
    return events;
  }

  /** Called when no more bytes arrived shortly after a lone ESC: it was the
   *  Escape key, not the start of a sequence. */
  flush(): InputEvent[] {
    if (this.pending === "\x1b") {
      this.pending = "";
      return [{ kind: "key", key: "Escape", mods: NO_MODS }];
    }
    return [];
  }

  get hasPending(): boolean {
    return this.pending.length > 0;
  }

  private parsePlain(data: string, i: number, events: InputEvent[]): number {
    const code = data.codePointAt(i)!;
    const width = code > 0xffff ? 2 : 1;
    if (code === 0x0d || code === 0x0a) events.push({ kind: "key", key: "Enter", mods: NO_MODS });
    else if (code === 0x09) events.push({ kind: "key", key: "Tab", mods: NO_MODS });
    else if (code === 0x7f || code === 0x08)
      events.push({ kind: "key", key: "Backspace", mods: NO_MODS });
    else if (code === 0x00)
      events.push({ kind: "key", key: " ", mods: { ...NO_MODS, ctrl: true } });
    else if (code < 0x20) {
      // Ctrl+letter in legacy encoding.
      events.push({
        kind: "key",
        key: String.fromCharCode(code + 0x60),
        mods: { ...NO_MODS, ctrl: true },
      });
    } else {
      events.push({ kind: "key", key: String.fromCodePoint(code), mods: NO_MODS });
    }
    return i + width;
  }

  /** Returns the index after the sequence, or null if it's incomplete. */
  private parseEscape(data: string, i: number, events: InputEvent[]): number | null {
    const next = data[i + 1];
    if (next === undefined) return null;
    if (next === "[") return this.parseCsi(data, i, events);
    if (next === "_") return this.parseApc(data, i, events);
    if (next === "]") return this.parseOsc(data, i, events);
    if (next === "O") {
      const final = data[i + 2];
      if (final === undefined) return null;
      const key = CSI_LETTER_KEYS[final];
      if (key) events.push({ kind: "key", key, mods: NO_MODS });
      return i + 3;
    }
    if (next === "\x1b") {
      events.push({ kind: "key", key: "Escape", mods: NO_MODS });
      return i + 1;
    }
    // ESC + char: Alt+char in legacy encoding.
    const code = data.codePointAt(i + 1)!;
    events.push({ kind: "key", key: String.fromCodePoint(code), mods: { ...NO_MODS, alt: true } });
    return i + 1 + (code > 0xffff ? 2 : 1);
  }

  private parseApc(data: string, i: number, events: InputEvent[]): number | null {
    const end = data.indexOf("\x1b\\", i + 2);
    if (end === -1) return null;
    const body = data.slice(i + 2, end);
    if (body.startsWith("G")) {
      const [control = "", message = ""] = body.slice(1).split(";", 2);
      const id = Number(/(?:^|,)i=(\d+)/.exec(control)?.[1] ?? 0);
      events.push({ kind: "report", type: "kitty-graphics", id, ok: message === "OK", message });
    }
    return end + 2;
  }

  private parseOsc(data: string, i: number, events: InputEvent[]): number | null {
    // Terminated by BEL or ST (ESC \\).
    const bel = data.indexOf("\x07", i + 2);
    const st = data.indexOf("\x1b\\", i + 2);
    if (bel === -1 && st === -1) return null;
    const useBel = bel !== -1 && (st === -1 || bel < st);
    const end = useBel ? bel : st;
    const body = data.slice(i + 2, end);
    const match = /^11;rgba?:([0-9a-f]+)\/([0-9a-f]+)\/([0-9a-f]+)/i.exec(body);
    if (match) {
      const channel = (hex: string) => parseInt(hex, 16) / (16 ** hex.length - 1);
      events.push({
        kind: "report",
        type: "background",
        r: channel(match[1]!),
        g: channel(match[2]!),
        b: channel(match[3]!),
      });
    }
    return end + (useBel ? 1 : 2);
  }

  private parseCsi(data: string, i: number, events: InputEvent[]): number | null {
    // CSI [prefix] params [intermediates] final
    let j = i + 2;
    while (j < data.length) {
      const code = data.charCodeAt(j);
      if (code >= 0x40 && code <= 0x7e) break;
      j++;
    }
    if (j >= data.length) return null;
    const final = data[j]!;
    const body = data.slice(i + 2, j);
    const prefix = /^[<=>?]/.test(body) ? body[0]! : "";
    const intermediates = /[\x20-\x2f]+$/.exec(body)?.[0] ?? "";
    const paramText = body.slice(prefix.length, body.length - intermediates.length);
    const params = paramText.split(";").map((p) => p.split(":"));
    const num = (index: number, sub = 0): number | undefined => {
      const raw = params[index]?.[sub];
      return raw === undefined || raw === "" ? undefined : Number(raw);
    };
    const end = j + 1;

    if (prefix === "<" && (final === "M" || final === "m")) {
      const b = num(0) ?? 0;
      const x = num(1) ?? 1;
      const y = num(2) ?? 1;
      const mods: Modifiers = {
        shift: (b & 4) !== 0,
        alt: (b & 8) !== 0,
        ctrl: (b & 16) !== 0,
        meta: false,
      };
      if (b & 64) {
        const wheel = (["up", "down", "left", "right"] as const)[b & 3]!;
        events.push({ kind: "mouse", button: 3, action: "wheel", wheel, x, y, mods });
      } else if (b & 32) {
        events.push({ kind: "mouse", button: b & 3, action: "move", x, y, mods });
      } else {
        events.push({
          kind: "mouse",
          button: b & 3,
          action: final === "M" ? "press" : "release",
          x,
          y,
          mods,
        });
      }
      return end;
    }

    if (prefix === "?" && final === "c") {
      events.push({ kind: "report", type: "da1" });
      return end;
    }
    if (prefix === "?" && final === "u") {
      events.push({ kind: "report", type: "kitty-keyboard", flags: num(0) ?? 0 });
      return end;
    }
    if (prefix === "?" && intermediates === "$" && final === "y") {
      events.push({ kind: "report", type: "decrqm", mode: num(0) ?? 0, value: num(1) ?? 0 });
      return end;
    }
    if (prefix === "" && final === "t") {
      const which = num(0);
      const height = num(1) ?? 0;
      const width = num(2) ?? 0;
      if (which === 4) events.push({ kind: "report", type: "window-size", width, height });
      if (which === 6) events.push({ kind: "report", type: "cell-size", width, height });
      return end;
    }
    if (prefix !== "") return end;

    const mods = parseModParam(num(1));
    if (final === "u") {
      const code = num(0);
      if (code !== undefined) events.push({ kind: "key", key: keyFromCodepoint(code), mods });
      return end;
    }
    if (final === "~") {
      const key = CSI_TILDE_KEYS[num(0) ?? 0];
      if (key) events.push({ kind: "key", key, mods });
      return end;
    }
    const letterKey = CSI_LETTER_KEYS[final];
    if (letterKey) {
      events.push({ kind: "key", key: letterKey, mods });
      return end;
    }
    if (final === "Z") {
      events.push({ kind: "key", key: "Tab", mods: { ...NO_MODS, shift: true } });
    }
    return end;
  }
}
