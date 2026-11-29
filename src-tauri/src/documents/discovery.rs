use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::fs;
use std::io::{BufRead, BufReader, Read, Seek};
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use crate::error::{AppError, ErrorCode};

use super::contract::{DocumentCatalog, DocumentSummary, DocumentTreeEntry, FrontmatterStatus};
use super::frontmatter::{parse_document_reader, MAX_UNTERMINATED_FRONTMATTER_BYTES};
#[cfg(test)]
use super::reader::resolve_companion_html;
use super::reader::{
    is_reserved_markdown_path, lower_stem_key, resolve_companion_html_with_scope,
    scan_markdown_preview, sort_companion_html_candidates, validate_companion_html_path,
    MAX_PREVIEW_SCAN_BYTES,
};

/// Advances `reader` past a leading `---` … `---`/`...` block, mirroring
/// `strip_leading_frontmatter` without buffering the block. Returns `false` when the block has
/// no closing delimiter within `MAX_UNTERMINATED_FRONTMATTER_BYTES` (reader position is then
/// unspecified).
fn skip_leading_frontmatter_block<R: BufRead>(reader: &mut R) -> bool {
    let is_marker = |line: &[u8], markers: &[&[u8]]| {
        let end = line
            .iter()
            .rposition(|byte| !matches!(byte, b'\r' | b'\n'))
            .map_or(0, |index| index + 1);
        markers.contains(&&line[..end])
    };
    let mut line = Vec::new();
    let mut consumed = 0usize;
    let mut first = true;
    loop {
        line.clear();
        let remaining = MAX_UNTERMINATED_FRONTMATTER_BYTES.saturating_sub(consumed);
        if remaining == 0 {
            return false;
        }
        match (&mut *reader)
            .take(remaining as u64)
            .read_until(b'\n', &mut line)
        {
            Ok(0) | Err(_) => return false,
            Ok(read) => consumed += read,
        }
        if first {
            if !is_marker(&line, &[b"---"]) {
                return false;
            }
            first = false;
        } else if is_marker(&line, &[b"---", b"..."]) {
            return true;
        }
    }
}

pub fn discover_documents(
    repository_root: &Path,
    roots: &[String],
) -> Result<DocumentCatalog, AppError> {
    discover_documents_with_exclusions(repository_root, roots, &[])
}

pub fn discover_documents_with_exclusions(
    repository_root: &Path,
    roots: &[String],
    exclusions: &[String],
) -> Result<DocumentCatalog, AppError> {
    discover_documents_with_policy(repository_root, roots, exclusions, None)
}

pub fn discover_documents_with_policy(
    repository_root: &Path,
    roots: &[String],
    exclusions: &[String],
    policy: Option<crate::workspace::model::DocumentScopePolicy>,
) -> Result<DocumentCatalog, AppError> {
    let repository_root = repository_root.canonicalize().map_err(|error| {
        document_path_error(
            repository_root,
            format!("repository cannot be read: {error}"),
        )
    })?;
    for root in roots {
        resolve_root(&repository_root, root)?;
    }
    let visible_roots = roots
        .iter()
        .filter(|root| !contains_git_component(root))
        .cloned()
        .collect::<Vec<_>>();
    let scope = super::reader::DocumentReader::with_policy(
        &repository_root,
        &visible_roots,
        exclusions,
        policy,
    )?;
    // An explicit symlink root can target a sibling of its lexical parent.
    // Only canonical containment proves that the parent scan covers it.
    let canonical_roots = visible_roots
        .iter()
        .map(|root| {
            let path = portable_path(&repository_root, &resolve_root(&repository_root, root)?);
            Ok(if path.is_empty() { ".".into() } else { path })
        })
        .collect::<Result<Vec<String>, AppError>>()?;
    let mut documents = Vec::new();
    let mut seen_documents = HashSet::new();
    let mut tree_roots = Vec::new();

    for root in &minimal_tree_roots(&canonical_roots) {
        let root_path = resolve_root(&repository_root, root)?;
        if contains_git_component(root) || !scope.allows_path(&root_path) {
            continue;
        }
        let mut visited_directories = HashSet::from([root_path.clone()]);
        let tree = discover_directory(
            &repository_root,
            &root_path,
            &root_path,
            &mut visited_directories,
            &mut documents,
            &mut seen_documents,
            &scope,
        )?;
        tree_roots.push(tree);
    }

    documents
        .sort_by(|left, right| compare_display(&left.path, &left.path, &right.path, &right.path));
    tree_roots.sort_by(compare_tree_entries);
    Ok(DocumentCatalog {
        documents,
        roots: tree_roots,
    })
}

