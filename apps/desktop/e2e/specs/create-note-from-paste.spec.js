import { ok, strictEqual } from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function invoke(cmd, args) {
  const result = await browser.executeAsync(
    (cmdName, cmdArgs, done) => {
      window.__TAURI_INTERNALS__
        .invoke(cmdName, cmdArgs)
        .then((value) => done({ ok: true, value }))
        .catch((error) =>
          done({ ok: false, error: error && error.message ? error.message : String(error) }),
        );
    },
    cmd,
    args,
  );
  if (!result.ok) throw new Error(`${cmd} failed: ${result.error}`);
  return result.value;
}

async function waitForMount() {
  await $('button[aria-label="Hide sidebar"]').waitForExist({ timeout: 15_000 });
}

async function openNewNoteBox() {
  await browser.execute(() => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, metaKey: true, key: "n" }),
    );
  });
  const input = await $("[cmdk-input]");
  await input.waitForExist({ timeout: 5_000 });
  strictEqual(await input.getAttribute("placeholder"), "Create a new note...");
  return input;
}

/** Dispatches a paste carrying `text` on the palette input. Returns whether
 *  the app took over the paste (called preventDefault). */
async function paste(text) {
  return browser.execute((pasted) => {
    const input = document.querySelector("[cmdk-input]");
    const data = new DataTransfer();
    data.setData("text/plain", pasted);
    const event = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: data,
    });
    input.dispatchEvent(event);
    return event.defaultPrevented;
  }, text);
}

async function waitForFile(path) {
  await browser.waitUntil(() => existsSync(path), {
    timeout: 5_000,
    timeoutMsg: `expected ${path} to be created`,
  });
}

describe("create a note by pasting into the new-note box", function () {
  let workspace;

  before(async function () {
    workspace = realpathSync(mkdtempSync(join(tmpdir(), "writer-paste-note-")));
    writeFileSync(join(workspace, "Existing.md"), "# Existing\n");
    await waitForMount();
    await invoke("open_workspace", { path: workspace });
    await browser.refresh();
    await waitForMount();
    await $('[data-tree-path$="/Existing.md"]').waitForExist({ timeout: 10_000 });
  });

  it("creates the note from multi-line text, named after its first line", async function () {
    const text = "# Weekly sync: 12/10\r\n\r\nAttendees\r\n- Sam\r\n";
    await openNewNoteBox();
    strictEqual(await paste(text), true, "multi-line paste should be handled");
    const path = join(workspace, "Weekly sync- 12-10.md");
    await waitForFile(path);
    strictEqual(readFileSync(path, "utf8"), "# Weekly sync: 12/10\n\nAttendees\n- Sam\n");
    await $("[cmdk-input]").waitForExist({ reverse: true, timeout: 5_000 });
    await browser.waitUntil(async () => (await $(".cm-content").getText()).includes("Attendees"), {
      timeout: 5_000,
      timeoutMsg: "expected the new note to open in the editor",
    });
    await $('[data-tree-path$="/Weekly sync- 12-10.md"]').waitForExist({ timeout: 5_000 });
    await browser.saveScreenshot(join(workspace, "..", "writer-paste-note-opened.png"));
  });

  it("adds a number instead of overwriting a note with the same name", async function () {
    await openNewNoteBox();
    strictEqual(await paste("# Weekly sync: 12/10\nSecond copy"), true);
    const path = join(workspace, "Weekly sync- 12-10 2.md");
    await waitForFile(path);
    strictEqual(readFileSync(path, "utf8"), "# Weekly sync: 12/10\nSecond copy");
    strictEqual(
      readFileSync(join(workspace, "Weekly sync- 12-10.md"), "utf8"),
      "# Weekly sync: 12/10\n\nAttendees\n- Sam\n",
    );
  });

  it("uses an already typed name for the pasted text", async function () {
    const input = await openNewNoteBox();
    await input.addValue("Standup");
    strictEqual(await paste("Transcript\nline two"), true);
    const path = join(workspace, "Standup.md");
    await waitForFile(path);
    strictEqual(readFileSync(path, "utf8"), "Transcript\nline two");
  });

  it("puts a typed name in the new note's H1, with the caret below it", async function () {
    const input = await openNewNoteBox();
    await input.addValue("Project plan");
    await browser.execute(() => {
      document
        .querySelector("[cmdk-input]")
        .dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
    });
    const path = join(workspace, "Project plan.md");
    await waitForFile(path);
    strictEqual(readFileSync(path, "utf8"), "# Project plan\n\n");
    await $('[data-tree-path$="/Project plan.md"]').waitForExist({ timeout: 5_000 });
    await browser.waitUntil(
      async () =>
        browser.execute(() => {
          const node = window.getSelection()?.anchorNode;
          const el = node && (node.nodeType === 1 ? node : node.parentElement);
          const line = el?.closest(".cm-line");
          const lines = document.querySelectorAll(".cm-content > .cm-line");
          return Boolean(line) && line === lines[lines.length - 1] && line.textContent === "";
        }),
      { timeout: 5_000, timeoutMsg: "expected the caret on the empty line under the heading" },
    );
  });

  it("leaves a single-line paste to the input", async function () {
    const before = readdirSync(workspace).sort();
    await openNewNoteBox();
    strictEqual(await paste("Just a name\n"), false, "single-line paste should not be handled");
    await browser.pause(500);
    ok(await $("[cmdk-input]").isExisting(), "palette should stay open");
    strictEqual(readdirSync(workspace).sort().join(","), before.join(","));
  });
});
