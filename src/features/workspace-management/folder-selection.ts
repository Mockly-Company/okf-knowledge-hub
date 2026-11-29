import type { FolderScopeRule } from "./model";
import { normalizeFolderPath } from "./workspace-edit";

const within = (path: string, parent: string) => parent === "." || path === parent || path.startsWith(`${parent}/`);
export function folderIncluded(path: string, rules: FolderScopeRule[]): boolean {
  const normalized = normalizeFolderPath(path);
  if (normalized === null) return false;
  let included = false, specificity = -1;
  for (const rule of rules) {
    const scope = normalizeFolderPath(rule.path);
    const depth = scope === "." ? 0 : scope?.split("/").length ?? -1;
    if (scope !== null && within(normalized, scope) && depth > specificity) { included = rule.action === "include"; specificity = depth; }
  }
  return included;
}
export function folderCheckState(path: string, rules: FolderScopeRule[]): "checked" | "mixed" | "unchecked" {
  const normalized = normalizeFolderPath(path);
  if (normalized === null) return "unchecked";
  const included = folderIncluded(normalized, rules);
  const mixed = rules.some(rule => { const scope = normalizeFolderPath(rule.path); return scope !== null && scope !== normalized && within(scope, normalized) && folderIncluded(scope, rules) !== included; });
  return mixed ? "mixed" : included ? "checked" : "unchecked";
}
export function toggleFolder(rules: FolderScopeRule[], path: string, checked: boolean): FolderScopeRule[] {
  const normalized = normalizeFolderPath(path);
  if (normalized === null) throw new Error("폴더 경로를 확인해 주세요.");
  const remaining = structuredClone(rules).filter(rule => { const scope = normalizeFolderPath(rule.path); return scope !== null && !within(scope, normalized); });
  if (folderIncluded(normalized, remaining) !== checked) remaining.push({ path: normalized, action: checked ? "include" : "exclude" });
  return remaining.sort((a, b) => a.path.localeCompare(b.path));
}
