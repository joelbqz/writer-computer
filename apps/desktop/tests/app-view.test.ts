import { describe, expect, test } from "vite-plus/test";
import { resolveAppView } from "../src/lib/app-view";

describe("resolveAppView", () => {
  test("keeps the workspace shell and welcome content when no workspace is open", () => {
    expect(resolveAppView(null, "workspace")).toBe("workspace-welcome");
    expect(resolveAppView(null, "workspace", "launcher")).toBe("workspace-welcome");
  });

  test("shows Settings instead of the welcome screen when no workspace is open", () => {
    expect(resolveAppView(null, "workspace", "settings")).toBe("workspace-editor");
  });

  test("keeps standalone compact windows sidebar-free", () => {
    expect(resolveAppView(null, "compact-file")).toBe("compact-file");
    expect(resolveAppView(null, "compact-file", "settings")).toBe("compact-file");
  });

  test("renders the editor inside the workspace shell for an open workspace", () => {
    expect(resolveAppView("/vault", "workspace")).toBe("workspace-editor");
    expect(resolveAppView("/vault", "workspace", "launcher")).toBe("workspace-editor");
  });
});