/// Display a covered subtree once, without changing the complete access policy.
/// Component boundaries distinguish `docs` from independent roots like `docs2`.
pub(crate) fn minimal_tree_roots(roots: &[String]) -> Vec<String> {
    use crate::workspace::model::document_scopes::{normalized_path, within};
    let normalized: Vec<_> = roots
        .iter()
        .filter_map(|root| normalized_path(root))
        .collect();
    normalized
        .iter()
        .enumerate()
        .filter(|(index, root)| {
            !normalized.iter().enumerate().any(|(other_index, other)| {
                (*index != other_index)
                    && within(root, other)
                    && (*root != other || other_index < *index)
            })
        })
        .map(|(_, root)| root.clone())
        .collect()
}

fn resolve_root(repository_root: &Path, configured_root: &str) -> Result<PathBuf, AppError> {
    let normalized = configured_root.replace('\\', "/");
    let path = Path::new(&normalized);
    if normalized.trim().is_empty()
        || path.is_absolute()
        || has_windows_drive_prefix(&normalized)
        || path
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(document_path_error(
            Path::new(configured_root),
            "configured document root escapes the repository",
        ));
    }

    let root_path = repository_root.join(path);
    let canonical_root = root_path.canonicalize().map_err(|error| {
        document_path_error(&root_path, format!("document root cannot be read: {error}"))
    })?;
    if !canonical_root.starts_with(repository_root)
        || !fs::metadata(&canonical_root)
            .map_err(|error| document_path_error(&canonical_root, error.to_string()))?
            .is_dir()
    {
        return Err(document_path_error(
            &root_path,
            "configured document root must be a directory inside the repository",
        ));
    }
    Ok(canonical_root)
}

