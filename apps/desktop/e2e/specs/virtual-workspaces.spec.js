import { ok, strictEqual, deepStrictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Virtual workspaces (SPECs/virtual-workspaces-spec.md): markdown files
// opened on their own open as a window whose sidebar lists exactly those
// files. Run on a fresh e2e data dir so the main window starts empty:
//   rm -rf "$HOME/Library/Application Support/com.writer-computer.e2e"
//
// Screenshots go to $E2E_SCREENSHOT_DIR when it is set.

const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR;
const APP_BUNDLE = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../src-tauri/target/release/bundle/macos/Writer.app",
);

async function screenshot(name) {
  if (SCREENSHOT_DIR) await browser.saveScreenshot(join(SCREENSHOT_DIR, `${name}.png`));
}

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

/** What `writer [--add] PATH...` sends on macOS. */
function openLink(mode, paths, name) {
  const url = new URL("writer://open");
  url.searchParams.append("mode", mode);
  if (name) url.searchParams.append("name", name);
  for (const path of paths) url.searchParams.append("path", path);
  execFileSync("open", ["-a", APP_BUNDLE, url.toString()]);
}

/** Window handles as a sorted list: the driver returns them in no fixed order. */
async function windowSet() {
  return [...(await browser.getWindowHandles())].sort((a, b) => a.localeCompare(b));
}

async function sidebarFiles() {
  return browser.execute(() =>
    Array.from(document.querySelectorAll("[data-virtual-files] [role='treeitem']")).map((row) =>
      row.textContent.trim(),
    ),
  );
}

async function switcherText() {
  return $('button[aria-label="Switch workspace"]').getText();
}

async function tabStripText() {
  return browser.execute(() => document.querySelector("[data-tab-strip]")?.textContent ?? "");
}

async function waitForNewWindow(before) {
  await browser.waitUntil(async () => (await browser.getWindowHandles()).length > before.length, {
    timeout: 10_000,
    timeoutMsg: "no new window opened",
  });
  const handles = await browser.getWindowHandles();
  return handles.find((h) => !before.includes(h));
}

describe("virtual workspaces", () => {
  let base;
  let mainHandle;
  const note = (name, title) => {
    const path = join(base, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `# ${title}\n\nText.\n`);
    return path;
  };

  before(async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "writer-e2e-virtual-")));
    mainHandle = await browser.getWindowHandle();
  });

  it("a file opened in an empty window makes it a virtual workspace of one, sidebar closed", async () => {
    const alpha = note("loose/alpha.md", "Alpha");
    await invoke("open_files", { paths: [alpha] });

    await $(".cm-editor").waitForExist({ timeout: 10_000 });
    await browser.waitUntil(async () => (await tabStripText()).includes("Alpha"), {
      timeout: 5_000,
      timeoutMsg: "expected an Alpha tab",
    });
    ok(await $('button[aria-label="Show sidebar"]').isExisting(), "sidebar should start closed");
    await screenshot("01-one-file");
  });

  it("another file opened in the app joins the same virtual workspace", async () => {
    const beta = note("other/beta.md", "Beta");
    const before = await windowSet();
    await invoke("open_files", { paths: [beta] });

    await browser.waitUntil(async () => (await switcherText()) === "2 notes", {
      timeout: 5_000,
      timeoutMsg: `expected 2 notes, got ${await switcherText()}`,
    });
    deepStrictEqual(await windowSet(), before, "no new window");
    await $('button[aria-label="Show sidebar"]').click();
    await browser.waitUntil(async () => (await sidebarFiles()).length === 2, {
      timeout: 5_000,
      timeoutMsg: "expected both files in the sidebar",
    });
    await screenshot("02-two-files-sidebar");
  });

  it("writer a.md b.md opens a new virtual workspace with both, sidebar open", async () => {
    const one = note("agent/one.md", "One");
    const two = note("agent/two.md", "Two");
    const before = await browser.getWindowHandles();
    openLink("new", [one, two]);
    const handle = await waitForNewWindow(before);
    await browser.switchToWindow(handle);

    await $(".cm-editor").waitForExist({ timeout: 10_000 });
    await browser.waitUntil(async () => (await sidebarFiles()).length === 2, {
      timeout: 5_000,
      timeoutMsg: "expected two files in the new window's sidebar",
    });
    ok(await $('button[aria-label="Hide sidebar"]').isExisting(), "sidebar should start open");
    strictEqual(await switcherText(), "2 notes");
    // Unopened notes show their heading, read from disk.
    await browser.waitUntil(async () => (await sidebarFiles()).includes("Two"), {
      timeout: 5_000,
      timeoutMsg: `expected the title "Two", got ${JSON.stringify(await sidebarFiles())}`,
    });
    await screenshot("03-agent-window");

    // The same set again brings this window forward instead of a new one.
    const handles = await windowSet();
    openLink("new", [two, one]);
    await browser.pause(1500);
    deepStrictEqual(await windowSet(), handles);
  });

  it("writer --add joins the most recent virtual workspace", async () => {
    const three = note("agent/three.md", "Three");
    const before = await windowSet();
    openLink("add", [three]);
    await browser.waitUntil(async () => (await sidebarFiles()).length === 3, {
      timeout: 5_000,
      timeoutMsg: `expected three files, got ${JSON.stringify(await sidebarFiles())}`,
    });
    deepStrictEqual(await windowSet(), before, "no new window");
  });

  it("--name names a new virtual workspace, and --add --name adds to it", async () => {
    const r1 = note("review/summary.md", "Summary");
    const r2 = note("review/risks.md", "Risks");
    const r3 = note("elsewhere/summary.md", "Summary");
    const before = await windowSet();
    openLink("new", [r1, r2], "Release review");
    const handle = await waitForNewWindow(before);
    await browser.switchToWindow(handle);
    await browser.waitUntil(async () => (await switcherText()) === "Release review", {
      timeout: 10_000,
      timeoutMsg: `expected the name, got ${await switcherText()}`,
    });

    // Focus another window first: --add --name must still find this one.
    await browser.switchToWindow(mainHandle);
    const handles = await windowSet();
    openLink("add", [r3], "Release review");
    await browser.switchToWindow(handle);
    await browser.waitUntil(async () => (await sidebarFiles()).length === 3, {
      timeout: 10_000,
      timeoutMsg: `expected three files, got ${JSON.stringify(await sidebarFiles())}`,
    });
    deepStrictEqual(await windowSet(), handles, "no new window");

    // Two notes titled "Summary": each shows its folder, the other doesn't.
    const rows = await sidebarFiles();
    ok(rows.includes("Summaryreview") && rows.includes("Summaryelsewhere"), JSON.stringify(rows));
    ok(rows.includes("Risks"), JSON.stringify(rows));
    await screenshot("04-named-workspace");
  });

  it("a file inside an open folder window becomes a tab there", async () => {
    const vault = join(base, "vault");
    const inVault = note("vault/inside.md", "Inside");
    const before = await browser.getWindowHandles();
    await invoke("open_workspace_in_new_window", { path: vault, file: null });
    const folderHandle = await waitForNewWindow(before);

    await browser.switchToWindow(mainHandle);
    await invoke("open_files", { paths: [inVault] });
    await browser.switchToWindow(folderHandle);
    await browser.waitUntil(async () => (await tabStripText()).includes("Inside"), {
      timeout: 10_000,
      timeoutMsg: "expected the note as a tab in the folder window",
    });
    ok(!(await $("[data-virtual-files]").isExisting()), "folder window keeps its folder sidebar");
  });
});
