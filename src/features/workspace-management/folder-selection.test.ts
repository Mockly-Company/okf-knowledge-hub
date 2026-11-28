import { describe, expect, it } from "vitest";
import { folderCheckState, folderIncluded, toggleFolder } from "./folder-selection";
import type { FolderScopeRule } from "./model";
describe("folder selection rules", () => {
  it("treats a one-character folder as more specific than the whole repository", () => {
    const rules: FolderScopeRule[] = [{ path: ".", action: "include" }, { path: "a", action: "exclude" }];
    expect(folderIncluded("a/file.md", rules)).toBe(false);
    expect(folderCheckState(".", rules)).toBe("mixed");
  });
  it("parent_and_child_remain_editable with exclusion and reinclusion at any depth", () => {
    let rules: FolderScopeRule[] = [{ path: "docs", action: "include" }];
    rules = toggleFolder(rules, "docs/private", false);
    rules = toggleFolder(rules, "docs/private/public", true);
    expect(folderIncluded("docs/a.md", rules)).toBe(true);
    expect(folderIncluded("docs/private/a.md", rules)).toBe(false);
    expect(folderIncluded("docs/private/public/a.md", rules)).toBe(true);
    expect(folderCheckState("docs", rules)).toBe("mixed");
    expect(folderCheckState("docs/private", rules)).toBe("mixed");
    expect(folderCheckState("docs/private/public", rules)).toBe("checked");
  });
  it("a parent re-selection resets all descendant exceptions", () => {
    const rules: FolderScopeRule[] = [{ path: ".", action: "include" }, { path: "docs/private", action: "exclude" }, { path: "docs/private/public", action: "include" }];
    expect(toggleFolder(rules, "docs", true)).toEqual([{ path: ".", action: "include" }]);
    expect(toggleFolder(rules, ".", false)).toEqual([]);
    expect(folderCheckState(".", [{ path: "docs", action: "include" }])).toBe("mixed");
  });
  it("reinclusion_survives_reopen because state derives from rules, not loaded children", () => {
    const rules: FolderScopeRule[] = [{ path: "docs", action: "include" }, { path: "docs/private", action: "exclude" }, { path: "docs/private/public", action: "include" }, { path: "docs/private/public/drafts", action: "exclude" }];
    const reopened = JSON.parse(JSON.stringify(rules));
    expect(folderIncluded("docs/private/public/final", reopened)).toBe(true);
    expect(folderIncluded("docs/private/public/drafts", reopened)).toBe(false);
    expect(folderCheckState("docs/private/public", reopened)).toBe("mixed");
    expect(rules).toHaveLength(4);
  });
});
