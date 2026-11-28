//! Pure YAML payload preparation. No transport, settings, credentials or writes.
use super::{
    definition_edit::{RepositoryUse, WorkspaceEditSession},
    model::*,
};
use crate::error::{AppError, ErrorCode};
use serde_yaml_ng::Value;
use sha2::{Digest, Sha256};

fn invalid() -> AppError {
    AppError::new(
        ErrorCode::WorkspaceInvalid,
        "이 YAML 형식은 기존 내용과 주석을 안전하게 보존할 수 없어 저장하지 않아요.",
    )
}

pub(super) fn build_yaml(
    session: &WorkspaceEditSession,
    original: Option<&str>,
) -> Result<String, AppError> {
    let source = GithubRepositoryRef {
        id: session.source.repository_id.clone(),
        full_name: session.source.full_name.clone(),
        extra: Default::default(),
    };
    let mut document = match original {
        Some(text) => WorkspaceDocument::parse_for_editing(text)?.to_v2_for_editing(&source)?,
        None => WorkspaceDocument {
            config: WorkspaceConfigV1 {
                schema_version: 2,
                workspace: WorkspaceIdentity {
                    id: session.workspace_id,
                    name: session.workspace_name.clone(),
                    extra: Default::default(),
                },
                documents: DocumentsConfig {
                    repository: None,
                    roots: vec![],
                    repositories: vec![],
                    extra: Default::default(),
                },
                repositories: vec![],
                github: None,
                assignees: None,
                extra: Default::default(),
            },
        },
    };
    if document.config.workspace.id != session.workspace_id {
        return Err(invalid());
    }
    let old = document.config.clone();
    document.config.documents.repository = None;
    document.config.documents.roots.clear();
    document.config.documents.repositories = session
        .draft
        .repositories
        .iter()
        .filter(|row| row.uses.contains(&RepositoryUse::Document))
        .map(|row| {
            let previous = old
                .documents
                .repositories
                .iter()
                .find(|scope| scope.repository.id == row.repository.id);
            let mut rules = row.folder_rules.clone();
            for rule in &mut rules {
                rule.extra = previous
                    .and_then(|scope| scope.rules.as_ref())
                    .and_then(|rules| {
                        rules.iter().find(|old| {
                            super::model::document_scopes::normalized_path(&old.path)
                                == super::model::document_scopes::normalized_path(&rule.path)
                        })
                    })
                    .map(|old| old.extra.clone())
                    .unwrap_or_default();
            }
            DocumentRepository {
                repository: previous
                    .map(|scope| scope.repository.clone())
                    .unwrap_or_else(|| row.repository.clone()),
                roots: vec![],
                rules: Some(rules),
                extra: previous
                    .map(|scope| scope.extra.clone())
                    .unwrap_or_default(),
            }
        })
        .collect();
    document.config.repositories = old
        .repositories
        .iter()
        .filter(|entry| {
            session.draft.repositories.iter().any(|row| {
                row.repository.id == entry.github.id && row.uses.contains(&RepositoryUse::Code)
            })
        })
        .cloned()
        .collect();
    for row in session.draft.repositories.iter().filter(|row| {
        row.uses.contains(&RepositoryUse::Code)
            && !old
                .repositories
                .iter()
                .any(|entry| entry.github.id == row.repository.id)
    }) {
        let hash = format!("{:x}", Sha256::digest(row.repository.id.as_bytes()));
        document.config.repositories.push(LinkedRepository {
            key: format!("repository_{}", &hash[..16]),
            label: row.repository.full_name.clone(),
            github: row.repository.clone(),
            roles: vec![],
            extra: Default::default(),
        });
    }
    let boards_changed = original.is_none()
        || session.draft.projects != session.initial_draft.projects
        || session.draft.default_project_id != session.initial_draft.default_project_id;
    if boards_changed {
        let mut github = old.github.clone().unwrap_or(GithubWorkspaceConfig {
            project: None,
            projects: vec![],
            active_project_id: None,
            extra: Default::default(),
        });
        let old_projects = github.all_projects();
        github.projects = session
            .draft
            .projects
            .iter()
            .map(|p| {
                old_projects
                    .iter()
                    .find(|old| old.id == p.id)
                    .cloned()
                    .unwrap_or_else(|| p.clone())
            })
            .collect();
        github.active_project_id = session.draft.default_project_id.clone();
        if github.project.is_some() {
            github.project = github
                .project
                .filter(|single| github.projects.iter().any(|p| p.id == single.id));
        }
        document.config.github = if old.github.is_some() || !github.projects.is_empty() {
            Some(github)
        } else {
            None
        };
    }
    let rendered = document.to_yaml()?;
    if rendered.len() > 200 * 1024 {
        return Err(invalid());
    }
    WorkspaceDocument::parse_for_editing(&rendered)?;
    let Some(original) = original else {
        return Ok(rendered);
    };
    let before: Value = serde_yaml_ng::from_str(original).map_err(|_| invalid())?;
    let after: Value = serde_yaml_ng::from_str(&rendered).map_err(|_| invalid())?;
    let mut result = original.to_owned();
    for key in ["schema_version", "documents", "repositories", "github"] {
        if before.get(key) != after.get(key) {
            result = replace_section(&result, key, after.get(key))?;
        }
    }
    if result.len() > 200 * 1024 || WorkspaceDocument::parse_for_editing(&result)? != document {
        return Err(invalid());
    }
    Ok(result)
}

