import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Folder } from "lucide-react";
import { Button, IconButton } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import type { WorkspaceManagementGateway } from "./WorkspaceManagementGateway";
import type { FolderNode, FolderScopeRule } from "./model";
import { folderCheckState, toggleFolder } from "./folder-selection";
import "./workspace-management.css";

export interface RepositoryFolderTreeProps {
  draftId: string; repositoryId: string; authorityKey: string;
  gateway: Pick<WorkspaceManagementGateway, "listFolders">;
  rules: FolderScopeRule[]; disabled?: boolean;
  onChange(rules: FolderScopeRule[]): void;
  onAvailabilityChange?(state: { loading: boolean; error: boolean; ready: boolean }): void;
}
function ScopeCheckbox({ path, rules, onChange, disabled }: Pick<RepositoryFolderTreeProps, "rules" | "onChange" | "disabled"> & { path: string }) {
  const ref = useRef<HTMLInputElement>(null);
  const state = folderCheckState(path, rules);
  useEffect(() => { if (ref.current) ref.current.indeterminate = state === "mixed"; }, [state]);
  return <Checkbox ref={ref} disabled={disabled} aria-label={path === "." ? "전체" : path} checked={state === "checked"} onChange={event => onChange(toggleFolder(rules, path, event.target.checked))} />;
}
type TreeView = { nodes: Record<string, FolderNode[]>; expanded: Set<string>; loading: string[]; errors: Record<string, string> };
const empty = (): TreeView => ({ nodes: {}, expanded: new Set(), loading: [], errors: {} });

export function RepositoryFolderTree({ draftId, repositoryId, authorityKey, gateway, rules, disabled = false, onChange, onAvailabilityChange }: RepositoryFolderTreeProps) {
  const [view, setView] = useState<TreeView>(empty);
  const generation = useRef(0);
  const commit = useRef<string | null>(null);
  const loaded = useRef<Record<string, FolderNode[]>>({});
  const loading = useRef(new Set<string>());
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const load = useCallback(async (parent: string, current = generation.current) => {
    if (loading.current.has(parent) || Object.hasOwn(loaded.current,parent)) return;
    loading.current.add(parent);
    setView(value => { const errors = { ...value.errors }; delete errors[parent]; return { ...value, errors, loading: [...loading.current] }; });
    try {
      const rows = new Map<string, FolderNode>(), seen = new Set<string>();
      let continuation: string | undefined;
      do {
        const page = await gateway.listFolders(draftId, { repositoryId, parent, commit: commit.current, continuation });
        if (generation.current !== current) return;
        if (page.repository.id !== repositoryId || page.parent !== parent || !/^[a-f0-9]{40}$/i.test(page.commit) || (commit.current !== null && page.commit !== commit.current)) throw new Error("폴더 목록의 기준이 달라졌어요. 다시 열어 주세요.");
        if (page.truncated || (page.hasMore && (!page.continuation || seen.has(page.continuation)))) throw new Error("폴더 목록을 끝까지 불러오지 못했어요.");
        commit.current = page.commit;
        for (const node of page.nodes) rows.set(node.path, node);
        if (page.continuation) seen.add(page.continuation);
        continuation = page.hasMore ? page.continuation! : undefined;
      } while (continuation);
      const nodes = [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
      loaded.current = { ...loaded.current, [parent]: nodes };
      setView(value => ({ ...value, nodes: { ...value.nodes, [parent]: nodes } }));
    } catch (error) {
      if (generation.current === current) setView(value => ({ ...value, errors: { ...value.errors, [parent]: error !== null && typeof error === "object" && "message" in error && typeof error.message === "string" ? error.message : "폴더를 불러오지 못했어요." } }));
    } finally {
      if (generation.current === current) { loading.current.delete(parent); setView(value => ({ ...value, loading: [...loading.current] })); }
    }
  }, [draftId, repositoryId, gateway]);

  useEffect(() => {
    const current = ++generation.current;
    commit.current = null; loaded.current = {}; loading.current = new Set(); setView(empty());
    if (!disabledRef.current) void load(".", current);
    return () => { generation.current++; };
  }, [load, authorityKey]);
  useEffect(() => { if (!disabled) void load("."); }, [disabled, load]);
  const busy = view.loading.length > 0, failed = Object.keys(view.errors).length > 0;
  const ready = view.nodes["."] !== undefined;
  useEffect(() => { onAvailabilityChange?.({ loading: busy, error: failed, ready }); }, [busy, failed, ready, onAvailabilityChange]);
  function expand(path: string) {
    const opening = !view.expanded.has(path);
    setView(value => { const expanded = new Set(value.expanded); if (opening) expanded.add(path); else expanded.delete(path); return { ...value, expanded }; });
    if (opening) void load(path);
  }
  function feedback(parent: string) {
    return <>{view.loading.includes(parent) && <li role="status" className="workspace-folder-feedback">불러오는 중…</li>}{Object.hasOwn(view.errors,parent) && <li role="alert" className="workspace-folder-feedback">{view.errors[parent]}<Button variant="ghost" disabled={disabled} onClick={() => void load(parent)}>다시 시도</Button></li>}</>;
  }
  function children(parent: string) {
    return <ul className={parent === "." ? "workspace-folder-list" : "workspace-folder-children"}>
      {(Object.hasOwn(view.nodes,parent)?view.nodes[parent]:[]).map(node => <li key={node.path}>
        <div className="workspace-folder-row"><label><ScopeCheckbox path={node.path} rules={rules} onChange={onChange} disabled={disabled} /><Folder aria-hidden="true" /><span className="truncate" title={node.path}>{node.name}</span></label>{!Object.hasOwn(view.nodes,node.path)||view.nodes[node.path].length!==0 ? <IconButton disabled={disabled} label={`${node.path} ${view.expanded.has(node.path) ? "접기" : "펼치기"}`} aria-expanded={view.expanded.has(node.path)} onClick={() => expand(node.path)}>{view.expanded.has(node.path) ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}</IconButton> : <span className="workspace-folder-action-space" />}</div>
        {view.expanded.has(node.path) && children(node.path)}
      </li>)}
      {feedback(parent)}
    </ul>;
  }
  return <div role="group" aria-label="문서 폴더" data-disabled={disabled} className="workspace-folder-tree">
    <div className="workspace-folder-heading">문서 폴더</div>
    <div className="workspace-folder-row workspace-folder-all"><label><ScopeCheckbox path="." rules={rules} onChange={onChange} disabled={disabled} /><Folder aria-hidden="true" /><span>전체</span></label></div>
    <div className="workspace-folder-viewport" role="region" aria-label="문서 폴더 목록" tabIndex={0} data-testid="folder-scroll">{children(".")}{view.nodes["."]?.length === 0 && <p className="workspace-folder-feedback">폴더가 없어요.</p>}</div>
  </div>;
}
