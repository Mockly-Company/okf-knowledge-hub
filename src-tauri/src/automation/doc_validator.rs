use std::fs;
use std::path::Path;
use std::time::Duration;

use serde::Serialize;

use crate::documents::frontmatter::{normalize_impl_status, parse_document};
use crate::documents::reader::{extract_local_stylesheet_hrefs, is_reserved_markdown_path};
use crate::error::{AppError, ErrorCode, RecoveryAction};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationDocEntry {
    pub path: String,
    pub title: String,
    pub html_companion_path: String,
    pub html_sync_status: String,
    pub has_change_markers: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationDocDetail {
    pub path: String,
    pub title: String,
    pub markdown: String,
    pub html_companion_path: String,
    pub html_sync_status: String,
    pub md_markers: Vec<String>,
    pub html_markers: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocValidationIssue {
    pub severity: String,
    pub path: String,
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocValidationReport {
    pub valid: bool,
    pub checked_documents: usize,
    pub highlighted_markdown_files: Vec<String>,
    pub highlighted_html_files: Vec<String>,
    pub issues: Vec<DocValidationIssue>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocImplStatusUpdateResult {
    pub path: String,
    pub impl_status: Option<String>,
    pub impl_note: Option<String>,
    pub checked_at: Option<String>,
}

pub fn list_workspace_docs(
    workspace_root: &Path,
    docs_root_rel: &str,
) -> Result<Vec<AutomationDocEntry>, AppError> {
    let md_files = collect_markdown_files(workspace_root, docs_root_rel)?;
    let mut entries = Vec::with_capacity(md_files.len());
    for rel_path in md_files {
        let full_md = workspace_root.join(&rel_path);
        let markdown = fs::read_to_string(&full_md).map_err(|err| {
            AppError::new(
                ErrorCode::DocumentPathInvalid,
                format!("문서를 읽지 못했습니다: {rel_path}"),
            )
            .with_detail("reason", err.to_string())
        })?;
        let title = extract_doc_title(&markdown, &rel_path);
        let html_rel = companion_html_rel_path(&rel_path);
        let full_html = workspace_root.join(&html_rel);
        let html_sync_status = compute_html_sync_status(&full_md, &full_html);
        let md_markers = detect_markdown_change_markers(&markdown);
        let html_markers = fs::read_to_string(&full_html)
            .ok()
            .map(|html| detect_html_change_markers(&html))
            .unwrap_or_default();
        entries.push(AutomationDocEntry {
            path: rel_path,
            title,
            html_companion_path: html_rel,
            html_sync_status,
            has_change_markers: !md_markers.is_empty() || !html_markers.is_empty(),
        });
    }
    Ok(entries)
}

pub fn read_workspace_doc(
    workspace_root: &Path,
    doc_path: &str,
) -> Result<AutomationDocDetail, AppError> {
    read_workspace_doc_inner(workspace_root, doc_path, None)
}

pub(super) fn list_scoped_workspace_docs(
    workspace_root: &Path,
    scope: &crate::workspace::model::DocumentRepository,
) -> Result<Vec<AutomationDocEntry>, AppError> {
    let policy = scope.scope_policy();
    let roots = policy.discovery_roots();
    let excluded = policy.legacy_exclusions();
    let catalog = crate::documents::discovery::discover_documents_with_policy(
        workspace_root,
        &roots,
        &excluded,
        Some(policy),
    )?;
    catalog
        .documents
        .into_iter()
        .map(|entry| {
            let detail = read_scoped_workspace_doc(workspace_root, &entry.path, scope)?;
            Ok(AutomationDocEntry {
                path: detail.path,
                title: detail.title,
                html_companion_path: detail.html_companion_path,
                html_sync_status: detail.html_sync_status,
                has_change_markers: !detail.md_markers.is_empty()
                    || !detail.html_markers.is_empty(),
            })
        })
        .collect()
}

pub(super) fn read_scoped_workspace_doc(
    workspace_root: &Path,
    doc_path: &str,
    scope: &crate::workspace::model::DocumentRepository,
) -> Result<AutomationDocDetail, AppError> {
    super::mcp_documents::local_relative(scope, workspace_root, doc_path)?;
    read_workspace_doc_inner(workspace_root, doc_path, Some(scope))
}

fn read_workspace_doc_inner(
    workspace_root: &Path,
    doc_path: &str,
    scope: Option<&crate::workspace::model::DocumentRepository>,
) -> Result<AutomationDocDetail, AppError> {
    let normalized = normalize_workspace_rel_path(doc_path)?;
    let canonical_root = workspace_root.canonicalize().map_err(|_| {
        AppError::new(
            ErrorCode::WorkspaceInvalid,
            "워크스페이스 폴더를 찾을 수 없습니다.",
        )
    })?;
    let full_md = workspace_root.join(&normalized);
    let canonical_md = full_md.canonicalize().map_err(|_| {
        AppError::new(
            ErrorCode::DocumentPathInvalid,
            format!("문서 파일을 찾을 수 없습니다: {normalized}"),
        )
    })?;
    if !canonical_md.starts_with(&canonical_root) {
        return Err(AppError::new(
            ErrorCode::WorkspaceInvalid,
            "워크스페이스 바깥 경로는 읽을 수 없습니다.",
        ));
    }
    if let Some(scope) = scope {
        let relative = super::mcp_sources::relative_git_path(
            canonical_md.strip_prefix(&canonical_root).map_err(|_| {
                AppError::new(ErrorCode::DocumentPathInvalid, "문서 저장소 밖 경로입니다.")
            })?,
        )?;
        super::mcp_sources::safe_path(&relative)?;
        if !scope.includes_path(&normalized) || !scope.includes_path(&relative) {
            return Err(AppError::new(
                ErrorCode::DocumentPathInvalid,
                "제외된 문서는 읽을 수 없습니다.",
            ));
        }
    }
    let markdown = fs::read_to_string(&canonical_md).map_err(|err| {
        AppError::new(
            ErrorCode::DocumentPathInvalid,
            format!("문서를 읽지 못했습니다: {normalized}"),
        )
        .with_detail("reason", err.to_string())
    })?;
    let title = extract_doc_title(&markdown, &normalized);
    let html_rel = companion_html_rel_path(&normalized);
    let full_html = workspace_root.join(&html_rel);
    let html_allowed = scope.is_none_or(|scope| {
        full_html
            .canonicalize()
            .ok()
            .and_then(|path| {
                path.strip_prefix(&canonical_root)
                    .ok()
                    .map(|p| p.to_path_buf())
            })
            .and_then(|path| super::mcp_sources::relative_git_path(&path).ok())
            .is_some_and(|path| {
                scope.includes_path(&path) && super::mcp_sources::safe_path(&path).is_ok()
            })
    });
    let html_sync_status = if html_allowed {
        compute_html_sync_status(&canonical_md, &full_html)
    } else {
        "missing".into()
    };
    let md_markers = detect_markdown_change_markers(&markdown);
    let html_markers = html_allowed
        .then(|| fs::read_to_string(&full_html))
        .transpose()
        .ok()
        .flatten()
        .map(|html| detect_html_change_markers(&html))
        .unwrap_or_default();

    Ok(AutomationDocDetail {
        path: normalized,
        title,
        markdown,
        html_companion_path: html_rel,
        html_sync_status,
        md_markers,
        html_markers,
    })
}

fn split_leading_frontmatter(source: &str) -> Result<(&str, Option<&str>, &str), String> {
    let (bom, rest) = if let Some(stripped) = source.strip_prefix('\u{feff}') {
        ("\u{feff}", stripped)
    } else {
        ("", source)
    };
    let after_open = if let Some(s) = rest.strip_prefix("---\r\n") {
        s
    } else if let Some(s) = rest.strip_prefix("---\n") {
        s
    } else if rest == "---" || rest == "---\r" {
        return Err("YAML frontmatter 닫힘 구분선(`---`)이 누락되었습니다.".to_owned());
    } else {
        return Ok((bom, None, rest));
    };

    if let Some(after_empty) = after_open
        .strip_prefix("---\r\n")
        .or_else(|| after_open.strip_prefix("---\n"))
    {
        return Ok((bom, Some(""), after_empty));
    }
    if after_open == "---" || after_open == "---\r" {
        return Ok((bom, Some(""), ""));
    }

    if let Some(idx) = after_open.find("\r\n---\r\n") {
        return Ok((bom, Some(&after_open[..idx]), &after_open[idx + 7..]));
    }
    if let Some(idx) = after_open.find("\n---\n") {
        return Ok((bom, Some(&after_open[..idx]), &after_open[idx + 5..]));
    }
    if let Some(idx) = after_open.find("\n---\r\n") {
        return Ok((bom, Some(&after_open[..idx]), &after_open[idx + 6..]));
    }
    if let Some(yaml) = after_open.strip_suffix("\r\n---") {
        return Ok((bom, Some(yaml), ""));
    }
    if let Some(yaml) = after_open.strip_suffix("\n---") {
        return Ok((bom, Some(yaml), ""));
    }

    Err("YAML frontmatter 닫힘 구분선(`---`)이 누락되었습니다.".to_owned())
}

fn set_yaml_string(map: &mut serde_yaml_ng::Mapping, key: &str, value: Option<String>) {
    let yaml_key = serde_yaml_ng::Value::String(key.to_owned());
    match value {
        Some(v) => {
            map.insert(yaml_key, serde_yaml_ng::Value::String(v));
        }
        None => {
            map.remove(yaml_key);
        }
    }
}

const MAX_IMPL_NOTE_CHARS: usize = 300;
const MAX_CHECKED_AT_LEN: usize = 64;

fn sanitize_impl_note(raw: &str) -> Option<String> {
    let cleaned = raw
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let truncated: String = cleaned.chars().take(MAX_IMPL_NOTE_CHARS).collect();
    if truncated.is_empty() {
        None
    } else {
        Some(truncated)
    }
}

fn validate_checked_at(raw: &str) -> Result<Option<String>, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() <= MAX_CHECKED_AT_LEN {
        if trimmed.len() == 10
            && trimmed.as_bytes()[4] == b'-'
            && trimmed.as_bytes()[7] == b'-'
            && trimmed
                .bytes()
                .enumerate()
                .all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit())
        {
            if let (Ok(year), Ok(month), Ok(day)) = (
                trimmed[0..4].parse::<i32>(),
                trimmed[5..7].parse::<u8>(),
                trimmed[8..10].parse::<u8>(),
            ) {
                if let Ok(m) = time::Month::try_from(month) {
                    if time::Date::from_calendar_date(year, m, day).is_ok() {
                        return Ok(Some(trimmed.to_owned()));
                    }
                }
            }
        } else if time::OffsetDateTime::parse(
            trimmed,
            &time::format_description::well_known::Rfc3339,
        )
        .is_ok()
        {
            return Ok(Some(trimmed.to_owned()));
        }
    }
    Err(AppError::new(
        ErrorCode::WorkspaceInvalid,
        "checkedAt은 YYYY-MM-DD 또는 RFC 3339 형식이어야 합니다.",
    ))
}

pub fn update_doc_impl_status(
    workspace_root: &Path,
    doc_path: &str,
    status_input: &str,
    note: Option<&str>,
    checked_at: Option<&str>,
) -> Result<DocImplStatusUpdateResult, AppError> {
    let normalized = normalize_workspace_rel_path(doc_path).map_err(|_| {
        AppError::new(
            ErrorCode::DocumentPathInvalid,
            "유효한 워크스페이스 상대 문서 경로를 입력해 주세요.",
        )
        .with_recovery(RecoveryAction::Retry)
    })?;
    if !normalized.to_ascii_lowercase().ends_with(".md") {
        return Err(AppError::new(
            ErrorCode::DocumentPathInvalid,
            format!("Markdown(.md) 문서만 코드 반영 상태를 갱신할 수 있습니다: {normalized}"),
        ));
    }
    let trimmed_status = status_input.trim();
    let is_clear = matches!(
        trimmed_status.to_ascii_lowercase().as_str(),
        "clear" | "reset" | "unset"
    ) || matches!(trimmed_status, "초기화" | "해제");

    let target_status = if is_clear {
        None
    } else {
        let Some(norm) = normalize_impl_status(trimmed_status) else {
            return Err(AppError::new(
                ErrorCode::WorkspaceInvalid,
                format!(
                    "지원하지 않는 implStatus 값입니다(synced|partial|unimplemented|clear): {status_input}"
                ),
            ));
        };
        Some(norm)
    };

    let canonical_root = workspace_root.canonicalize().map_err(|_| {
        AppError::new(
            ErrorCode::WorkspaceInvalid,
            "워크스페이스 폴더를 찾을 수 없습니다.",
        )
    })?;
    let full_md = workspace_root.join(&normalized);
    let canonical_md = full_md.canonicalize().map_err(|_| {
        AppError::new(
            ErrorCode::DocumentPathInvalid,
            format!("문서 파일을 찾을 수 없습니다: {normalized}"),
        )
    })?;
    if !canonical_md.starts_with(&canonical_root) || !canonical_md.is_file() {
        return Err(AppError::new(
            ErrorCode::DocumentPathInvalid,
            "워크스페이스 바깥 경로는 수정할 수 없습니다.",
        ));
    }

    let original = fs::read_to_string(&canonical_md).map_err(|err| {
        AppError::new(
            ErrorCode::DocumentPathInvalid,
            format!("문서를 읽지 못했습니다: {normalized}"),
        )
        .with_detail("reason", err.to_string())
    })?;
    let line_ending = if original.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };

    let (bom, existing_yaml, body) = split_leading_frontmatter(&original).map_err(|reason| {
        AppError::new(
            ErrorCode::DocumentPathInvalid,
            format!("{normalized}: {reason}"),
        )
    })?;

    let mut map = match existing_yaml {
        Some(yaml_str) if !yaml_str.trim().is_empty() => {
            let parsed: serde_yaml_ng::Value =
                serde_yaml_ng::from_str(yaml_str).map_err(|err| {
                    AppError::new(
                        ErrorCode::DocumentPathInvalid,
                        format!("{normalized}: YAML frontmatter 문법 오류: {err}"),
                    )
                })?;
            match parsed {
                serde_yaml_ng::Value::Mapping(m) => m,
                serde_yaml_ng::Value::Null => serde_yaml_ng::Mapping::new(),
                _ => {
                    return Err(AppError::new(
                        ErrorCode::DocumentPathInvalid,
                        format!("{normalized}: YAML frontmatter 최상위 값은 매핑(key-value)이어야 합니다."),
                    ));
                }
            }
        }
        _ => serde_yaml_ng::Mapping::new(),
    };

    // 기존 별칭 키 정리 후 정본 키(impl_status/impl_note/impl_checked_at)만 기록한다.
    for alias in [
        "implementation_status",
        "code_sync",
        "implementation_note",
        "code_sync_note",
    ] {
        map.remove(serde_yaml_ng::Value::String(alias.to_owned()));
    }

    let final_note = if is_clear {
        None
    } else {
        note.and_then(sanitize_impl_note)
    };
    let final_checked_at = if is_clear {
        None
    } else {
        match checked_at {
            Some(raw) => validate_checked_at(raw)?,
            None => None,
        }
    };

    set_yaml_string(&mut map, "impl_status", target_status.clone());
    if is_clear {
        set_yaml_string(&mut map, "impl_note", None);
        set_yaml_string(&mut map, "impl_checked_at", None);
    } else {
        if note.is_some() {
            set_yaml_string(&mut map, "impl_note", final_note.clone());
        }
        if checked_at.is_some() {
            set_yaml_string(&mut map, "impl_checked_at", final_checked_at.clone());
        }
    }

    let updated = if map.is_empty() {
        format!("{bom}{body}")
    } else {
        let serialized = serde_yaml_ng::to_string(&serde_yaml_ng::Value::Mapping(map.clone()))
            .map_err(|err| {
                AppError::new(
                    ErrorCode::DocumentPathInvalid,
                    format!("frontmatter 직렬화 실패: {err}"),
                )
            })?;
        let trimmed_yaml = serialized
            .trim_start_matches("---\r\n")
            .trim_start_matches("---\n")
            .trim_end_matches('\n')
            .trim_end_matches('\r');
        let yaml_block = if line_ending == "\r\n" {
            trimmed_yaml.replace('\n', "\r\n")
        } else {
            trimmed_yaml.to_owned()
        };
        if body.is_empty() {
            format!("{bom}---{line_ending}{yaml_block}{line_ending}---{line_ending}")
        } else {
            format!("{bom}---{line_ending}{yaml_block}{line_ending}---{line_ending}{body}")
        }
    };

    validate_frontmatter_if_present(&updated).map_err(|reason| {
        AppError::new(
            ErrorCode::DocumentPathInvalid,
            format!("갱신된 frontmatter 검증 실패: {reason}"),
        )
    })?;

    fs::write(&canonical_md, updated.as_bytes()).map_err(|err| {
        AppError::new(
            ErrorCode::DocumentPathInvalid,
            format!("문서 저장 실패: {normalized}"),
        )
        .with_detail("reason", err.to_string())
    })?;

    let read_back_note = map
        .get(serde_yaml_ng::Value::String("impl_note".to_owned()))
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let read_back_checked = map
        .get(serde_yaml_ng::Value::String("impl_checked_at".to_owned()))
        .and_then(|v| v.as_str())
        .map(str::to_owned);

    Ok(DocImplStatusUpdateResult {
        path: normalized,
        impl_status: target_status,
        impl_note: read_back_note,
        checked_at: read_back_checked,
    })
}

pub fn validate_workspace_docs(
    workspace_root: &Path,
    docs_root_rel: &str,
) -> Result<DocValidationReport, AppError> {
    validate_workspace_docs_inner(workspace_root, docs_root_rel, None)
}

pub(super) fn validate_scoped_workspace_docs(
    workspace_root: &Path,
    scope: &crate::workspace::model::DocumentRepository,
) -> Result<DocValidationReport, AppError> {
    validate_workspace_docs_inner(workspace_root, ".", Some(scope))
}

fn validate_workspace_docs_inner(
    workspace_root: &Path,
    docs_root_rel: &str,
    scope: Option<&crate::workspace::model::DocumentRepository>,
) -> Result<DocValidationReport, AppError> {
    let canonical_root = workspace_root.canonicalize().map_err(|err| {
        AppError::new(
            ErrorCode::WorkspaceInvalid,
            format!(
                "문서 워크스페이스 루트 경로를 확인할 수 없습니다: {}",
                workspace_root.display()
            ),
        )
        .with_detail("reason", err.to_string())
    })?;
    let md_files = if let Some(scope) = scope {
        list_scoped_workspace_docs(workspace_root, scope)?
            .into_iter()
            .map(|entry| entry.path)
            .collect()
    } else {
        collect_markdown_files(workspace_root, docs_root_rel)?
    };
    let mut issues = Vec::new();
    let mut highlighted_markdown_files = Vec::new();
    let mut highlighted_html_files = Vec::new();

    for rel_path in &md_files {
        let full_md = workspace_root.join(rel_path);
        let markdown = match fs::read_to_string(&full_md) {
            Ok(text) => text,
            Err(err) => {
                issues.push(DocValidationIssue {
                    severity: "error".to_owned(),
                    path: rel_path.clone(),
                    code: "markdown_unreadable".to_owned(),
                    message: format!("Markdown 문서를 읽지 못했습니다 ({err})."),
                });
                continue;
            }
        };

        if let Err(reason) = validate_frontmatter_if_present(&markdown) {
            issues.push(DocValidationIssue {
                severity: "error".to_owned(),
                path: rel_path.clone(),
                code: "invalid_frontmatter".to_owned(),
                message: reason,
            });
        }

        let md_markers = detect_markdown_change_markers(&markdown);
        if !md_markers.is_empty() {
            highlighted_markdown_files.push(rel_path.clone());
        }

        let file_name = Path::new(rel_path)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(rel_path);
        let is_reserved = is_reserved_markdown_path(rel_path, file_name);

        let parsed_doc = parse_document(&markdown, file_name);
        if is_screen_spec_document(rel_path, file_name, parsed_doc.doc_type.as_deref())
            && parsed_doc.wireframes.is_empty()
        {
            issues.push(DocValidationIssue {
                severity: "error".to_owned(),
                path: rel_path.clone(),
                code: "screen_spec_wireframe_missing".to_owned(),
                message: format!(
                    "화면명세서 `{rel_path}`에 `wireframes` frontmatter(화면별 SVG 와이어프레임)가 없습니다."
                ),
            });
        }

        let doc_parent = full_md.parent().unwrap_or(workspace_root);
        for wf in &parsed_doc.wireframes {
            if !local_asset_exists(&canonical_root, doc_parent, &wf.image) {
                issues.push(DocValidationIssue {
                    severity: "error".to_owned(),
                    path: rel_path.clone(),
                    code: "asset_file_missing".to_owned(),
                    message: format!(
                        "`{rel_path}`의 와이어프레임 에셋 `{}` 파일을 찾을 수 없습니다.",
                        wf.image
                    ),
                });
            }
        }
        for design in &parsed_doc.designs {
            if let Some(image) = design.image.as_deref() {
                if !local_asset_exists(&canonical_root, doc_parent, image) {
                    issues.push(DocValidationIssue {
                        severity: "error".to_owned(),
                        path: rel_path.clone(),
                        code: "asset_file_missing".to_owned(),
                        message: format!(
                            "`{rel_path}`의 디자인 시안 에셋 `{image}` 파일을 찾을 수 없습니다."
                        ),
                    });
                }
            }
            if let Some(ref_wf) = design.wireframe.as_deref() {
                let target = ref_wf.trim();
                if !target.is_empty()
                    && !parsed_doc
                        .wireframes
                        .iter()
                        .any(|w| w.title.trim().eq_ignore_ascii_case(target))
                {
                    issues.push(DocValidationIssue {
                        severity: "warning".to_owned(),
                        path: rel_path.clone(),
                        code: "design_wireframe_unknown".to_owned(),
                        message: format!(
                            "`{rel_path}`의 디자인 시안 `{}`이(가) 참조하는 와이어프레임 `{target}`을 `wireframes`에서 찾을 수 없습니다.",
                            design.title
                        ),
                    });
                }
            }
        }

        let html_rel = companion_html_rel_path(rel_path);
        let full_html = workspace_root.join(&html_rel);
        let html_allowed = scope.is_none_or(|scope| {
            super::mcp_documents::local_relative(scope, workspace_root, &html_rel).is_ok()
        });
        let sync_status = if html_allowed {
            compute_html_sync_status(&full_md, &full_html)
        } else {
            "missing".to_owned()
        };
        match sync_status.as_str() {
            "missing" if !is_reserved => {
                issues.push(DocValidationIssue {
                    severity: "warning".to_owned(),
                    path: html_rel.clone(),
                    code: "companion_html_missing".to_owned(),
                    message: format!(
                        "`{rel_path}`의 사람용 `.html` 동반 파일(`{html_rel}`)이 없습니다."
                    ),
                });
            }
            "outdated" => {
                issues.push(DocValidationIssue {
                    severity: "error".to_owned(),
                    path: html_rel.clone(),
                    code: "companion_html_outdated".to_owned(),
                    message: format!(
                        "`{html_rel}`의 수정 시각이 원본 `{rel_path}`보다 오래되었습니다. `.html`을 재생성해 주세요."
                    ),
                });
            }
            _ => {}
        }

        if let Some(html) = html_allowed
            .then(|| fs::read_to_string(&full_html).ok())
            .flatten()
        {
            let lower = html.to_ascii_lowercase();
            if lower.contains("<script") {
                issues.push(DocValidationIssue {
                    severity: "error".to_owned(),
                    path: html_rel.clone(),
                    code: "html_forbidden_script".to_owned(),
                    message: "사람용 `.html` 문서에는 `<script>` 태그를 포함할 수 없습니다."
                        .to_owned(),
                });
            }
            if contains_external_stylesheet(&lower) {
                issues.push(DocValidationIssue {
                    severity: "error".to_owned(),
                    path: html_rel.clone(),
                    code: "html_external_stylesheet".to_owned(),
                    message: "사람용 `.html` 문서에는 외부 URL 스타일시트 대신 저장소 내부 CSS만 참조해야 합니다."
                        .to_owned(),
                });
            }
            for href in extract_local_stylesheet_hrefs(&html) {
                if let Some(resolved) = full_html.parent().map(|dir| dir.join(&href)) {
                    if !resolved.is_file() {
                        issues.push(DocValidationIssue {
                            severity: "warning".to_owned(),
                            path: html_rel.clone(),
                            code: "html_missing_stylesheet".to_owned(),
                            message: format!(
                                "`{html_rel}`에서 참조한 로컬 스타일시트 `{href}` 파일을 찾을 수 없습니다."
                            ),
                        });
                    }
                }
            }
            let html_markers = detect_html_change_markers(&html);
            if !html_markers.is_empty() {
                highlighted_html_files.push(html_rel.clone());
            }
            if md_markers.is_empty() != html_markers.is_empty() {
                issues.push(DocValidationIssue {
                    severity: "warning".to_owned(),
                    path: rel_path.clone(),
                    code: "change_marker_mismatch".to_owned(),
                    message: format!(
                        "`{rel_path}`와 `{html_rel}` 간 변경 하이라이트 표기(`[NEW]`/`[CHANGED]` ↔ `.is-new`/`.is-changed`)가 일치하지 않습니다."
                    ),
                });
            }
        }
    }

    let valid = !issues.iter().any(|issue| issue.severity == "error");
    Ok(DocValidationReport {
        valid,
        checked_documents: md_files.len(),
        highlighted_markdown_files,
        highlighted_html_files,
        issues,
    })
}

fn collect_markdown_files(
    workspace_root: &Path,
    docs_root_rel: &str,
) -> Result<Vec<String>, AppError> {
    let trimmed = docs_root_rel.trim().trim_matches('/');
    let root = if trimmed.is_empty() || trimmed == "." {
        workspace_root.to_path_buf()
    } else {
        workspace_root.join(trimmed)
    };
    if !root.exists() {
        return Ok(Vec::new());
    }
    let mut files = Vec::new();
    walk_markdown_dir(workspace_root, &root, &mut files)?;
    files.sort();
    Ok(files)
}

fn walk_markdown_dir(
    workspace_root: &Path,
    dir: &Path,
    out: &mut Vec<String>,
) -> Result<(), AppError> {
    let entries = fs::read_dir(dir).map_err(|err| {
        AppError::new(
            ErrorCode::DocumentPathInvalid,
            format!("문서 폴더를 읽지 못했습니다: {}", dir.display()),
        )
        .with_detail("reason", err.to_string())
    })?;
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.starts_with('.') || name == "_assets" || name == "node_modules" {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            walk_markdown_dir(workspace_root, &path, out)?;
        } else if file_type.is_file()
            && path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
        {
            if let Ok(rel) = path.strip_prefix(workspace_root) {
                let normalized = rel
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
                    .join("/");
                out.push(normalized);
            }
        }
    }
    Ok(())
}

