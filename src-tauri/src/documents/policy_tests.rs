use super::{
    contract::IndexStatus,
    reader::DocumentReader,
    runtime::{DocumentRuntime, DocumentSource, DocumentWorkspace, FileSystemDocumentSource},
};
use crate::workspace::model::{DocumentScopePolicy, WorkspaceDocument};
use std::{fs, path::Path, time::Duration};
use tempfile::TempDir;
use uuid::Uuid;

fn yaml(public: &str) -> String {
    format!("schema_version: 2\nworkspace: {{id: d5b90530-6041-47e3-a348-2bff3642d5fb, name: Team}}\ndocuments:\n  repositories:\n    - repository: {{id: R_DOCS, full_name: acme/docs}}\n      rules:\n        - {{path: docs, action: include}}\n        - {{path: docs/private, action: exclude}}\n        - {{path: docs/private/{public}, action: include}}\n        - {{path: docs/private/{public}/secret, action: exclude}}\n")
}
fn policy(public: &str) -> DocumentScopePolicy {
    WorkspaceDocument::parse(&yaml(public))
        .unwrap()
        .config
        .documents
        .repositories[0]
        .scope_policy()
}
fn fixture() -> TempDir {
    let temp = TempDir::new().unwrap();
    for (path, body) in [
        ("docs/readme.md", "# Visible needle"),
        ("docs/private/hidden.md", "# Hidden needle"),
        ("docs/private/public/page.md", "# Public needle"),
        ("docs/private/public/page.html", "<link rel=\"stylesheet\" href=\"../hidden.css\"><img src=\"../hidden.png\"><h1>Public</h1>"),
        ("docs/private/public/secret/a.md", "# Secret needle"),
        ("docs/private/hidden.css", "body{color:SECRET}"),
        ("docs/private/hidden.png", "private image bytes"),
        ("docs/private/public/visible.png", "public image bytes"),
        ("docs/.aws/keys.md", "credential body"),
        (".okf/workspace.yml", &yaml("public")),
    ] { let file=temp.path().join(path);fs::create_dir_all(file.parent().unwrap()).unwrap();fs::write(file,body).unwrap(); }
    temp
}
fn workspace(temp: &TempDir, policy: DocumentScopePolicy) -> DocumentWorkspace {
    DocumentWorkspace {
        workspace_id: Uuid::new_v4(),
        repository_root: temp.path().into(),
        document_roots: policy.discovery_roots(),
        excluded_paths: policy.legacy_exclusions(),
        scope_policy: Some(policy),
        additional_repositories: vec![],
        source_config: None,
        registered_guard: None,
        cache_path: temp.path().join("index.sqlite3"),
    }
}
fn reader(root: &Path, policy: DocumentScopePolicy) -> DocumentReader {
    DocumentReader::with_policy(
        root,
        &policy.discovery_roots(),
        &policy.legacy_exclusions(),
        Some(policy),
    )
    .unwrap()
}

#[test]
fn overlapping_roots_keep_one_folder_tree_in_cold_and_cached_catalogs() {
    use super::contract::DocumentTreeEntry;
    fn paths(entries: &[DocumentTreeEntry]) -> Vec<String> {
        let mut result = vec![];
        for entry in entries {
            match entry {
                DocumentTreeEntry::Folder { path, children, .. } => {
                    result.push(path.clone());
                    result.extend(paths(children));
                }
                DocumentTreeEntry::Document { summary } => result.push(summary.path.clone()),
            }
        }
        result
    }
    let temp = fixture();
    for roots in [
        vec!["docs", "docs/private/public"],
        vec!["docs/private/public", "docs"],
        vec!["./docs", "docs/", "docs\\private\\public"],
    ] {
        let mut workspace = workspace(&temp, policy("public"));
        workspace.document_roots = roots.iter().map(|root| (*root).into()).collect();
        let cold = FileSystemDocumentSource.discover(&workspace).unwrap();
        let cached = super::indexer::catalog_from_summaries(
            &workspace.document_roots,
            cold.documents.clone(),
        );
        for catalog in [cold, cached] {
            assert_eq!(
                paths(&catalog.roots),
                [
                    "docs",
                    "docs/private",
                    "docs/private/public",
                    "docs/private/public/page.md",
                    "docs/readme.md",
                ],
                "roots={roots:?}"
            );
            assert_eq!(
                catalog
                    .documents
                    .iter()
                    .map(|doc| doc.path.as_str())
                    .collect::<Vec<_>>(),
                ["docs/private/public/page.md", "docs/readme.md"]
            );
        }
    }
}

