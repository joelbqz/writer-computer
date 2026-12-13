import { ok, strictEqual } from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Reading mode (issue #158) in the real app: the footer's ⋯ button, the
// palette toggle applying to the open note without a reload, marks staying
// hidden under the caret, and edits being dropped. The native menu behind ⋯
// can't be driven from WebDriver; its entries are unit-tested in
// tests/footer-context-menu.test.ts. Set READ_ONLY_SHOT=/abs/dir to save
// screenshots.

const E2E_WORKSPACE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const FILE_NAME = "read-only-e2e.md";
const DOC = [
  "# Read-only check",
  "",
  "Some **bold words** and a [link](https://example.com).",
  "",
  "- [ ] a task",
  "",
].join("\n");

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

async function shot(name) {
  if (!process.env.READ_ONLY_SHOT) return;
  mkdirSync(process.env.READ_ONLY_SHOT, { recursive: true });
  await browser.saveScreenshot(resolve(process.env.READ_ONLY_SHOT, `${name}.png`));
}

async function waitForMount() {
  await $('button[aria-label="Hide sidebar"]').waitForExist({ timeout: 15_000 });
}

async function runPaletteCommand(id) {
  await browser.execute(() => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "p", metaKey: true, bubbles: true, cancelable: true }),
    );
  });
  const item = await $(`[cmdk-item][data-value="${id}"]`);
  await item.waitForExist({ timeout: 5_000 });
  await item.click();
}

/** Put the caret inside "bold" and report what the editor shows. */
async function caretInBold() {
  return browser.execute(() => {
    const view = document.querySelector(".cm-content").cmTile.root.view;
    const doc = view.state.doc.toString();
    view.dispatch({ selection: { anchor: doc.indexOf("bold") + 2 } });
    view.focus();
    const boldLine = Array.from(document.querySelectorAll(".cm-content .cm-line")).find((line) =>
      line.textContent.includes("bold"),
    );
    return { readOnly: view.state.readOnly, boldLine: boldLine ? boldLine.innerText : null };
  });
}

describe("read-only mode", function () {
  const filePath = `${E2E_WORKSPACE}/${FILE_NAME}`;

  before(async function () {
    const workspaceRestored = await $('[data-sidebar-surface][data-workspace-open="true"]')
      .waitForExist({ timeout: 3_000 })
      .catch(() => false);
    if (!workspaceRestored) {
      await invoke("open_workspace", { path: E2E_WORKSPACE });
      await browser.refresh();
    }
    await waitForMount();
    await invoke("reset_setting", { key: "editor.read-only", scope: "global" });
    await invoke("write_file", { path: filePath, content: DOC });
    await browser.refresh();
    await waitForMount();
  });

  after(async function () {
    await invoke("reset_setting", { key: "editor.read-only", scope: "global" }).catch(() => {});
    await invoke("delete_entry", { path: filePath }).catch(() => {});
  });

  it("shows the options button at the end of the footer", async function () {
    const row = await $(`[data-tree-path$="/${FILE_NAME}"]`);
    await row.waitForExist({ timeout: 15_000 });
    await row.click();
    const button = await $('[data-document-footer] button[aria-label="Note options"]');
    await button.waitForExist({ timeout: 10_000 });
    const isLast = await browser.execute(() => {
      const footer = document.querySelector("[data-document-footer]");
      return footer.lastElementChild?.getAttribute("aria-label") === "Note options";
    });
    ok(isLast, "the options button is not the footer's last item");
    await browser.pause(500);
    const editable = await caretInBold();
    strictEqual(editable.readOnly, false);
    ok(
      editable.boldLine.includes("**bold"),
      `editable caret should reveal **: ${editable.boldLine}`,
    );
    await shot("1-editable");
  });

  it("turns on from the palette and keeps markdown rendered under the caret", async function () {
    await runPaletteCommand("toggle-read-only");
    await $(".cm-editor.cm-read-only").waitForExist({ timeout: 5_000 });
    const footerText = await $("[data-document-footer]").getText();
    ok(footerText.includes("Read-only"), `footer should say Read-only: ${footerText}`);

    const reading = await caretInBold();
    strictEqual(reading.readOnly, true);
    ok(!reading.boldLine.includes("**"), `read-only caret revealed marks: ${reading.boldLine}`);
    await shot("2-read-only");
  });

  it("drops typing and checkbox clicks", async function () {
    const before = await browser.execute(() =>
      document.querySelector(".cm-content").cmTile.root.view.state.doc.toString(),
    );
    await browser.keys(["z", "z"]);
    await browser.execute(() => {
      const box = document.querySelector(".cm-list-prefix-task");
      box?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      const view = document.querySelector(".cm-content").cmTile.root.view;
      view.dispatch({ changes: { from: 0, insert: "x" }, userEvent: "input.type" });
    });
    await browser.pause(300);
    const after = await browser.execute(() =>
      document.querySelector(".cm-content").cmTile.root.view.state.doc.toString(),
    );
    strictEqual(after, before);
  });

  it("turns off from the palette and reveals markdown under the caret again", async function () {
    await runPaletteCommand("toggle-read-only");
    await browser.waitUntil(async () => !(await $(".cm-editor.cm-read-only").isExisting()), {
      timeout: 5_000,
    });
    const editable = await caretInBold();
    strictEqual(editable.readOnly, false);
    ok(editable.boldLine.includes("**bold"), `caret should reveal ** again: ${editable.boldLine}`);
    await shot("3-editable-again");
  });
});