fn normalize_workspace_rel_path(raw: &str) -> Result<String, AppError> {
    let replaced = raw.trim().replace('\\', "/");
    let parts: Vec<&str> = replaced
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect();
    if parts.is_empty()
        || parts
            .iter()
            .any(|part| *part == ".." || part.eq_ignore_ascii_case(".git"))
    {
        return Err(AppError::new(
            ErrorCode::WorkspaceInvalid,
            "유효한 워크스페이스 상대 문서 경로를 입력해 주세요.",
        )
        .with_recovery(RecoveryAction::Retry));
    }
    Ok(parts.join("/"))
}

fn companion_html_rel_path(md_rel_path: &str) -> String {
    if let Some(stem) = md_rel_path
        .strip_suffix(".md")
        .or_else(|| md_rel_path.strip_suffix(".MD"))
    {
        format!("{stem}.html")
    } else {
        format!("{md_rel_path}.html")
    }
}

fn compute_html_sync_status(md_path: &Path, html_path: &Path) -> String {
    let Ok(html_meta) = fs::metadata(html_path) else {
        return "missing".to_owned();
    };
    if !html_meta.is_file() {
        return "missing".to_owned();
    }
    let (Ok(md_mtime), Ok(html_mtime)) = (
        fs::metadata(md_path).and_then(|m| m.modified()),
        html_meta.modified(),
    ) else {
        return "synced".to_owned();
    };
    if html_mtime
        .checked_add(Duration::from_secs(2))
        .unwrap_or(html_mtime)
        < md_mtime
    {
        "outdated".to_owned()
    } else {
        "synced".to_owned()
    }
}

