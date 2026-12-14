import { describe, expect, test } from "vite-plus/test";
import { resolveAppView } from "../src/lib/app-view";

describe("resolveAppView", () => {
  test("shows the welcome screen with no workspace and nothing else open", () => {
    expect(resolveAppView(false)).toBe("workspace-welcome");
    expect(resolveAppView(false, "launcher")).toBe("workspace-welcome");
  });

  test("shows the active page instead of the welcome screen when there is one", () => {
    expect(resolveAppView(false, "settings")).toBe("workspace-editor");
  });

  test("renders the editor for a folder or virtual workspace", () => {
    expect(resolveAppView(true)).toBe("workspace-editor");
    expect(resolveAppView(true, "launcher")).toBe("workspace-editor");
  });
});
