import { describe, expect, test } from "vite-plus/test";
import { InputParser } from "../cli/input.ts";

const NONE = { shift: false, alt: false, ctrl: false, meta: false };

describe("InputParser", () => {
  test("parses query replies in one read", () => {
    const events = new InputParser().feed(
      "\x1b[4;768;1280t\x1b[6;32;16t\x1b[?1016;2$y\x1b[?0u" +
        "\x1b_Gi=7311;OK\x1b\\\x1b_Gi=7312;ENOENT:no such file\x1b\\" +
        "\x1b]11;rgb:1111/1111/1111\x1b\\\x1b[?62;22c",
    );
    expect(events).toEqual([
      { kind: "report", type: "window-size", width: 1280, height: 768 },
      { kind: "report", type: "cell-size", width: 16, height: 32 },
      { kind: "report", type: "decrqm", mode: 1016, value: 2 },
      { kind: "report", type: "kitty-keyboard", flags: 0 },
      { kind: "report", type: "kitty-graphics", id: 7311, ok: true, message: "OK" },
      {
        kind: "report",
        type: "kitty-graphics",
        id: 7312,
        ok: false,
        message: "ENOENT:no such file",
      },
      {
        kind: "report",
        type: "background",
        r: 0x1111 / 0xffff,
        g: 0x1111 / 0xffff,
        b: 0x1111 / 0xffff,
      },
      { kind: "report", type: "da1" },
    ]);
  });

  test("parses SGR mouse: press, drag, release, wheel", () => {
    const events = new InputParser().feed(
      "\x1b[<0;10;20M\x1b[<32;11;21M\x1b[<0;12;22m\x1b[<65;5;6M\x1b[<35;1;2M",
    );
    expect(events).toEqual([
      { kind: "mouse", button: 0, action: "press", x: 10, y: 20, mods: NONE },
      { kind: "mouse", button: 0, action: "move", x: 11, y: 21, mods: NONE },
      { kind: "mouse", button: 0, action: "release", x: 12, y: 22, mods: NONE },
      { kind: "mouse", button: 3, action: "wheel", wheel: "down", x: 5, y: 6, mods: NONE },
      { kind: "mouse", button: 3, action: "move", x: 1, y: 2, mods: NONE },
    ]);
  });

  test("parses legacy and kitty keys", () => {
    const keys = new InputParser()
      .feed("q\x03\x1b[A\x1b[1;2B\x1b[6~\x1bOH\x1b[99;5u\x1b[27u\x7f\r é")
      .map((e) => (e.kind === "key" ? [e.key, e.mods.ctrl, e.mods.shift] : null));
    expect(keys).toEqual([
      ["q", false, false],
      ["c", true, false],
      ["ArrowUp", false, false],
      ["ArrowDown", false, true],
      ["PageDown", false, false],
      ["Home", false, false],
      ["c", true, false],
      ["Escape", false, false],
      ["Backspace", false, false],
      ["Enter", false, false],
      [" ", false, false],
      ["é", false, false],
    ]);
  });

  test("holds a sequence split across reads", () => {
    const parser = new InputParser();
    expect(parser.feed("\x1b[<0;10")).toEqual([]);
    expect(parser.hasPending).toBe(true);
    expect(parser.feed(";20M")).toEqual([
      { kind: "mouse", button: 0, action: "press", x: 10, y: 20, mods: NONE },
    ]);
  });

  test("a lone ESC becomes Escape on flush", () => {
    const parser = new InputParser();
    expect(parser.feed("\x1b")).toEqual([]);
    expect(parser.flush()).toEqual([{ kind: "key", key: "Escape", mods: NONE }]);
  });
});
