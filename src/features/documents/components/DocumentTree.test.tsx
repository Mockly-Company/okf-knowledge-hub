import axe from "axe-core";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DocumentCatalog, DocumentTreeEntry } from "../model";
import { DocumentTree } from "./DocumentTree";

const mapSummary = {
  path: "docs/api/map.md",
  fileName: "map.md",
  title: "지도 API",
  documentId: null,
  frontmatterStatus: { status: "valid" as const },
  modifiedAtUnixMs: 1,
  size: 100,
};

const longTitle = "검색 결과가 없을 때 사용자에게 보여주는 매우 긴 안내 문서";
const longFolderName = "검색 결과가 없을 때 사용자에게 보여주는 매우 긴 문서 폴더";

const catalog: DocumentCatalog = {
  documents: [mapSummary],
  roots: [
    {
      kind: "folder",
      name: "api",
      path: "docs/api",
      children: [
        { kind: "document", summary: mapSummary },
        {
          kind: "document",
          summary: {
            ...mapSummary,
            path: "docs/api/empty-state.md",
            fileName: "empty-state.md",
            title: longTitle,
          },
        },
      ],
    },
  ],
};

const longFolderEntries: DocumentTreeEntry[] = [
  {
    kind: "folder",
    name: longFolderName,
    path: "docs/long-folder",
    children: [{ kind: "document", summary: mapSummary }],
  },
];

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("DocumentTree", () => {
  it("offers the full folder name on hover even for short names that can be clipped by indentation", async () => {
    const user = userEvent.setup();
    render(<DocumentTree entries={catalog.roots} selectedPath={null} onSelectDocument={() => {}} />);
    await user.hover(screen.getByRole("treeitem", { name: "api" }));
    expect(await screen.findByRole("tooltip")).toHaveTextContent("api");
  });
  it("keeps secondary folders read-only without changing their document keys", async () => {
    const user = userEvent.setup();
    const onSelectDocument = vi.fn();
    const secondary = { ...mapSummary, path: "repo:team/handbook/docs/api/map.md" };
    render(<DocumentTree entries={[{ kind: "folder", name: "handbook", path: "repo:team/handbook", children: [{ kind: "document", summary: secondary }] }]}
      selectedPath={secondary.path} onSelectDocument={onSelectDocument} onNewDocument={() => {}} />);
    expect(screen.queryByRole("button", { name: "handbook에 새 문서" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("treeitem", { name: "지도 API" }));
    expect(onSelectDocument).toHaveBeenCalledWith(secondary.path);
  });
  it("expands folders without navigating and opens documents", async () => {
    const user = userEvent.setup();
    const onSelectDocument = vi.fn();
    render(
      <DocumentTree
        entries={catalog.roots}
        selectedPath={null}
        onSelectDocument={onSelectDocument}
      />,
    );

    const folder = screen.getByRole("treeitem", { name: "api" });
    expect(folder).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("treeitem", { name: "지도 API" })).toBeNull();

    await user.click(folder);

    expect(folder).toHaveAttribute("aria-expanded", "true");
    expect(onSelectDocument).not.toHaveBeenCalled();

    await user.click(screen.getByRole("treeitem", { name: "지도 API" }));
    expect(onSelectDocument).toHaveBeenCalledWith("docs/api/map.md");
  });

  it("supports ArrowRight and ArrowLeft folder navigation", async () => {
    const user = userEvent.setup();
    render(
      <DocumentTree
        entries={catalog.roots}
        selectedPath={null}
        onSelectDocument={() => {}}
      />,
    );
    const folder = screen.getByRole("treeitem", { name: "api" });
    folder.focus();

    await user.keyboard("{ArrowRight}");
    expect(folder).toHaveAttribute("aria-expanded", "true");

    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("treeitem", { name: "지도 API" })).toHaveFocus();

    await user.keyboard("{ArrowLeft}");
    expect(folder).toHaveFocus();

    await user.keyboard("{ArrowLeft}");
    expect(folder).toHaveAttribute("aria-expanded", "false");
  });

  it("expands the selected document ancestors and keeps long labels available", () => {
    render(
      <DocumentTree
        entries={catalog.roots}
        selectedPath="docs/api/empty-state.md"
        onSelectDocument={() => {}}
      />,
    );

    expect(screen.getByRole("treeitem", { name: "api" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    const document = screen.getByRole("treeitem", { name: longTitle });
    expect(document).toHaveAttribute("aria-selected", "true");
    expect(document).toHaveAttribute("title", longTitle);
  });

  it("keeps exactly one tree item in the Tab sequence", async () => {
    const user = userEvent.setup();
    render(
      <DocumentTree
        entries={catalog.roots}
        selectedPath={null}
        onSelectDocument={() => {}}
      />,
    );
    const folder = screen.getByRole("treeitem", { name: "api" });
    await user.click(folder);

    const visibleItems = screen.getAllByRole("treeitem");
    expect(visibleItems.filter((item) => item.tabIndex === 0)).toHaveLength(1);
    expect(
      visibleItems.filter((item) => item.tabIndex === -1),
    ).toHaveLength(visibleItems.length - 1);
  });

  it("shows an empty state without adding search to the sidebar", () => {
    render(
      <DocumentTree
        entries={[]}
        selectedPath={null}
        onSelectDocument={() => {}}
      />,
    );

    expect(screen.getByText("표시할 문서가 없습니다.")).toBeVisible();
    expect(screen.queryByRole("searchbox")).toBeNull();
  });

  it("opens document creation with the selected tree folder", async () => {
    const user = userEvent.setup();
    const onNewDocument = vi.fn();
    render(
      <DocumentTree
        entries={catalog.roots}
        selectedPath={null}
        onSelectDocument={() => {}}
        onNewDocument={onNewDocument}
      />,
    );

    await user.click(screen.getByRole("button", { name: "api에 새 문서" }));

    expect(onNewDocument).toHaveBeenCalledWith("docs/api");
    expect(screen.getByRole("treeitem", { name: "api" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("uses named icon-button primitives for tree-level creation actions", () => {
    render(
      <DocumentTree
        entries={catalog.roots}
        selectedPath={null}
        onSelectDocument={() => {}}
        onNewDocument={() => {}}
      />,
    );

    const headerCreate = screen.getByRole("button", { name: "새 문서" });
    const folderCreate = screen.getByRole("button", { name: "api에 새 문서" });

    expect(headerCreate).toHaveAttribute(
      "data-variant",
      "icon",
    );
    expect(folderCreate).toHaveAttribute(
      "data-variant",
      "icon",
    );
    expect(headerCreate.querySelector(".lucide-file-plus-corner")).not.toBeNull();
    expect(folderCreate.querySelector(".lucide-file-plus-corner")).not.toBeNull();
  });

  it("keeps a long folder label in the row that owns its create action reserve", () => {
    render(
      <DocumentTree
        entries={longFolderEntries}
        selectedPath={null}
        onSelectDocument={() => {}}
        onNewDocument={() => {}}
      />,
    );

    const row = screen.getByRole("treeitem", { name: longFolderName });
    const create = screen.getByRole("button", {
      name: `${longFolderName}에 새 문서`,
    });
    const label = screen.getByText(longFolderName);

    expect(row).toHaveClass("document-tree__row");
    expect(row).toContainElement(create);
    expect(label).toHaveClass("document-tree__label");
    expect(row).toHaveAttribute("title", longFolderName);
  });

  it("activates the nested create button with keyboard without toggling its folder", async () => {
    const user = userEvent.setup();
    const onNewDocument = vi.fn();
    render(
      <DocumentTree
        entries={catalog.roots}
        selectedPath={null}
        onSelectDocument={() => {}}
        onNewDocument={onNewDocument}
      />,
    );

    const folder = screen.getByRole("treeitem", { name: "api" });
    const createButton = screen.getByRole("button", { name: "api에 새 문서" });

    createButton.focus();
    expect(createButton).toHaveFocus();
    expect(folder).toHaveAttribute("aria-expanded", "false");

    await user.keyboard("{Enter}");

    expect(onNewDocument).toHaveBeenCalledTimes(1);
    expect(onNewDocument).toHaveBeenCalledWith("docs/api");
    expect(folder).toHaveAttribute("aria-expanded", "false");

    await user.keyboard(" ");

    expect(onNewDocument).toHaveBeenCalledTimes(2);
    expect(onNewDocument).toHaveBeenNthCalledWith(2, "docs/api");
    expect(folder).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps header actions outside the tree's required child semantics", async () => {
    const { container } = render(
      <DocumentTree
        entries={catalog.roots}
        selectedPath={null}
        onSelectDocument={() => {}}
        onNewDocument={() => {}}
      />,
    );

    const result = await axe.run(container, {
      runOnly: {
        type: "rule",
        values: ["aria-required-children"],
      },
    });

    expect(result.violations).toEqual([]);
  });
});