/// Replace only changed managed top-level sections. Unmanaged source is copied
/// byte-for-byte. Comments within rewritten sections remain verbatim as comments;
/// their position within that edited section may change. Unsupported constructs
/// fail closed rather than being silently reserialized with lost information.
fn replace_section(source: &str, key: &str, value: Option<&Value>) -> Result<String, AppError> {
    let nl = if source.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let mut offset = 0;
    let mut span = None;
    let mut end = 0;
    for line in source.split_inclusive('\n') {
        let content = line.trim_end_matches(['\r', '\n']);
        if span.is_some()
            && !content.is_empty()
            && !content.starts_with(char::is_whitespace)
            && !content.starts_with('#')
            && !content.starts_with('-')
        {
            break;
        }
        if span.is_none() && content.starts_with(&format!("{key}:")) {
            let rest = &content[key.len() + 1..];
            if rest.is_empty()
                || rest.starts_with(char::is_whitespace)
                || rest.starts_with(['[', '{'])
            {
                span = Some(offset);
            }
        }
        if span.is_some() && !content.trim().is_empty() && !content.trim_start().starts_with('#') {
            end = offset + line.len();
        }
        offset += line.len();
    }
    let mut map = serde_yaml_ng::Mapping::new();
    if let Some(value) = value {
        map.insert(Value::String(key.into()), value.clone());
    }
    let mut block = if value.is_some() {
        serde_yaml_ng::to_string(&map)
            .map_err(|_| invalid())?
            .replace('\n', nl)
    } else {
        String::new()
    };
    if let Some(start) = span {
        let old = &source[start..end];
        let comments = preserved_comments(old, nl)?;
        block.insert_str(0, &comments);
        Ok(format!("{}{block}{}", &source[..start], &source[end..]))
    } else {
        if source.lines().any(|line| {
            line.trim_start().starts_with(&format!("\"{key}\""))
                || line.trim_start().starts_with(&format!("'{key}'"))
        }) {
            return Err(invalid());
        }
        let separator = if source.ends_with('\n') { "" } else { nl };
        Ok(format!("{source}{separator}{block}"))
    }
}