fn discover_directory(
    repository_root: &Path,
    configured_root: &Path,
    directory: &Path,
    visited_directories: &mut HashSet<PathBuf>,
    documents: &mut Vec<DocumentSummary>,
    seen_documents: &mut HashSet<PathBuf>,
    scope: &super::reader::DocumentReader,
) -> Result<DocumentTreeEntry, AppError> {
    let mut children = Vec::new();
    let entries = fs::read_dir(directory)
        .map_err(|error| document_path_error(directory, error.to_string()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| document_path_error(directory, error.to_string()))?;

    // 디렉터리 스캔 결과를 소문자 stem별로 1회 색인해 대소문자 구분 FS의 .HTML/.Html·상대 stem 대소문자 변형도 추가 read_dir 없이 판별한다.
    let mut html_candidates_by_stem: HashMap<String, Vec<PathBuf>> = HashMap::new();
    for entry in &entries {
        if entry.file_name() == OsStr::new(".git") {
            continue;
        }
        let entry_path = entry.path();
        if is_html(&entry_path) {
            if let Some(stem_key) = lower_stem_key(&entry_path) {
                html_candidates_by_stem
                    .entry(stem_key)
                    .or_default()
                    .push(entry_path);
            }
        }
    }
    for bucket in html_candidates_by_stem.values_mut() {
        sort_companion_html_candidates(bucket, None);
    }

    for entry in entries {
        if entry.file_name() == OsStr::new(".git") {
            continue;
        }
        let path = entry.path();
        if !scope.allows_path(&path) {
            continue;
        }
        let canonical_path = path
            .canonicalize()
            .map_err(|error| document_path_error(&path, error.to_string()))?;
        if !canonical_path.starts_with(repository_root)
            || !canonical_path.starts_with(configured_root)
            || is_git_path(repository_root, &canonical_path)
        {
            continue;
        }
        let metadata = fs::metadata(&canonical_path)
            .map_err(|error| document_path_error(&canonical_path, error.to_string()))?;

        if metadata.is_dir() && visited_directories.insert(canonical_path.clone()) {
            children.push(discover_directory(
                repository_root,
                configured_root,
                &canonical_path,
                visited_directories,
                documents,
                seen_documents,
                scope,
            )?);
        } else if metadata.is_file() && is_markdown(&canonical_path) {
            let sibling_candidates = (canonical_path.parent() == Some(directory)).then(|| {
                lower_stem_key(&canonical_path)
                    .and_then(|key| html_candidates_by_stem.get(&key))
                    .map(Vec::as_slice)
                    .unwrap_or(&[])
            });
            let summary = summarize_document(
                repository_root,
                &canonical_path,
                metadata,
                sibling_candidates,
                scope,
            )?;
            if seen_documents.insert(canonical_path) {
                documents.push(summary.clone());
                children.push(DocumentTreeEntry::Document { summary });
            }
        }
    }

    children.sort_by(compare_tree_entries);
    Ok(DocumentTreeEntry::Folder {
        name: directory
            .file_name()
            .and_then(OsStr::to_str)
            .unwrap_or_default()
            .to_owned(),
        path: portable_path(repository_root, directory),
        children,
    })
}

fn summarize_document(
    repository_root: &Path,
    path: &Path,
    metadata: fs::Metadata,
    sibling_html_candidates: Option<&[PathBuf]>,
    scope: &super::reader::DocumentReader,
) -> Result<DocumentSummary, AppError> {
    let file =
        fs::File::open(path).map_err(|error| document_path_error(path, error.to_string()))?;
    let file_name = path
        .file_name()
        .and_then(OsStr::to_str)
        .unwrap_or_default()
        .to_owned();
    let mut reader = BufReader::new(file);
    let parsed = parse_document_reader(&mut reader, &file_name);
    let relative_path = portable_path(repository_root, path);
    let (fallback_description, preview_headings, linked_paths) = match parsed.frontmatter_status {
        FrontmatterStatus::Invalid { .. } => {
            // The parser stopped somewhere inside the broken block, so re-read from the start and
            // drop the delimited block the same way `document_content_from_bytes` does; otherwise
            // YAML lines such as `title: [broken` become the fallback description. The block is
            // skipped line by line (no buffering of the whole block) up to the parser's limit.
            let _ = reader.rewind();
            if skip_leading_frontmatter_block(&mut reader) {
                scan_markdown_preview(
                    &mut reader,
                    MAX_PREVIEW_SCAN_BYTES,
                    &relative_path,
                    &parsed.frontmatter_links,
                )
            } else {
                // Without a closing delimiter the body cannot be told apart from YAML lines, so
                // keep headings/links but never derive a description from it.
                let _ = reader.rewind();
                let (_, headings, links) = scan_markdown_preview(
                    &mut reader,
                    MAX_PREVIEW_SCAN_BYTES,
                    &relative_path,
                    &parsed.frontmatter_links,
                );
                (None, headings, links)
            }
        }
        _ => {
            if matches!(parsed.frontmatter_status, FrontmatterStatus::Missing) {
                let _ = reader.rewind();
            }
            scan_markdown_preview(
                &mut reader,
                MAX_PREVIEW_SCAN_BYTES,
                &relative_path,
                &parsed.frontmatter_links,
            )
        }
    };
    let modified_at_unix_ms = match metadata.modified() {
        Ok(modified) => match modified.duration_since(UNIX_EPOCH) {
            Ok(duration) => duration.as_millis().min(i64::MAX as u128) as i64,
            Err(error) => -(error.duration().as_millis().min(i64::MAX as u128) as i64),
        },
        Err(_) => 0,
    };

    let has_companion_html = !is_reserved_markdown_path(&relative_path, &file_name)
        && match sibling_html_candidates {
            Some(candidates) => candidates.iter().any(|candidate| {
                scope.allows_path(candidate)
                    && validate_companion_html_path(repository_root, candidate)
                        .is_some_and(|(canonical, _)| scope.allows_path(&canonical))
            }),
            None => resolve_companion_html_with_scope(repository_root, path, |candidate| {
                scope.allows_path(candidate)
            })
            .is_some(),
        };

    Ok(DocumentSummary {
        path: relative_path,
        file_name,
        title: parsed.title,
        document_id: parsed.document_id,
        frontmatter_status: parsed.frontmatter_status,
        doc_type: parsed.doc_type,
        domain: parsed.domain,
        status: parsed.status,
        impl_status: parsed.impl_status,
        impl_note: parsed.impl_note,
        description: parsed.description.or(fallback_description),
        preview_headings,
        linked_paths,
        designs: parsed.designs,
        wireframes: parsed.wireframes,
        has_companion_html,
        modified_at_unix_ms,
        size: metadata.len(),
    })
}

#[cfg(test)]
fn has_valid_companion_html(repository_root: &Path, markdown_path: &Path) -> bool {
    resolve_companion_html(repository_root, markdown_path).is_some()
}

fn is_markdown(path: &Path) -> bool {
    path.extension()
        .and_then(OsStr::to_str)
        .is_some_and(|extension| extension.eq_ignore_ascii_case("md"))
}

fn is_html(path: &Path) -> bool {
    path.extension()
        .and_then(OsStr::to_str)
        .is_some_and(|extension| extension.eq_ignore_ascii_case("html"))
}

fn portable_path(repository_root: &Path, path: &Path) -> String {
    path.strip_prefix(repository_root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn compare_tree_entries(left: &DocumentTreeEntry, right: &DocumentTreeEntry) -> Ordering {
    let (left_folder, left_name, left_path) = tree_sort_fields(left);
    let (right_folder, right_name, right_path) = tree_sort_fields(right);
    right_folder
        .cmp(&left_folder)
        .then_with(|| compare_display(left_name, left_path, right_name, right_path))
}

fn tree_sort_fields(entry: &DocumentTreeEntry) -> (bool, &str, &str) {
    match entry {
        DocumentTreeEntry::Folder { name, path, .. } => (true, name, path),
        DocumentTreeEntry::Document { summary } => (false, &summary.title, &summary.path),
    }
}

fn compare_display(
    left_name: &str,
    left_path: &str,
    right_name: &str,
    right_path: &str,
) -> Ordering {
    left_name
        .to_lowercase()
        .cmp(&right_name.to_lowercase())
        .then_with(|| left_path.cmp(right_path))
}

fn has_windows_drive_prefix(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn contains_git_component(path: &str) -> bool {
    path.replace('\\', "/")
        .split('/')
        .any(|component| component == ".git")
}

fn is_git_path(repository_root: &Path, path: &Path) -> bool {
    path.strip_prefix(repository_root).is_ok_and(|relative| {
        relative
            .components()
            .any(|component| component.as_os_str() == OsStr::new(".git"))
    })
}

fn document_path_error(path: &Path, reason: impl Into<String>) -> AppError {
    AppError::new(
        ErrorCode::DocumentPathInvalid,
        "문서 경로를 읽을 수 없습니다.",
    )
    .with_detail("path", path.display().to_string())
    .with_detail("reason", reason)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::io::{BufRead, Read};

    use tempfile::TempDir;

    use crate::documents::contract::{DocumentTreeEntry, FrontmatterStatus};
    use crate::documents::discovery::discover_documents;
    use crate::documents::frontmatter::parse_document_reader;
    use crate::error::ErrorCode;

    #[test]
    fn discovery_includes_only_markdown_below_configured_roots() {
        let repo = fixture_repo(&[
            ("docs/api.md", "---\ntitle: API\n---\n"),
            ("docs/data.json", "{}"),
            ("outside/ignored.md", "# ignored"),
        ]);
        let catalog = discover_documents(repo.path(), &["docs".into()]).unwrap();
        assert_eq!(
            catalog
                .documents
                .iter()
                .map(|document| document.path.as_str())
                .collect::<Vec<_>>(),
            ["docs/api.md"]
        );
    }

    #[test]
    fn discovery_rejects_a_root_that_escapes_the_repository() {
        let repo = fixture_repo(&[]);
        let error = discover_documents(repo.path(), &["../outside".into()]).unwrap_err();
        assert_eq!(error.code, ErrorCode::DocumentPathInvalid);
    }

    #[test]
    fn discovery_validates_an_escape_before_skipping_a_git_root() {
        let repo = fixture_repo(&[]);

        let error = discover_documents(repo.path(), &["../.git".into()]).unwrap_err();

        assert_eq!(error.code, ErrorCode::DocumentPathInvalid);
    }

    #[test]
    fn discovery_rejects_windows_style_root_escapes() {
        let repo = fixture_repo(&[]);

        let error = discover_documents(repo.path(), &["..\\outside".into()]).unwrap_err();

        assert_eq!(error.code, ErrorCode::DocumentPathInvalid);
    }

    #[test]
    fn discovery_skips_git_entries_and_orders_folders_before_documents() {
        let repo = fixture_repo(&[
            ("docs/zeta/last.MD", "# last"),
            ("docs/Alpha/first.md", "# first"),
            ("docs/readme.md", "# readme"),
            ("docs/.git/internal.md", "# internal"),
        ]);

        let catalog = discover_documents(repo.path(), &["docs".into()]).unwrap();
        assert_eq!(
            catalog
                .documents
                .iter()
                .map(|document| document.path.as_str())
                .collect::<Vec<_>>(),
            ["docs/Alpha/first.md", "docs/readme.md", "docs/zeta/last.MD"]
        );
        let DocumentTreeEntry::Folder { children, .. } = &catalog.roots[0] else {
            panic!();
        };
        assert!(
            matches!(children[0], DocumentTreeEntry::Folder { ref name, .. } if name == "Alpha")
        );
        assert!(
            matches!(children[1], DocumentTreeEntry::Folder { ref name, .. } if name == "zeta")
        );
        assert!(matches!(children[2], DocumentTreeEntry::Document { .. }));
    }

    #[test]
    fn discovery_skips_a_configured_git_directory() {
        let repo = fixture_repo(&[(".git/internal.md", "# internal")]);

        let catalog = discover_documents(repo.path(), &[".git".into()]).unwrap();

        assert!(catalog.documents.is_empty());
        assert!(catalog.roots.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn nested_symlink_root_retains_documents_outside_its_lexical_parent() {
        let repo = fixture_repo(&[("docs/a.md", "# A"), ("other/b.md", "# B")]);
        std::os::unix::fs::symlink("../other", repo.path().join("docs/alias")).unwrap();
        let catalog =
            discover_documents(repo.path(), &["docs".into(), "docs/alias".into()]).unwrap();
        assert_eq!(
            catalog
                .documents
                .iter()
                .map(|doc| doc.path.as_str())
                .collect::<Vec<_>>(),
            ["docs/a.md", "other/b.md"]
        );
        assert_eq!(
            catalog
                .roots
                .iter()
                .map(|root| match root {
                    DocumentTreeEntry::Folder { path, .. } => path.as_str(),
                    _ => panic!("expected folder root"),
                })
                .collect::<Vec<_>>(),
            ["docs", "other"]
        );
    }

    #[cfg(unix)]
    #[test]
    fn discovery_skips_symlinked_targets_outside_the_root_and_git_aliases() {
        use std::os::unix::fs::symlink;

        let repo = fixture_repo(&[
            ("docs/kept.md", "# kept"),
            ("outside/leaked.md", "# leaked"),
            (".git/internal.md", "# internal"),
        ]);
        symlink(
            repo.path().join("outside"),
            repo.path().join("docs/outside-link"),
        )
        .unwrap();
        symlink(repo.path().join(".git"), repo.path().join("docs/git-alias")).unwrap();

        let catalog = discover_documents(repo.path(), &["docs".into()]).unwrap();

        assert_eq!(
            catalog
                .documents
                .iter()
                .map(|document| document.path.as_str())
                .collect::<Vec<_>>(),
            ["docs/kept.md"]
        );
    }

    #[cfg(unix)]
    #[test]
    fn discovery_skips_a_git_alias_even_when_the_repository_is_the_root() {
        use std::os::unix::fs::symlink;

        let repo = fixture_repo(&[
            ("docs/kept.md", "# kept"),
            (".git/internal.md", "# internal"),
        ]);
        symlink(repo.path().join(".git"), repo.path().join("git-alias")).unwrap();

        let catalog = discover_documents(repo.path(), &[".".into()]).unwrap();

        assert_eq!(
            catalog
                .documents
                .iter()
                .map(|document| document.path.as_str())
                .collect::<Vec<_>>(),
            ["docs/kept.md"]
        );
    }

    #[cfg(unix)]
    #[test]
    fn discovery_does_not_recurse_through_a_directory_symlink_cycle() {
        use std::os::unix::fs::symlink;

        let repo = fixture_repo(&[("docs/kept.md", "# kept")]);
        symlink(repo.path().join("docs"), repo.path().join("docs/loop")).unwrap();

        let catalog = discover_documents(repo.path(), &["docs".into()]).unwrap();

        assert_eq!(
            catalog
                .documents
                .iter()
                .map(|document| document.path.as_str())
                .collect::<Vec<_>>(),
            ["docs/kept.md"]
        );
    }

    #[test]
    fn tree_documents_sort_by_display_title_instead_of_file_name() {
        let repo = fixture_repo(&[
            ("docs/a-file.md", "---\ntitle: Zebra\n---\n"),
            ("docs/z-file.md", "---\ntitle: Alpha\n---\n"),
        ]);

        let catalog = discover_documents(repo.path(), &["docs".into()]).unwrap();
        let DocumentTreeEntry::Folder { children, .. } = &catalog.roots[0] else {
            panic!();
        };

        assert!(
            matches!(children[0], DocumentTreeEntry::Document { ref summary } if summary.title == "Alpha")
        );
        assert!(
            matches!(children[1], DocumentTreeEntry::Document { ref summary } if summary.title == "Zebra")
        );
    }

    #[test]
    fn frontmatter_reader_stops_after_the_closing_delimiter() {
        let mut source = b"---\ntitle: Small header\n---\n".to_vec();
        source.extend(std::iter::repeat_n(b'x', 10 * 1024 * 1024));
        let header_bytes = source.len() - 10 * 1024 * 1024;
        let mut reader = SpyReader::new(source);

        let metadata = parse_document_reader(&mut reader, "large.md");

        assert_eq!(metadata.title, "Small header");
        assert_eq!(metadata.frontmatter_status, FrontmatterStatus::Valid);
        assert_eq!(reader.bytes_consumed, header_bytes);
    }

    #[test]
    fn discovery_detects_companion_html_including_in_repo_symlinks_and_rejects_escaped_or_git_targets(
    ) {
        let outside = tempfile::tempdir().unwrap();
        let escaped_html = outside.path().join("escaped.html");
        fs::write(&escaped_html, "<html>escaped</html>").unwrap();

        let repo = fixture_repo(&[
            ("docs/regular.md", "# regular"),
            ("docs/regular.html", "<html>regular</html>"),
            ("docs/SPEC.MD", "# spec"),
            ("docs/SPEC.HTML", "<html>SPEC</html>"),
            ("docs/Mixed.md", "# mixed"),
            ("docs/Mixed.Html", "<html>Mixed</html>"),
            ("docs/lower-stem.md", "# lower"),
            ("docs/LOWER-STEM.HTML", "<html>UPPER STEM</html>"),
            ("docs/index.md", "# index"),
            ("docs/index.html", "<html>index</html>"),
            ("docs/linked.md", "# linked"),
            ("shared/linked.html", "<html>linked</html>"),
            ("docs/escaped.md", "# escaped"),
            ("docs/git-linked.md", "# git-linked"),
            (".git/internal.html", "<html>git</html>"),
        ]);

        let symlinks_supported = try_create_file_symlink(
            &repo.path().join("shared/linked.html"),
            &repo.path().join("docs/linked.html"),
        );
        if symlinks_supported {
            assert!(try_create_file_symlink(
                &escaped_html,
                &repo.path().join("docs/escaped.html"),
            ));
            assert!(try_create_file_symlink(
                &repo.path().join(".git/internal.html"),
                &repo.path().join("docs/git-linked.html"),
            ));
        }

        let catalog = discover_documents(repo.path(), &["docs".into()]).unwrap();
        let has_html = |doc_path: &str| {
            catalog
                .documents
                .iter()
                .find(|doc| doc.path == doc_path)
                .unwrap()
                .has_companion_html
        };

        assert!(has_html("docs/regular.md"));
        assert!(has_html("docs/SPEC.MD"));
        assert!(has_html("docs/Mixed.md"));
        assert!(has_html("docs/lower-stem.md"));
        assert!(super::has_valid_companion_html(
            repo.path(),
            &repo.path().join("docs/SPEC.MD"),
        ));
        assert!(super::has_valid_companion_html(
            repo.path(),
            &repo.path().join("docs/Mixed.md"),
        ));
        assert!(super::has_valid_companion_html(
            repo.path(),
            &repo.path().join("docs/lower-stem.md"),
        ));
        assert!(!has_html("docs/index.md"));
        assert!(!has_html("docs/escaped.md"));
        assert!(!has_html("docs/git-linked.md"));
        assert_eq!(has_html("docs/linked.md"), symlinks_supported);
    }

    #[test]
    fn has_valid_companion_html_canonicalizes_symlinked_repository_root() {
        let parent = tempfile::tempdir().unwrap();
        let repo_real = parent.path().join("real-repo");
        fs::create_dir_all(repo_real.join("docs")).unwrap();
        fs::create_dir_all(repo_real.join(".git")).unwrap();
        fs::write(repo_real.join("docs/regular.md"), "# regular").unwrap();
        fs::write(repo_real.join("docs/regular.html"), "<html>regular</html>").unwrap();
        fs::write(repo_real.join("docs/git-linked.md"), "# git-linked").unwrap();
        fs::write(repo_real.join(".git/internal.html"), "<html>git</html>").unwrap();

        let outside = tempfile::tempdir().unwrap();
        let escaped_html = outside.path().join("escaped.html");
        fs::write(&escaped_html, "<html>escaped</html>").unwrap();
        fs::write(repo_real.join("docs/escaped.md"), "# escaped").unwrap();

        let repo_alias = parent.path().join("alias-repo");
        let symlinks_supported = try_create_dir_symlink(&repo_real, &repo_alias);
        if !symlinks_supported {
            return;
        }
        assert!(try_create_file_symlink(
            &escaped_html,
            &repo_real.join("docs/escaped.html"),
        ));
        assert!(try_create_file_symlink(
            &repo_real.join(".git/internal.html"),
            &repo_real.join("docs/git-linked.html"),
        ));

        assert!(super::has_valid_companion_html(
            &repo_alias,
            &repo_alias.join("docs/regular.md"),
        ));
        assert!(!super::has_valid_companion_html(
            &repo_alias,
            &repo_alias.join("docs/escaped.md"),
        ));
        assert!(!super::has_valid_companion_html(
            &repo_alias,
            &repo_alias.join("docs/git-linked.md"),
        ));
    }

    #[test]
    fn discovery_extracts_preview_headings_links_and_designs_without_breaking_frontmatter_bounds() {
        let repo = fixture_repo(&[
            (
                "docs/domains/dashboard/prd.md",
                "---\ntitle: 대시보드 PRD\ntype: Product Spec\ndomain: dashboard\nrelated_docs:\n  - ./screen-spec.html\n  - ../../architecture/adr-001.md\n  - ../../index.md\n  - ../../../../outside.md\n---\n\n대시보드 핵심 요구사항 요약 문장입니다.\n\n## [NEW] 1. 배경 및 목표\n\n### 2. 상세 규칙\n\n함께 보는 [화면명세](./screen-spec.md) 및 [외부](https://example.com) 링크.\n",
            ),
            (
                "docs/domains/dashboard/screen-spec.md",
                "---\ntitle: 대시보드 화면명세\ntype: Screen Spec\ndomain: dashboard\nwireframes:\n  - title: 대시보드 기본\n    image: assets/dashboard-wireframe.svg\ndesigns:\n  - title: 대시보드 목업\n    image: assets/dashboard-mock.svg\n    status: approved\n    wireframe: 대시보드 기본\n---\n\n## 1. 화면 구성\n",
            ),
            (
                "docs/architecture/adr-001.md",
                "---\ntitle: 문서 구조 ADR\ntype: ADR\n---\n\n## 결정\n",
            ),
        ]);

        let catalog = discover_documents(repo.path(), &["docs".into()]).unwrap();
        let prd = catalog
            .documents
            .iter()
            .find(|doc| doc.path == "docs/domains/dashboard/prd.md")
            .unwrap();
        assert_eq!(
            prd.description.as_deref(),
            Some("대시보드 핵심 요구사항 요약 문장입니다.")
        );
        assert_eq!(prd.preview_headings, ["1. 배경 및 목표", "2. 상세 규칙"]);
        assert_eq!(
            prd.linked_paths,
            [
                "docs/domains/dashboard/screen-spec.md",
                "docs/architecture/adr-001.md"
            ]
        );

        let spec = catalog
            .documents
            .iter()
            .find(|doc| doc.path == "docs/domains/dashboard/screen-spec.md")
            .unwrap();
        assert_eq!(spec.designs.len(), 1);
        assert_eq!(spec.designs[0].title, "대시보드 목업");
        assert_eq!(
            spec.designs[0].image.as_deref(),
            Some("assets/dashboard-mock.svg")
        );
        assert_eq!(spec.designs[0].status.as_deref(), Some("approved"));
        assert_eq!(spec.designs[0].wireframe.as_deref(), Some("대시보드 기본"));
        assert_eq!(spec.wireframes.len(), 1);
        assert_eq!(spec.wireframes[0].title, "대시보드 기본");
        assert_eq!(spec.wireframes[0].image, "assets/dashboard-wireframe.svg");
    }

    #[cfg(unix)]
    fn try_create_file_symlink(original: &std::path::Path, link: &std::path::Path) -> bool {
        std::os::unix::fs::symlink(original, link).unwrap();
        true
    }

    #[cfg(windows)]
    fn try_create_file_symlink(original: &std::path::Path, link: &std::path::Path) -> bool {
        match std::os::windows::fs::symlink_file(original, link) {
            Ok(()) => true,
            Err(error) if error.raw_os_error() == Some(1314) => false,
            Err(error) => panic!("unexpected windows symlink failure: {error}"),
        }
    }

    #[cfg(unix)]
    fn try_create_dir_symlink(original: &std::path::Path, link: &std::path::Path) -> bool {
        std::os::unix::fs::symlink(original, link).unwrap();
        true
    }

    #[cfg(windows)]
    fn try_create_dir_symlink(original: &std::path::Path, link: &std::path::Path) -> bool {
        match std::os::windows::fs::symlink_dir(original, link) {
            Ok(()) => true,
            Err(error) if error.raw_os_error() == Some(1314) => false,
            Err(error) => panic!("unexpected windows dir symlink failure: {error}"),
        }
    }

    fn fixture_repo(files: &[(&str, &str)]) -> TempDir {
        let repo = tempfile::tempdir().unwrap();
        for (path, content) in files {
            let path = repo.path().join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content).unwrap();
        }
        repo
    }

    struct SpyReader {
        inner: std::io::Cursor<Vec<u8>>,
        bytes_consumed: usize,
    }

    impl SpyReader {
        fn new(source: Vec<u8>) -> Self {
            Self {
                inner: std::io::Cursor::new(source),
                bytes_consumed: 0,
            }
        }
    }

    impl Read for SpyReader {
        fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
            self.inner.read(buffer)
        }
    }

    impl BufRead for SpyReader {
        fn fill_buf(&mut self) -> std::io::Result<&[u8]> {
            self.inner.fill_buf()
        }

        fn consume(&mut self, amount: usize) {
            self.bytes_consumed += amount;
            self.inner.consume(amount);
        }
    }

    #[test]
    fn discovery_rewinds_and_extracts_preview_when_frontmatter_is_invalid() {
        let repo = fixture_repo(&[(
            "docs/invalid.md",
            "---\ntitle: [broken\n---\n# 실제 제목\n\n## 핵심 흐름\n\n본문과 [연결 문서](other.md) 설명\n",
        )]);
        let catalog = discover_documents(repo.path(), &["docs".to_owned()]).unwrap();
        let item = catalog
            .documents
            .iter()
            .find(|doc| doc.path == "docs/invalid.md")
            .unwrap();

        assert!(matches!(
            item.frontmatter_status,
            FrontmatterStatus::Invalid { .. }
        ));
        assert!(item
            .preview_headings
            .iter()
            .any(|heading| heading == "핵심 흐름"));
        assert!(item.linked_paths.iter().any(|link| link == "docs/other.md"));
        let description = item.description.as_deref().unwrap_or_default();
        assert!(
            description.starts_with("본문과"),
            "invalid frontmatter must not leak into description: {description:?}"
        );
    }

    #[test]
    fn discovery_skips_large_invalid_frontmatter_and_drops_description_when_unterminated() {
        // ~120 KiB broken block (still under the 256 KiB unterminated limit) followed by a body.
        let mut large = String::from("---\ntitle: [broken\n");
        while large.len() < 120 * 1024 {
            large.push_str("note: filler value that keeps the yaml block large\n");
        }
        large.push_str("---\n# 제목\n\n큰 블록 뒤의 실제 본문 설명입니다\n");
        let repo = fixture_repo(&[
            ("docs/large.md", large.as_str()),
            (
                "docs/unterminated.md",
                "---\ntitle: [broken frontmatter value\n## 남은 제목\n",
            ),
        ]);
        let catalog = discover_documents(repo.path(), &["docs".to_owned()]).unwrap();
        let find = |path: &str| {
            catalog
                .documents
                .iter()
                .find(|doc| doc.path == path)
                .unwrap()
                .clone()
        };

        let large = find("docs/large.md");
        assert!(matches!(
            large.frontmatter_status,
            FrontmatterStatus::Invalid { .. }
        ));
        assert_eq!(
            large.description.as_deref(),
            Some("큰 블록 뒤의 실제 본문 설명입니다")
        );

        let unterminated = find("docs/unterminated.md");
        assert!(matches!(
            unterminated.frontmatter_status,
            FrontmatterStatus::Invalid { .. }
        ));
        assert_eq!(unterminated.description, None);
        assert!(unterminated
            .preview_headings
            .iter()
            .any(|heading| heading == "남은 제목"));
    }

    #[test]
    fn skip_leading_frontmatter_block_streams_to_the_closing_delimiter() {
        use std::io::{Cursor, Read};

        let mut crlf = Cursor::new(b"---\r\ntitle: [x\r\n...\r\nbody\r\n".to_vec());
        assert!(super::skip_leading_frontmatter_block(&mut crlf));
        let mut rest = String::new();
        crlf.read_to_string(&mut rest).unwrap();
        assert_eq!(rest, "body\r\n");

        let mut unterminated = Cursor::new(b"---\ntitle: [x\n# heading\n".to_vec());
        assert!(!super::skip_leading_frontmatter_block(&mut unterminated));

        let mut no_frontmatter = Cursor::new(b"# heading\n---\n".to_vec());
        assert!(!super::skip_leading_frontmatter_block(&mut no_frontmatter));
    }
}
