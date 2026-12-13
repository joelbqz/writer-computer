import { ok, strictEqual } from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Issue #154: Settings (and the other actions the sidebar and tab strip
// carry) were out of reach in a window without a workspace, both on the
// welcome screen and in a compact window opened on a single file. This spec
// needs a fresh e2e data dir so startup lands on the welcome screen:
//   rm -rf "$HOME/Library/Application Support/com.writer-computer.e2e"
//
// Screenshots go to $E2E_SCREENSHOT_DIR when it is set.

const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR;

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

// Key chords through the driver are flaky on WKWebView; dispatch the event
// the shortcut hook listens for instead.
async function pressMod(key, { shift = false } = {}) {
  await browser.execute(
    (k, s) => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: k, metaKey: true, shiftKey: s, bubbles: true }),
      );
    },
    key,
    shift,
  );
}

// What the native Preferences… item (Cmd+,) sends to the focused window.
async function emitOpenPreferences() {
  const label = await browser.execute(
    () => window.__TAURI_INTERNALS__.metadata.currentWindow.label,
  );
  await invoke("plugin:event|emit_to", {
    target: { kind: "AnyLabel", label },
    event: "menu:open-preferences",
    payload: null,
  });
}

async function isSettingsShown() {
  return browser.execute(() => {
    const panel = document.querySelector("[data-settings-panel]");
    return Boolean(panel && panel.getAttribute("aria-hidden") !== "true");
  });
}

async function waitForSettings(shown, message) {
  await browser.waitUntil(async () => (await isSettingsShown()) === shown, {
    timeout: 5_000,
    timeoutMsg: message,
  });
}

async function runPaletteCommand(id) {
  const item = await $(`[cmdk-item][data-value="${id}"]`);
  await item.waitForExist({ timeout: 5_000 });
  await item.click();
}

async function welcomeShown() {
  return browser.execute(() =>
    Array.from(document.querySelectorAll("button")).some((b) => b.textContent === "Add Folder"),
  );
}

describe("settings and actions outside a workspace (#154)", () => {
  let mainHandle;

  before(async () => {
    await browser.waitUntil(welcomeShown, {
      timeout: 15_000,
      timeoutMsg: "expected the welcome screen; wipe the e2e data dir first",
    });
    mainHandle = await browser.getWindowHandle();
  });

  it("welcome screen: Cmd+, shows Settings and Cmd+W returns to the welcome screen", async () => {
    await emitOpenPreferences();
    await waitForSettings(true, "Settings did not show over the welcome screen");
    strictEqual(await welcomeShown(), false);
    await screenshot("01-welcome-preferences");

    await pressMod("w");
    await waitForSettings(false, "Cmd+W did not close Settings");
    ok(await welcomeShown(), "welcome screen should be back");
  });

  it("welcome screen: the palette's Settings command shows Settings", async () => {
    await pressMod("P", { shift: true });
    await runPaletteCommand("open-settings");
    await waitForSettings(true, "palette Settings did not show over the welcome screen");
    await pressMod("w");
    await waitForSettings(false, "Cmd+W did not close Settings");
  });

  describe("compact window", () => {
    let notePath;

    before(async () => {
      const dir = mkdtempSync(join(tmpdir(), "writer-e2e-154-"));
      notePath = join(dir, "standalone.md");
      writeFileSync(notePath, "# Standalone note\n\nSome text.\n");
      const before = await browser.getWindowHandles();
      await invoke("open_file_in_standalone_window", { path: notePath });
      await browser.waitUntil(
        async () => (await browser.getWindowHandles()).length > before.length,
        {
          timeout: 10_000,
          timeoutMsg: "no standalone window opened",
        },
      );
      const handles = await browser.getWindowHandles();
      await browser.switchToWindow(handles.find((h) => !before.includes(h)));
      await $('button[aria-label="Open file navigator"]').waitForExist({ timeout: 10_000 });
      await $(".cm-editor").waitForExist({ timeout: 10_000 });
    });

    after(async () => {
      if (mainHandle) await browser.switchToWindow(mainHandle);
    });

    async function pickerTitle() {
      return $('button[aria-label="Open file navigator"]').getText();
    }

    it("Cmd+, shows Settings over the note; Cmd+W goes back to the note", async () => {
      await emitOpenPreferences();
      await waitForSettings(true, "Settings did not show in the compact window");
      strictEqual(await pickerTitle(), "Settings");
      await screenshot("02-compact-preferences");

      await pressMod("w");
      await waitForSettings(false, "Cmd+W did not close Settings");
      strictEqual(await pickerTitle(), "Standalone note");
      ok(await $(".cm-editor").isDisplayed(), "the note should be back");
    });

    it("Back closes Settings", async () => {
      await emitOpenPreferences();
      await waitForSettings(true, "Settings did not show in the compact window");
      const back = await $('button[aria-label="Back"]');
      ok(await back.isEnabled(), "Back should be enabled while Settings is open");
      await back.click();
      await waitForSettings(false, "Back did not close Settings");
      strictEqual(await pickerTitle(), "Standalone note");
    });

    it("Cmd+P opens the palette with Settings and Open Containing Folder", async () => {
      await pressMod("p");
      await $('[cmdk-item][data-value="open-settings"]').waitForExist({ timeout: 5_000 });
      ok(await $('[cmdk-item][data-value="open-folder-as-workspace"]').isExisting());
      await screenshot("03-compact-palette");
      await browser.keys("Escape");
    });

    it("Cmd+N opens Create New File next to the note", async () => {
      await pressMod("n");
      const input = await $("[cmdk-input]");
      await input.waitForExist({ timeout: 5_000 });
      strictEqual(await input.getAttribute("placeholder"), "Create a new note...");
      await browser.keys("Escape");
    });
  });
});