fn preserved_comments(source: &str, nl: &str) -> Result<String, AppError> {
    let mut comments = String::new();
    for line in source.lines() {
        let mut quoted = None;
        let mut escaped = false;
        let mut previous = ' ';
        let mut lexical = String::new();
        for (index, ch) in line.char_indices() {
            if let Some(quote) = quoted {
                if escaped {
                    escaped = false;
                } else if quote == '"' && ch == '\\' {
                    escaped = true;
                } else if ch == quote {
                    quoted = None;
                }
            } else if ch == '#' && previous.is_whitespace() {
                comments.push_str(&line[index..]);
                comments.push_str(nl);
                break;
            } else if matches!(ch, '\'' | '"')
                && (previous.is_whitespace() || matches!(previous, ':' | '[' | '{' | ','))
            {
                quoted = Some(ch);
            } else {
                if matches!(ch, '&' | '*' | '!')
                    && (previous.is_whitespace() || matches!(previous, ':' | '[' | '{' | ','))
                {
                    return Err(invalid());
                }
                lexical.push(ch);
            }
            previous = ch;
        }
        if quoted.is_some()
            || lexical.contains(": |")
            || lexical.contains(": >")
            || lexical.trim_start().starts_with(['|', '>'])
        {
            return Err(invalid());
        }
    }
    Ok(comments)
}