fn validate_frontmatter_if_present(markdown: &str) -> Result<(), String> {
    let normalized = markdown.strip_prefix('\u{feff}').unwrap_or(markdown);
    let Some(rest) = normalized
        .strip_prefix("---\n")
        .or_else(|| normalized.strip_prefix("---\r\n"))
    else {
        return Ok(());
    };
    let end = rest
        .find("\n---\n")
        .map(|idx| (idx, idx + 5))
        .or_else(|| rest.find("\r\n---\r\n").map(|idx| (idx, idx + 7)))
        .or_else(|| {
            rest.strip_suffix("\n---")
                .map(|stripped| (stripped.len(), rest.len()))
        });
    let Some((yaml_end, _)) = end else {
        return Err("YAML frontmatter 닫힘 구분선(`---`)이 누락되었습니다.".to_owned());
    };
    let yaml_text = &rest[..yaml_end];
    let parsed: serde_yaml_ng::Value = serde_yaml_ng::from_str(yaml_text)
        .map_err(|err| format!("YAML frontmatter 문법 오류: {err}"))?;
    if !parsed.is_mapping() && !parsed.is_null() {
        return Err("YAML frontmatter 최상위 값은 매핑(key-value)이어야 합니다.".to_owned());
    }
    Ok(())
}

fn extract_doc_title(markdown: &str, fallback_path: &str) -> String {
    let normalized = markdown.strip_prefix('\u{feff}').unwrap_or(markdown);
    if let Some(rest) = normalized
        .strip_prefix("---\n")
        .or_else(|| normalized.strip_prefix("---\r\n"))
    {
        if let Some(end) = rest.find("\n---") {
            if let Ok(serde_yaml_ng::Value::Mapping(map)) =
                serde_yaml_ng::from_str::<serde_yaml_ng::Value>(&rest[..end])
            {
                if let Some(title) = map
                    .get(serde_yaml_ng::Value::String("title".to_owned()))
                    .and_then(serde_yaml_ng::Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    return title.to_owned();
                }
            }
        }
    }
    for line in normalized.lines() {
        if let Some(heading) = line.trim().strip_prefix("# ") {
            let trimmed = heading.trim();
            if !trimmed.is_empty() {
                return trimmed.to_owned();
            }
        }
    }
    fallback_path.to_owned()
}

