import { ok, strictEqual, deepStrictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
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

/** Click the visible rendered wiki link reading `text` (inactive tabs stay
 *  mounted but hidden). Sent as real mouse events: WebDriver's element click
 *  doesn't reach CodeMirror's mousedown/click handlers in this harness. */
async function clickWikiLink(text) {
  await browser.waitUntil(
    () =>
      browser.execute((wanted) => {
        const link = Array.from(document.querySelectorAll(".cm-wiki-link")).find(
          (el) => el.textContent === wanted && el.getClientRects().length > 0,
        );
        if (!link) return false;
        const rect = link.getBoundingClientRect();
        const init = {
          bubbles: true,
          cancelable: true,
          button: 0,
          clientX: rect.left + 3,
          clientY: rect.top + rect.height / 2,
        };
        link.dispatchEvent(new MouseEvent("mousedown", init));
        link.dispatchEvent(new MouseEvent("mouseup", init));
        link.dispatchEvent(new MouseEvent("click", init));
        return true;
      }, text),
    { timeout: 10_000, timeoutMsg: `no visible wiki link "${text}"` },
  );
}

/** Put the caret at the end of the visible note and focus it, through the
 *  DOM selection CodeMirror follows (the view itself isn't reachable from
 *  the page in a production build). */
async function caretToEndOfVisibleNote() {
  await browser.execute(() => {
    const content = Array.from(document.querySelectorAll(".cm-content")).find(
      (el) => el.getClientRects().length > 0,
    );
    const lines = content?.querySelectorAll(".cm-line");
    const last = lines?.[lines.length - 1];
    if (!content || !last) throw new Error("no visible editor");
    content.focus();
    const selection = window.getSelection();
    selection.selectAllChildren(last);
    selection.collapseToEnd();
  });
  await browser.pause(200);
}

/** Switch the driver to the window whose workspace is named `name`. */
async function switchToWindowNamed(name) {
  await browser.waitUntil(
    async () => {
      for (const handle of await browser.getWindowHandles()) {
        await browser.switchToWindow(handle);
        const label = await browser.execute(
          () => document.querySelector('button[aria-label="Switch workspace"]')?.textContent ?? "",
        );
        if (label.trim() === name) return true;
      }
      return false;
    },
    { timeout: 10_000, timeoutMsg: `no window named "${name}"` },
  );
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
    // Wait for the app to finish starting: the welcome screen, with Tauri's
    // IPC bridge in place. Invoking earlier throws inside the page.
    await browser.waitUntil(
      () =>
        browser.execute(
          () =>
            Boolean(window.__TAURI_INTERNALS__) &&
            Array.from(document.querySelectorAll("button")).some(
              (b) => b.textContent === "Add Folder",
            ),
        ),
      { timeout: 15_000, timeoutMsg: "expected the welcome screen; wipe the e2e data dir first" },
    );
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

  it("writer --add joins an open virtual workspace instead of opening a window", async () => {
    // Which one is up to macOS focus order (the window used last), which
    // `open -a` itself can change; agents that need a specific window use
    // --add --name, tested below.
    const three = note("agent/three.md", "Three");
    const before = await windowSet();
    openLink("add", [three]);
    await browser.waitUntil(
      async () => {
        for (const handle of await browser.getWindowHandles()) {
          await browser.switchToWindow(handle);
          if ((await sidebarFiles()).includes("Three")) return true;
        }
        return false;
      },
      { timeout: 10_000, timeoutMsg: "no virtual workspace took the note" },
    );
    strictEqual(await switcherText(), "3 notes");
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

  it("clicking a wiki link opens the note and adds it to the workspace", async () => {
    note("linked/target-note.md", "Target note");
    const source = join(base, "linking/source.md");
    mkdirSync(dirname(source), { recursive: true });
    writeFileSync(source, "# Source\n\nSee [[target-note]].\n");
    // A note beside the source, reached without being listed first.
    writeFileSync(join(base, "linking/beside.md"), "# Beside\n");
    writeFileSync(join(base, "linking/source2.md"), "# Source two\n\nSee [[beside]].\n");
    const before = await windowSet();
    openLink("new", [source, join(base, "linked/target-note.md")], "Links");
    await browser.switchToWindow(await waitForNewWindow(before));

    await clickWikiLink("target-note");
    await browser.waitUntil(async () => (await tabStripText()).includes("Target note"), {
      timeout: 5_000,
      timeoutMsg: "the wiki link did not open its note",
    });

    // A link to a note that isn't listed yet adds it to the workspace.
    openLink("add", [join(base, "linking/source2.md")], "Links");
    await browser.waitUntil(async () => (await tabStripText()).includes("Source two"), {
      timeout: 5_000,
      timeoutMsg: "source2 did not open",
    });
    await clickWikiLink("beside");
    await browser.waitUntil(async () => (await sidebarFiles()).includes("Beside"), {
      timeout: 5_000,
      timeoutMsg: `expected Beside in the sidebar, got ${JSON.stringify(await sidebarFiles())}`,
    });
    await screenshot("05-wiki-link");
  });

  it("typing [[ lists every note of the virtual workspace", async () => {
    await caretToEndOfVisibleNote();
    // The driver's key actions throw in this harness; insertText goes through
    // the same input path as typing.
    await browser.execute(() => {
      document.execCommand("insertText", false, " ");
      document.execCommand("insertText", false, "[");
      document.execCommand("insertText", false, "[");
    });
    const expected = (await sidebarFiles()).length;
    await browser.waitUntil(
      async () =>
        (await browser.execute(
          () => document.querySelectorAll(".cm-tooltip-autocomplete li").length,
        )) === expected,
      { timeout: 5_000, timeoutMsg: `expected ${expected} suggestions` },
    );
    await screenshot("06-empty-wiki-completion");
    await browser.execute(() =>
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      ),
    );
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

  it("folders join a virtual workspace: tree, ignore rules, search and outside changes", async () => {
    const specs = join(base, "proj/specs");
    mkdirSync(join(specs, "api"), { recursive: true });
    mkdirSync(join(specs, "drafts"), { recursive: true });
    writeFileSync(join(specs, "api/auth.md"), "# Auth\n");
    writeFileSync(join(specs, "overview.md"), "# Overview\n");
    writeFileSync(join(specs, "drafts/hidden.md"), "# Hidden\n");
    writeFileSync(join(specs, ".gitignore"), "drafts/\n");
    const plan = note("proj/plan.md", "Plan");

    openLink("new", [plan, specs], "Specs");
    await switchToWindowNamed("Specs");
    await $("[data-virtual-folder]").waitForExist({ timeout: 10_000 });

    // The folder starts expanded; gitignored drafts/ stays out.
    await browser.waitUntil(
      async () => {
        const rows = await sidebarFiles();
        return rows.includes("Overview") && rows.includes("api") && rows.includes("Plan");
      },
      { timeout: 10_000, timeoutMsg: `tree rows: ${JSON.stringify(await sidebarFiles())}` },
    );
    ok(!(await sidebarFiles()).includes("drafts"), "drafts/ is gitignored");

    // Search covers the folder once it's indexed, under the folder's name.
    await browser.waitUntil(
      async () =>
        (await invoke("fuzzy_search", { query: "auth", limit: 20 })).some(
          (r) => r.relative_path === "specs/api/auth.md",
        ),
      { timeout: 10_000, timeoutMsg: "auth.md not in search" },
    );
    const hidden = await invoke("fuzzy_search", { query: "hidden", limit: 20 });
    strictEqual(hidden.length, 0, "gitignored notes aren't searchable");

    // A note created outside the app shows up in the tree and in search.
    writeFileSync(join(specs, "fresh.md"), "# Fresh note\n");
    await browser.waitUntil(async () => (await sidebarFiles()).includes("Fresh note"), {
      timeout: 10_000,
      timeoutMsg: `fresh note missing: ${JSON.stringify(await sidebarFiles())}`,
    });
    await browser.waitUntil(
      async () => (await invoke("fuzzy_search", { query: "fresh", limit: 20 })).length === 1,
      { timeout: 5_000, timeoutMsg: "fresh.md not indexed" },
    );
    strictEqual(await switcherText(), "Specs");
    await screenshot("07-folder-in-virtual-workspace");

    // --add --name adds a second folder to the same window.
    const docs = join(base, "proj/docs");
    mkdirSync(docs, { recursive: true });
    writeFileSync(join(docs, "guide.md"), "# Guide\n");
    const handles = await windowSet();
    openLink("add", [docs], "Specs");
    await browser.waitUntil(async () => (await sidebarFiles()).includes("Guide"), {
      timeout: 10_000,
      timeoutMsg: `docs folder missing: ${JSON.stringify(await sidebarFiles())}`,
    });
    deepStrictEqual(await windowSet(), handles, "no new window");
  });

  it("a .writerspace file opens as a workspace and stays in sync with it", async () => {
    const dir = join(base, "agent-ws");
    mkdirSync(join(dir, "meetings"), { recursive: true });
    writeFileSync(join(dir, "brief.md"), "# Brief\n");
    writeFileSync(join(dir, "meetings/2026-01.md"), "# January\n");
    writeFileSync(join(dir, "meetings/2026-02.md"), "# February\n");
    writeFileSync(join(dir, "meetings/notes.txt"), "not markdown\n");
    const manifest = join(dir, "review.writerspace");
    writeFileSync(
      manifest,
      JSON.stringify({ name: "Agent review", files: ["brief.md"], globs: ["meetings/*.md"] }),
    );

    openLink("new", [manifest]);
    await switchToWindowNamed("Agent review");
    await browser.waitUntil(
      async () => {
        const rows = await sidebarFiles();
        return ["Brief", "January", "February"].every((title) => rows.includes(title));
      },
      { timeout: 10_000, timeoutMsg: `rows: ${JSON.stringify(await sidebarFiles())}` },
    );
    await screenshot("08-workspace-file");

    // Edited on disk (by an agent, say): the window follows.
    writeFileSync(join(dir, "extra.md"), "# Extra\n");
    writeFileSync(
      manifest,
      JSON.stringify({ name: "Agent review", files: ["brief.md", "extra.md"], globs: [] }),
    );
    await browser.waitUntil(
      async () => {
        const rows = await sidebarFiles();
        return rows.includes("Extra") && !rows.includes("January");
      },
      { timeout: 10_000, timeoutMsg: `after edit: ${JSON.stringify(await sidebarFiles())}` },
    );

    // Added in the window: written into the file, relative to it.
    writeFileSync(join(dir, "later.md"), "# Later\n");
    await invoke("add_virtual_files", { files: [join(dir, "later.md")], folders: [] });
    const saved = JSON.parse(readFileSync(manifest, "utf8"));
    deepStrictEqual(saved.files, ["brief.md", "extra.md", "later.md"]);
    strictEqual(saved.name, "Agent review");

    // Opening the same file again brings this window forward.
    const handles = await windowSet();
    openLink("new", [manifest]);
    await browser.pause(1500);
    deepStrictEqual(await windowSet(), handles, "no new window");
  });

  it("a workspace opened from notes is remembered with its tabs", async () => {
    const one = note("remember/one.md", "Remember one");
    const two = note("remember/two.md", "Remember two");
    openLink("new", [one, two], "Remembered");
    await switchToWindowNamed("Remembered");
    await $(".cm-editor").waitForExist({ timeout: 10_000 });

    const recents = await invoke("get_recent_workspaces");
    const manifest = recents[0];
    ok(manifest.endsWith(".writerspace"), `most recent is ${manifest}`);
    deepStrictEqual(await invoke("workspace_titles", { paths: [manifest] }), ["Remembered"]);

    // Its tabs are saved under the workspace file.
    await browser.waitUntil(
      async () => {
        const session = await invoke("load_session", { workspaceRoot: manifest });
        return Boolean(session?.tabs?.some((tab) => tab.location.path === one));
      },
      { timeout: 10_000, timeoutMsg: "no session saved for the workspace file" },
    );
  });
});
