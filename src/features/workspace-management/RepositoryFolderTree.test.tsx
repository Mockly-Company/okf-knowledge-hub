import { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { RepositoryFolderTree } from "./RepositoryFolderTree";
import type { FolderPage, FolderRequest, FolderScopeRule } from "./model";
afterEach(cleanup);
const page = (parent: string, paths: string[]): FolderPage => ({ repository: { id: "R1", full_name: "team/docs" }, commit: "a".repeat(40), parent, nodes: paths.map(path => ({ path, name: path.split("/").at(-1)! })), hasMore: false, continuation: null, truncated: false, recursiveFallback: false });
const gateway = { listFolders: async (_draft: string, request: FolderRequest) => request.parent === "." ? page(".", ["docs"]) : request.parent === "docs" ? page("docs", ["docs/private"]) : request.parent === "docs/private" ? page("docs/private", ["docs/private/public"]) : page(request.parent, []) };
function Harness({ disabled = false, api = gateway }: { disabled?: boolean; api?: typeof gateway }) {
  const [rules, setRules] = useState<FolderScopeRule[]>([{ path: "docs", action: "include" }]);
  return <><RepositoryFolderTree draftId="D1" repositoryId="R1" authorityKey="A" gateway={api} disabled={disabled} rules={rules} onChange={setRules} /><output aria-label="rules">{JSON.stringify(rules)}</output><button>외부 하단 버튼</button></>;
}
describe("RepositoryFolderTree", () => {
  it("loads prototype-named folders as ordinary paths",async()=>{
    let calls=0;const api={listFolders:async(_draft:string,request:FolderRequest)=>{calls++;return request.parent==="."?page(".",["constructor","__proto__","toString"]):page(request.parent,[`${request.parent}/child`]);}};
    render(<Harness api={api}/>);
    for(const name of ["constructor","__proto__","toString"]){fireEvent.click(await screen.findByRole("button",{name:`${name} 펼치기`}));expect(await screen.findByRole("checkbox",{name:`${name}/child`})).toBeInTheDocument();}
    for(const name of ["constructor","__proto__","toString"]){fireEvent.click(screen.getByRole("button",{name:`${name} 접기`}));fireEvent.click(screen.getByRole("button",{name:`${name} 펼치기`}));}
    expect(calls).toBe(4);
  });
  it("parent_and_child_remain_editable and reinclude a grandchild", async () => {
    render(<Harness />);
    expect(await screen.findByRole("checkbox", { name: "docs" })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "docs 펼치기" }));
    const child = await screen.findByRole("checkbox", { name: "docs/private" });
    expect(child).toBeEnabled(); expect(child).toBeChecked();
    fireEvent.click(child);
    fireEvent.click(screen.getByRole("button", { name: "docs/private 펼치기" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "docs/private/public" }));
    expect(JSON.parse(screen.getByLabelText("rules").textContent!)).toEqual([{ path: "docs", action: "include" }, { path: "docs/private", action: "exclude" }, { path: "docs/private/public", action: "include" }]);
    expect(screen.getByRole("checkbox", { name: "docs" })).toBePartiallyChecked();
    expect(screen.queryByText("포함됨")).not.toBeInTheDocument();
  });
  it("keeps selections and the same scroll container when document purpose is disabled", async () => {
    const view = render(<Harness />);
    await screen.findByRole("checkbox", { name: "docs" });
    const viewport = screen.getByTestId("folder-scroll");
    expect(viewport).not.toContainElement(screen.getByRole("button", { name: "외부 하단 버튼" }));
    view.rerender(<Harness disabled />);
    expect(screen.getByRole("checkbox", { name: "docs" })).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: "docs" })).toBeChecked();
    expect(screen.getByTestId("folder-scroll")).toBe(viewport);
    view.rerender(<Harness />);
    expect(screen.getByRole("checkbox", { name: "docs" })).toBeEnabled();
  });
  it("ignores a late folder response after repository changes", async () => {
    let resolve!: (page: FolderPage) => void;
    const old = { listFolders: () => new Promise<FolderPage>(done => { resolve = done; }) };
    const view = render(<RepositoryFolderTree draftId="D1" repositoryId="R1" authorityKey="A" gateway={old} rules={[]} onChange={() => {}} />);
    const next = { listFolders: async () => ({ ...page(".", ["new"]), repository: { id: "R2", full_name: "team/new" } }) };
    view.rerender(<RepositoryFolderTree draftId="D1" repositoryId="R2" authorityKey="A" gateway={next} rules={[]} onChange={() => {}} />);
    await screen.findByRole("checkbox", { name: "new" });
    await act(async () => resolve(page(".", ["old"])));
    expect(screen.queryByRole("checkbox", { name: "old" })).not.toBeInTheDocument();
  });
  it("does not accept a truncated folder response as a complete list", async () => {
    render(<Harness api={{ listFolders: async () => ({ ...page(".", ["docs"]), truncated: true }) }} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("끝까지");
  });
});