#[tokio::test]
async fn app_and_local_mcp_agree_on_v2_lists_and_direct_reads() {
    let temp = fixture();
    let workspace = workspace(&temp, policy("public"));
    let app = FileSystemDocumentSource.discover(&workspace).unwrap();
    let mcp = crate::automation::AutomationRuntime::load(&crate::automation::AutomationOverrides {
        app_data_dir: Some(temp.path().join("app-data")),
        workspace_dir: Some(temp.path().into()),
        docs_repo: Some("acme/docs".into()),
        ..Default::default()
    })
    .unwrap();
    let app_paths: Vec<_> = app.documents.iter().map(|d| d.path.clone()).collect();
    let mut mcp_paths: Vec<_> = mcp
        .list_docs()
        .unwrap()
        .into_iter()
        .map(|d| d.path)
        .collect();
    mcp_paths.sort();
    assert_eq!(app_paths, ["docs/private/public/page.md", "docs/readme.md"]);
    assert_eq!(mcp_paths, app_paths);
    assert_eq!(mcp.validate_docs().unwrap().checked_documents, 2);
    assert!(mcp.read_doc("docs/private/public/page.md").is_ok());
    let body = FileSystemDocumentSource
        .read_body(&workspace, "docs/private/public/page.md")
        .await;
    assert!(
        body.is_ok(),
        "body={body:?}, root={:?}, canonical={:?}",
        workspace.repository_root,
        workspace.repository_root.canonicalize()
    );
    for path in [
        "docs/private/hidden.md",
        "docs/private/public/secret/a.md",
        "docs/.aws/keys.md",
    ] {
        assert!(mcp.read_doc(path).is_err(), "{path}");
        assert!(
            FileSystemDocumentSource
                .read_body(&workspace, path)
                .await
                .is_err(),
            "{path}"
        );
    }
}

#[test]
fn reinclusion_does_not_expose_excluded_images_css_or_aliases() {
    let temp = fixture();
    let reader = reader(temp.path(), policy("public"));
    let content = reader.read_document("docs/private/public/page.md").unwrap();
    let html = content.companion_html.unwrap().html;
    assert!(!html.contains("SECRET"));
    assert!(!html.contains("data:image/png"));
    assert!(reader.read_asset("docs/private/hidden.png").is_err());
    assert!(reader.read_asset("docs/private/public/visible.png").is_ok());
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(
            temp.path().join("docs/private/hidden.md"),
            temp.path().join("docs/private/public/alias.md"),
        )
        .unwrap();
        let outside = TempDir::new().unwrap();
        fs::write(outside.path().join("outside.md"), "outside").unwrap();
        std::os::unix::fs::symlink(
            outside.path().join("outside.md"),
            temp.path().join("docs/private/public/outside.md"),
        )
        .unwrap();
        assert!(reader
            .read_document("docs/private/public/alias.md")
            .is_err());
        assert!(reader
            .read_document("docs/private/public/outside.md")
            .is_err());
    }
}

#[cfg(unix)]
#[test]
fn excluded_companion_alias_is_neither_advertised_nor_embedded() {
    use crate::workspace::model::{FolderScopeAction, FolderScopeRule};
    let temp = fixture();
    let mut definition = WorkspaceDocument::parse(&yaml("public")).unwrap();
    definition.config.documents.repositories[0]
        .rules
        .as_mut()
        .unwrap()
        .push(FolderScopeRule {
            path: "docs/private/public/page.html".into(),
            action: FolderScopeAction::Exclude,
            extra: Default::default(),
        });
    let policy = definition.config.documents.repositories[0].scope_policy();
    let html = temp.path().join("docs/private/public/page.html");
    fs::remove_file(&html).unwrap();
    fs::write(
        temp.path().join("docs/private/public/visible.html"),
        "<h1>Alias target</h1>",
    )
    .unwrap();
    std::os::unix::fs::symlink("visible.html", &html).unwrap();
    let catalog = FileSystemDocumentSource
        .discover(&workspace(&temp, policy.clone()))
        .unwrap();
    assert!(
        !catalog
            .documents
            .iter()
            .find(|doc| doc.path == "docs/private/public/page.md")
            .unwrap()
            .has_companion_html
    );
    let content = reader(temp.path(), policy)
        .read_document("docs/private/public/page.md")
        .unwrap();
    assert!(content.companion_html.is_none());
}

async fn wait_ready(runtime: &DocumentRuntime, id: Uuid) {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if matches!(
                runtime.snapshot(id).unwrap().index_status,
                IndexStatus::Ready | IndexStatus::Degraded { .. }
            ) {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn warm_cache_and_search_drop_previously_reincluded_documents() {
    let temp = fixture();
    let mut workspace = workspace(&temp, policy("public"));
    let runtime = DocumentRuntime::new();
    let first = Uuid::new_v4();
    runtime
        .start_session(first, workspace.clone())
        .await
        .unwrap();
    wait_ready(&runtime, first).await;
    assert_eq!(
        runtime
            .search(first, "needle", 20)
            .await
            .unwrap()
            .items
            .len(),
        2
    );
    runtime.stop_session(first).await.unwrap();
    let changed = policy("other");
    fs::create_dir_all(temp.path().join("docs/private/other")).unwrap();
    workspace.document_roots = changed.discovery_roots();
    workspace.scope_policy = Some(changed);
    let second = Uuid::new_v4();
    let snapshot = runtime.start_session(second, workspace).await.unwrap();
    assert_eq!(snapshot.catalog.documents.len(), 1);
    wait_ready(&runtime, second).await;
    assert_eq!(
        runtime
            .search(second, "needle", 20)
            .await
            .unwrap()
            .items
            .len(),
        1
    );
    assert!(runtime.search(first, "needle", 20).await.is_err());
    runtime.stop_session(second).await.unwrap();
}