#[cfg(test)]
mod tests {
    use super::super::{
        definition_edit::*, management::RegistrationAuthority, shared::WorkspaceSourceRef,
    };
    use super::*;
    const YAML: &str = "# team settings\nschema_version: 2\nworkspace: {id: d5b90530-6041-47e3-a348-2bff3642d5fb, name: Team, custom: keep}\ndocuments:\n  custom: keep-docs\n  repositories:\n    # document scope\n    - repository: {id: R_DOC, full_name: team/docs, repo_ext: keep}\n      rules: [{path: docs, action: include, rule_ext: keep}]\n      doc_ext: keep\nrepositories:\n  - key: app\n    label: App\n    github: {id: R_CODE, full_name: team/app}\n    roles: [frontend, backend]\n    custom: keep-code\ngithub:\n  projects: [{id: P1, owner: team, number: 1, custom: keep-project}]\n  active_project_id: P1\n  custom: keep-github\nassignees: {frontend: alice}\n# extension stays byte-for-byte\ncustom: {message: 'keep # literal'}\n";
    fn session() -> WorkspaceEditSession {
        let store = WorkspaceEditSessions::default();
        let mut session = store
            .begin_new(
                RegistrationAuthority {
                    account_id: 1,
                    auth_generation: 1,
                },
                WorkspaceSourceRef {
                    repository_id: "R_DOC".into(),
                    full_name: "team/docs".into(),
                },
                "Team".into(),
                "a".repeat(40),
                "main".into(),
            )
            .unwrap();
        session.workspace_id = "d5b90530-6041-47e3-a348-2bff3642d5fb".parse().unwrap();
        session.mode = "existing";
        session.draft = serde_json::from_value(serde_json::json!({
          "repositories": [
            {"repository":{"id":"R_DOC","full_name":"team/docs"},"uses":["document"],"folderRules":[{"path":"docs","action":"include"},{"path":"docs/private","action":"exclude"}],"codeEntries":[],"documentExtra":{}},
            {"repository":{"id":"R_CODE","full_name":"team/app"},"uses":["code"],"folderRules":[],"codeEntries":[],"documentExtra":{}}
          ],"projects":[{"id":"P1","owner":"team","number":1}],"defaultProjectId":"P1"
        })).unwrap();
        session
    }
    #[test]
    fn unmanaged_fields_and_comments_survive() {
        let result = build_yaml(&session(), Some(YAML)).unwrap();
        assert!(result.contains(
            "workspace: {id: d5b90530-6041-47e3-a348-2bff3642d5fb, name: Team, custom: keep}\n"
        ));
        assert!(result.contains("# document scope"));
        assert!(result
            .ends_with("# extension stays byte-for-byte\ncustom: {message: 'keep # literal'}\n"));
        let parsed = WorkspaceDocument::parse_for_editing(&result).unwrap();
        let docs = &parsed.config.documents.repositories[0];
        assert_eq!(docs.rules.as_ref().unwrap().len(), 2);
        assert_eq!(
            docs.rules.as_ref().unwrap()[0].extra["rule_ext"].as_str(),
            Some("keep")
        );
        assert_eq!(docs.repository.extra["repo_ext"].as_str(), Some("keep"));
        assert_eq!(
            parsed.config.repositories,
            WorkspaceDocument::parse(YAML).unwrap().config.repositories
        );
        assert_eq!(
            parsed.config.github,
            WorkspaceDocument::parse(YAML).unwrap().config.github
        );
    }
    #[test]
    fn unrelated_edit_preserves_unique_single_and_list_project_metadata() {
        let raw = YAML.replace(
            "github:\n",
            "github:\n  project: {id: P1, owner: team, number: 1, single_only: keep}\n",
        );
        let mut state = session();
        state.initial_draft = state.draft.clone();
        state.draft.repositories[0]
            .folder_rules
            .push(crate::workspace::model::FolderScopeRule {
                path: "docs/archive".into(),
                action: crate::workspace::model::FolderScopeAction::Exclude,
                extra: Default::default(),
            });
        let result = build_yaml(&state, Some(&raw)).unwrap();
        let before = WorkspaceDocument::parse_for_editing(&raw).unwrap();
        let after = WorkspaceDocument::parse_for_editing(&result).unwrap();
        assert_eq!(before.config.github, after.config.github);
    }
    #[test]
    fn normalized_folder_paths_keep_their_original_rule_metadata() {
        let raw = YAML.replace("path: docs,", "path: ./docs,");
        let mut state = session();
        state.initial_draft = state.draft.clone();
        state.draft.default_project_id = None;
        let result = build_yaml(&state, Some(&raw)).unwrap();
        let after = WorkspaceDocument::parse_for_editing(&result).unwrap();
        assert_eq!(
            after.config.documents.repositories[0]
                .rules
                .as_ref()
                .unwrap()[0]
                .extra["rule_ext"]
                .as_str(),
            Some("keep")
        );
    }
    #[test]
    fn new_payload_uses_stable_identity_and_explicit_no_default() {
        let mut session = session();
        session.mode = "new";
        session.draft.default_project_id = None;
        let yaml = build_yaml(&session, None).unwrap();
        let doc = WorkspaceDocument::parse_for_editing(&yaml).unwrap();
        assert_eq!(doc.config.workspace.id, session.workspace_id);
        assert_eq!(doc.config.schema_version, 2);
        assert!(doc.config.repositories[0].roles.is_empty());
        assert_eq!(doc.config.github.unwrap().active_project_id, None);
    }
    #[test]
    fn rejects_aliases_duplicate_keys_and_unsafe_multiline_edits() {
        for yaml in [
            YAML.replace("custom: keep-docs", "custom: &settings keep-docs"),
            YAML.replace("custom: keep-docs", "custom: one\n  custom: two"),
            YAML.replace("custom: keep-docs", "custom: |\n    multiline # value"),
        ] {
            assert!(build_yaml(&session(), Some(&yaml)).is_err());
        }
    }
    #[test]
    fn keeps_interleaved_existing_code_entries_in_their_original_order() {
        let yaml = YAML.replace("github:\n  projects:", "  - key: docs-code\n    label: Docs tooling\n    github: {id: R_DOC, full_name: team/docs}\n    roles: [design]\n  - key: app-tools\n    label: App tools\n    github: {id: R_CODE, full_name: team/app}\n    roles: [backend]\ngithub:\n  projects:");
        let mut session = session();
        session.draft.repositories[0].uses.push(RepositoryUse::Code);
        let result = build_yaml(&session, Some(&yaml)).unwrap();
        assert_eq!(
            WorkspaceDocument::parse(&result)
                .unwrap()
                .config
                .repositories,
            WorkspaceDocument::parse(&yaml).unwrap().config.repositories
        );
    }
    #[test]
    fn refuses_a_payload_larger_than_the_source_reader_can_accept() {
        let mut session = session();
        session.mode = "new";
        session.draft.repositories[0].folder_rules[0].path = "a".repeat(220 * 1024);
        assert!(build_yaml(&session, None).is_err());
    }
}
