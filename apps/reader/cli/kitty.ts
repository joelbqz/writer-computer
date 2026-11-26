// Kitty graphics protocol output: shows PNG frames at the top-left of the
// screen, sized to the cell grid. Two image ids alternate so each frame is
// placed before the previous one is deleted, in one write, so the terminal
// never shows a gap between frames.

import { unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ESC = "\x1b";
const CHUNK = 4096;
const IDS = [0x52440001, 0x52440002] as const;

export type Medium = "temp-file" | "direct";

export interface PresentStats {
  /** Image id of this frame; the terminal's `OK` reply carries it. */
  id: number;
  /** PNG size in bytes. */
  pngBytes: number;
  /** Bytes written to the terminal for this frame. */
  wireBytes: number;
}

export class KittyPresenter {
  private slot = 0;
  private shown: number | null = null;
  private seq = 0;
  private readonly tempPrefix = join(tmpdir(), `tty-graphics-protocol-reader-${process.pid}-`);
  private tempFiles = new Set<string>();

  readonly medium: Medium;

  constructor(medium: Medium) {
    this.medium = medium;
  }

  /** Escapes that delete every image this presenter may have shown. */
  get deleteAll(): string {
    return IDS.map((id) => `${ESC}_Ga=d,d=I,i=${id},q=2${ESC}\\`).join("");
  }

  /** Build the escape sequence that shows `png` over `cols`×`rows` cells. */
  frame(pngBase64: string, cols: number, rows: number): { data: string; stats: PresentStats } {
    const id = IDS[this.slot]!;
    this.slot ^= 1;
    const pngBytes = Math.floor((pngBase64.length * 3) / 4);
    // No `q`: the terminal replies `OK` once it has decoded and placed the
    // frame, which paces the next one. C=1 keeps the cursor put.
    const control = `a=T,f=100,i=${id},C=1,c=${cols},r=${rows}`;
    let body: string;
    if (this.medium === "temp-file") {
      const path = `${this.tempPrefix}${this.seq++}.png`;
      writeFileSync(path, Buffer.from(pngBase64, "base64"));
      this.tempFiles.add(path);
      body = `${ESC}_G${control},t=t;${Buffer.from(path).toString("base64")}${ESC}\\`;
    } else {
      const parts: string[] = [];
      for (let offset = 0; offset < pngBase64.length; offset += CHUNK) {
        const chunk = pngBase64.slice(offset, offset + CHUNK);
        const more = offset + CHUNK < pngBase64.length ? 1 : 0;
        parts.push(
          offset === 0
            ? `${ESC}_G${control},m=${more};${chunk}${ESC}\\`
            : `${ESC}_Gm=${more};${chunk}${ESC}\\`,
        );
      }
      body = parts.join("");
    }
    const previous = this.shown;
    this.shown = id;
    const data =
      `${ESC}[H` + body + (previous !== null ? `${ESC}_Ga=d,d=I,i=${previous},q=2${ESC}\\` : "");
    this.reapTempFiles();
    return { data, stats: { id, pngBytes, wireBytes: data.length } };
  }

  /** The terminal deletes `t=t` files after reading them; forget those, and
   *  bound how many we track in case it doesn't. */
  private reapTempFiles() {
    if (this.tempFiles.size < 16) return;
    this.cleanup(4);
  }

  /** Remove temp files the terminal hasn't deleted, keeping the newest `keep`. */
  cleanup(keep = 0) {
    const files = [...this.tempFiles];
    for (const path of files.slice(0, Math.max(0, files.length - keep))) {
      try {
        unlinkSync(path);
      } catch {
        // Already deleted by the terminal.
      }
      this.tempFiles.delete(path);
    }
  }
}