fn detect_markdown_change_markers(markdown: &str) -> Vec<String> {
    let mut markers = Vec::new();
    if markdown.contains("[NEW]") {
        markers.push("[NEW]".to_owned());
    }
    if markdown.contains("[CHANGED]") {
        markers.push("[CHANGED]".to_owned());
    }
    markers
}

fn is_screen_spec_document(rel_path: &str, file_name: &str, doc_type: Option<&str>) -> bool {
    if let Some(raw_type) = doc_type {
        let norm = raw_type.trim().to_ascii_lowercase();
        if matches!(
            norm.as_str(),
            "screen spec" | "screen-spec" | "screen_spec" | "화면명세" | "화면명세서"
        ) {
            return true;
        }
    }
    let lower_name = file_name.to_ascii_lowercase();
    let lower_path = rel_path.to_ascii_lowercase();
    lower_name == "screen-spec.md"
        || lower_name.ends_with("-screen-spec.md")
        || lower_path.ends_with("/screen-spec.md")
}

fn local_asset_exists(canonical_root: &Path, doc_parent: &Path, raw_asset: &str) -> bool {
    let clean = raw_asset
        .split(['?', '#'])
        .next()
        .unwrap_or(raw_asset)
        .trim()
        .replace('\\', "/");
    if clean.is_empty() {
        return false;
    }
    let candidate = doc_parent.join(&clean);
    if !candidate.is_file() {
        return false;
    }
    candidate
        .canonicalize()
        .is_ok_and(|canon| canon.starts_with(canonical_root))
}

