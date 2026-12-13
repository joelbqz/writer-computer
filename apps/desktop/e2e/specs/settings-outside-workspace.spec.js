import { ok, strictEqual } from "node:assert/strict";
import { join } from "node:path";

// Issue #154: Settings was out of reach on the welcome screen (and in the
// compact single-file window, since replaced by opening a note in its
// folder; see open-file-in-folder.spec.js). This spec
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
  before(async () => {
    await browser.waitUntil(welcomeShown, {
      timeout: 15_000,
      timeoutMsg: "expected the welcome screen; wipe the e2e data dir first",
    });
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
});
