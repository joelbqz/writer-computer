import { ok, strictEqual } from "node:assert/strict";

// Runs right after virtual-workspaces.spec.js on the same e2e data dir (don't
// wipe it in between): that spec's last case opens a virtual workspace named
// "Remembered" from two notes. Writer should start on it again, with its tab.

describe("restoring a virtual workspace at launch", () => {
  it("starts on the most recent workspace, a virtual one, with its tab", async () => {
    await browser.waitUntil(
      () =>
        browser.execute(
          () =>
            document.querySelector('button[aria-label="Switch workspace"]')?.textContent?.trim() ===
            "Remembered",
        ),
      { timeout: 15_000, timeoutMsg: "didn't start on the Remembered workspace" },
    );
    const tabs = await browser.execute(
      () => document.querySelector("[data-tab-strip]")?.textContent ?? "",
    );
    ok(tabs.includes("Remember one"), `tabs: ${tabs}`);
    const welcome = await browser.execute(() =>
      Array.from(document.querySelectorAll("button")).some((b) => b.textContent === "Add Folder"),
    );
    strictEqual(welcome, false);
  });
});