fn strip_style_blocks(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let mut out = String::with_capacity(html.len());
    let mut cursor = 0;
    while let Some(rel_start) = lower[cursor..].find("<style") {
        let abs_start = cursor + rel_start;
        out.push_str(&html[cursor..abs_start]);
        if let Some(rel_end) = lower[abs_start..].find("</style>") {
            cursor = abs_start + rel_end + "</style>".len();
        } else {
            cursor = html.len();
            break;
        }
    }
    if cursor < html.len() {
        out.push_str(&html[cursor..]);
    }
    out
}

fn detect_html_change_markers(html: &str) -> Vec<String> {
    let stripped = strip_style_blocks(html);
    let mut markers = Vec::new();
    if stripped.contains("is-new") {
        markers.push("is-new".to_owned());
    }
    if stripped.contains("is-changed") {
        markers.push("is-changed".to_owned());
    }
    markers
}

fn contains_external_stylesheet(lower_html: &str) -> bool {
    let mut rest = lower_html;
    while let Some(idx) = rest.find("<link") {
        let after = &rest[idx..];
        let Some(end) = after.find('>') else {
            break;
        };
        let tag = &after[..=end];
        if tag.contains("stylesheet")
            && (tag.contains("href=\"http://")
                || tag.contains("href=\"https://")
                || tag.contains("href='http://")
                || tag.contains("href='https://")
                || tag.contains("href=\"//"))
        {
            return true;
        }
        rest = &after[end + 1..];
    }
    false
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;

    use super::{
        list_workspace_docs, read_workspace_doc, update_doc_impl_status, validate_workspace_docs,
    };
    use crate::documents::frontmatter::parse_document;
    use crate::error::ErrorCode;

    #[test]
    fn validates_dual_md_html_sync_frontmatter_and_rolling_markers() {
        let temp = TempDir::new().unwrap();
        let docs_dir = temp.path().join("docs").join("product");
        let assets_dir = temp.path().join("docs").join("_assets");
        std::fs::create_dir_all(&docs_dir).unwrap();
        std::fs::create_dir_all(&assets_dir).unwrap();
        std::fs::write(assets_dir.join("okf-doc.css"), "body { margin: 0; }").unwrap();

        std::fs::write(
            docs_dir.join("spec.md"),
            "---\ntitle: 결제 개편 기획안\n---\n\n# 결제 개편 기획안\n\n## [NEW] 정기 결제\n",
        )
        .unwrap();
        std::fs::write(
            docs_dir.join("spec.html"),
            "<!doctype html><html><head><link rel=\"stylesheet\" href=\"../_assets/okf-doc.css\" /></head><body><section class=\"is-new\">정기 결제</section></body></html>",
        )
        .unwrap();

        let listed = list_workspace_docs(temp.path(), "docs").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].path, "docs/product/spec.md");
        assert_eq!(listed[0].title, "결제 개편 기획안");
        assert_eq!(listed[0].html_sync_status, "synced");
        assert!(listed[0].has_change_markers);

        let detail = read_workspace_doc(temp.path(), "docs/product/spec.md").unwrap();
        assert_eq!(detail.md_markers, vec!["[NEW]"]);
        assert_eq!(detail.html_markers, vec!["is-new"]);

        let report = validate_workspace_docs(temp.path(), "docs").unwrap();
        assert!(report.valid);
        assert_eq!(
            report.highlighted_markdown_files,
            vec!["docs/product/spec.md"]
        );
        assert_eq!(
            report.highlighted_html_files,
            vec!["docs/product/spec.html"]
        );

        // Forbidden <script> in .html is caught as validation error
        std::fs::write(
            docs_dir.join("unsafe.md"),
            "---\ntitle: 위험 문서\n---\n\n본문\n",
        )
        .unwrap();
        std::fs::write(
            docs_dir.join("unsafe.html"),
            "<html><body><script>alert(1)</script></body></html>",
        )
        .unwrap();
        let bad_report = validate_workspace_docs(temp.path(), "docs").unwrap();
        assert!(!bad_report.valid);
        assert!(bad_report
            .issues
            .iter()
            .any(|issue| issue.code == "html_forbidden_script"));
    }

    #[test]
    fn skips_reserved_markdown_and_validates_screen_spec_wireframes_and_style_blocks() {
        let temp = TempDir::new().unwrap();
        let domain_dir = temp.path().join("docs").join("domains").join("board");
        let assets_dir = domain_dir.join("assets");
        std::fs::create_dir_all(&assets_dir).unwrap();
        std::fs::write(temp.path().join("docs").join("index.md"), "# Index\n").unwrap();
        std::fs::write(temp.path().join("docs").join("log.md"), "# Log\n").unwrap();
        std::fs::write(
            assets_dir.join("board-wireframe.svg"),
            "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>",
        )
        .unwrap();

        // Missing wireframes on screen spec -> error
        std::fs::write(
            domain_dir.join("screen-spec.md"),
            "---\nokf_hub_id: 11111111-1111-4111-8111-111111111111\ntype: \"Screen Spec\"\ntitle: 보드 화면명세\n---\n# 보드 화면명세\n",
        )
        .unwrap();
        std::fs::write(
            domain_dir.join("screen-spec.html"),
            "<html><head><style>.is-new { color: green; }</style></head><body><h1>보드 화면명세</h1></body></html>",
        )
        .unwrap();

        let missing_report = validate_workspace_docs(temp.path(), "docs").unwrap();
        assert!(!missing_report.valid);
        assert!(missing_report
            .issues
            .iter()
            .any(|i| i.code == "screen_spec_wireframe_missing"));
        assert!(!missing_report
            .issues
            .iter()
            .any(|i| i.code == "companion_html_missing"));
        // CSS selector `.is-new` inside <style> must not trigger a false-positive marker mismatch.
        assert!(!missing_report
            .issues
            .iter()
            .any(|i| i.code == "change_marker_mismatch"));

        // Valid wireframe + linked design -> valid
        std::fs::write(
            domain_dir.join("screen-spec.md"),
            "---\nokf_hub_id: 11111111-1111-4111-8111-111111111111\ntype: \"Screen Spec\"\ntitle: 보드 화면명세\nwireframes:\n  - title: 보드 와이어프레임\n    image: assets/board-wireframe.svg\ndesigns:\n  - title: 보드 시안\n    image: assets/missing-mock.svg\n    wireframe: 없는 와이어프레임\n---\n# 보드 화면명세\n",
        )
        .unwrap();
        std::fs::write(
            domain_dir.join("screen-spec.html"),
            "<html><body><h1>보드 화면명세</h1></body></html>",
        )
        .unwrap();
        let asset_report = validate_workspace_docs(temp.path(), "docs").unwrap();
        assert!(!asset_report.valid);
        assert!(asset_report
            .issues
            .iter()
            .any(|i| i.code == "asset_file_missing"));
        assert!(asset_report
            .issues
            .iter()
            .any(|i| i.code == "design_wireframe_unknown"));
    }

    #[test]
    fn rejects_path_traversal_assets_outside_workspace_root() {
        let outer = TempDir::new().unwrap();
        let workspace = outer.path().join("ws");
        let domain_dir = workspace.join("docs").join("domains").join("board");
        std::fs::create_dir_all(&domain_dir).unwrap();
        std::fs::write(
            outer.path().join("outside.svg"),
            "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>",
        )
        .unwrap();
        std::fs::write(
            domain_dir.join("screen-spec.md"),
            "---\nokf_hub_id: 11111111-1111-4111-8111-111111111111\ntype: \"Screen Spec\"\ntitle: 탈출 테스트\nwireframes:\n  - title: 외부 탈출\n    image: ../../../../outside.svg\n---\n# 탈출 테스트\n",
        )
        .unwrap();
        std::fs::write(
            domain_dir.join("screen-spec.html"),
            "<html><body><h1>탈출 테스트</h1></body></html>",
        )
        .unwrap();

        let report = validate_workspace_docs(&workspace, "docs").unwrap();
        assert!(!report.valid);
        assert!(report.issues.iter().any(|i| i.code == "asset_file_missing"));
    }

    #[test]
    fn fails_fast_when_workspace_root_cannot_be_canonicalized() {
        let missing = TempDir::new().unwrap().path().join("nonexistent-workspace");
        let err = validate_workspace_docs(&missing, "docs").unwrap_err();
        assert_eq!(err.code, ErrorCode::WorkspaceInvalid);
    }

    #[test]
    fn updates_and_clears_doc_impl_status_while_blocking_traversal() {
        let outer = TempDir::new().unwrap();
        let workspace = outer.path().join("ws");
        let docs_dir = workspace.join("docs").join("domains").join("board");
        std::fs::create_dir_all(&docs_dir).unwrap();
        std::fs::write(outer.path().join("outside.md"), "# outside\n").unwrap();
        std::fs::write(
            docs_dir.join("prd.md"),
            "---\ntitle: 보드 PRD\ndomain: board\n---\n\n# 보드 PRD\n\n본문 유지\n",
        )
        .unwrap();

        let res = update_doc_impl_status(
            &workspace,
            "./docs/domains/board/prd.md",
            "partial",
            Some("모바일 반응형 누락"),
            Some("2026-11-20"),
        )
        .unwrap();
        assert_eq!(res.path, "docs/domains/board/prd.md");
        assert_eq!(res.impl_status.as_deref(), Some("partial"));
        assert_eq!(res.impl_note.as_deref(), Some("모바일 반응형 누락"));
        assert_eq!(res.checked_at.as_deref(), Some("2026-11-20"));

        let after_update = std::fs::read_to_string(docs_dir.join("prd.md")).unwrap();
        assert!(after_update.contains("\n# 보드 PRD\n\n본문 유지\n"));
        let parsed = parse_document(&after_update, "prd.md");
        assert_eq!(parsed.title, "보드 PRD");
        assert_eq!(parsed.impl_status.as_deref(), Some("partial"));
        assert_eq!(parsed.impl_note.as_deref(), Some("모바일 반응형 누락"));

        let cleared =
            update_doc_impl_status(&workspace, "docs/domains/board/prd.md", "clear", None, None)
                .unwrap();
        assert_eq!(cleared.impl_status, None);
        assert_eq!(cleared.impl_note, None);
        let after_clear = std::fs::read_to_string(docs_dir.join("prd.md")).unwrap();
        let reparsed = parse_document(&after_clear, "prd.md");
        assert_eq!(reparsed.impl_status, None);
        assert!(after_clear.contains("본문 유지"));

        let traversal =
            update_doc_impl_status(&workspace, "../outside.md", "synced", None, None).unwrap_err();
        assert_eq!(traversal.code, ErrorCode::DocumentPathInvalid);
    }

    #[test]
    fn sanitizes_impl_note_and_validates_checked_at_formats() {
        let temp = TempDir::new().unwrap();
        let docs_dir = temp.path().join("docs").join("domains").join("board");
        std::fs::create_dir_all(&docs_dir).unwrap();
        std::fs::write(
            docs_dir.join("prd.md"),
            "---\ntitle: 보드 PRD\n---\n\n# 본문\n",
        )
        .unwrap();

        let long_note = format!("개행\n포함  {}", "가".repeat(350));
        let updated = update_doc_impl_status(
            temp.path(),
            "docs/domains/board/prd.md",
            "synced",
            Some(&long_note),
            Some("2026-11-20T01:00:00Z"),
        )
        .unwrap();
        let note_val = updated.impl_note.as_deref().unwrap();
        assert_eq!(note_val.chars().count(), 300);
        assert!(!note_val.contains('\n'));
        assert!(note_val.starts_with("개행 포함 "));
        assert_eq!(updated.checked_at.as_deref(), Some("2026-11-20T01:00:00Z"));

        let bad_date = update_doc_impl_status(
            temp.path(),
            "docs/domains/board/prd.md",
            "partial",
            Some("정상 노트"),
            Some("2026-02-30"),
        )
        .unwrap_err();
        assert_eq!(bad_date.code, ErrorCode::WorkspaceInvalid);

        let not_date = update_doc_impl_status(
            temp.path(),
            "docs/domains/board/prd.md",
            "partial",
            Some("정상 노트"),
            Some("invalid-timestamp\ninjected: true"),
        )
        .unwrap_err();
        assert_eq!(not_date.code, ErrorCode::WorkspaceInvalid);

        // File must still contain the previous valid state untouched.
        let disk = std::fs::read_to_string(docs_dir.join("prd.md")).unwrap();
        let parsed = parse_document(&disk, "prd.md");
        assert_eq!(parsed.impl_status.as_deref(), Some("synced"));
    }
}
