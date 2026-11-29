//! Versioned folder contract and explicit, non-mutating schema conversion.
use std::collections::BTreeMap;

use super::document_scopes::{normalized_path, within};
use super::{FolderScopeAction, FolderScopeRule, GithubRepositoryRef, WorkspaceDocument};
use crate::error::{AppError, ErrorCode};

pub(super) fn validate_shape(value: &serde_yaml_ng::Value, version: u64) -> Result<(), AppError> {
    let documents = value.get("documents");
    if version == 2
        && documents
            .is_some_and(|docs| docs.get("roots").is_some() || docs.get("repository").is_some())
    {
        return Err(contract_error(
            "v2는 비어 있는 값도 포함하여 documents.roots/repository 형식과 혼합할 수 없습니다.",
        ));
    }
    if let Some(repositories) = documents
        .and_then(|docs| docs.get("repositories"))
        .and_then(serde_yaml_ng::Value::as_sequence)
    {
        for repository in repositories {
            if version == 1 && repository.get("rules").is_some() {
                return Err(contract_error(
                    "rules는 null 값도 포함하여 schema_version: 2에서만 사용할 수 있습니다.",
                ));
            }
            if version == 2 && repository.get("roots").is_some() {
                return Err(contract_error(
                    "v2는 비어 있는 roots도 rules와 혼합할 수 없습니다.",
                ));
            }
        }
    }
    Ok(())
}

pub(super) fn valid_rules(rules: &[FolderScopeRule]) -> bool {
    let mut paths = std::collections::HashSet::new();
    !rules.is_empty()
        && rules
            .iter()
            .any(|rule| rule.action == FolderScopeAction::Include)
        && rules
            .iter()
            .all(|rule| normalized_path(&rule.path).is_some_and(|path| paths.insert(path)))
}

impl WorkspaceDocument {
    /// Explicit, in-memory conversion. Never writes or mutates the source document.
    /// Unknown root metadata cannot be mapped to rules without inventing semantics.
    pub fn to_v2_for_editing(&self, source: &GithubRepositoryRef) -> Result<Self, AppError> {
        if let Some(problem) =
            crate::workspace::validation::validate_workspace(&self.config).first()
        {
            return Err(contract_error(&problem.message));
        }
        if self.config.schema_version == 2 {
            return Ok(self.clone());
        }
        if self.config.schema_version != 1 {
            return Err(AppError::new(
                ErrorCode::WorkspaceVersionUnsupported,
                "지원하지 않는 설정 버전입니다.",
            ));
        }
        let mut converted = self.clone();
        let mut repositories = self.config.documents.resolved_repositories(source);
        for repository in &mut repositories {
            if repository.roots.iter().any(|root| !root.extra.is_empty()) {
                return Err(contract_error(
                    "문서 루트의 추가 설정을 보존할 수 없어 자동 변환하지 않습니다.",
                ));
            }
            let excluded: Vec<_> = repository
                .roots
                .iter()
                .flat_map(|root| &root.exclude)
                .map(|path| normalized_path(path).expect("validated path"))
                .collect();
            let includes: Vec<_> = repository
                .roots
                .iter()
                .map(|root| normalized_path(&root.path).expect("validated path"))
                .filter(|path| !excluded.iter().any(|exclude| within(path, exclude)))
                .collect();
            let mut rules = BTreeMap::new();
            for path in &includes {
                rules.insert(path.clone(), FolderScopeAction::Include);
            }
            for path in excluded {
                if includes.iter().any(|include| within(&path, include)) {
                    rules.insert(path, FolderScopeAction::Exclude);
                }
            }
            repository.rules = Some(
                rules
                    .into_iter()
                    .map(|(path, action)| FolderScopeRule {
                        path,
                        action,
                        extra: Default::default(),
                    })
                    .collect(),
            );
            repository.roots.clear();
        }
        converted.config.schema_version = 2;
        converted.config.documents.repository = None;
        converted.config.documents.roots.clear();
        converted.config.documents.repositories = repositories;
        if let Some(problem) =
            crate::workspace::validation::validate_workspace(&converted.config).first()
        {
            return Err(contract_error(&problem.message));
        }
        Ok(converted)
    }
}

fn contract_error(message: &str) -> AppError {
    AppError::new(ErrorCode::WorkspaceInvalid, message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::model::{DocumentRepository, WorkspaceConfigV1};
    use crate::workspace::validation::validate_workspace;

    const V2: &str = include_str!("fixtures/folder-rules-v2.yml");
    fn source() -> GithubRepositoryRef {
        GithubRepositoryRef {
            id: "R_SOURCE".into(),
            full_name: "team/docs".into(),
            extra: Default::default(),
        }
    }

    #[test]
    fn v1_rules_cannot_be_silently_treated_as_metadata() {
        let config: WorkspaceConfigV1 = serde_yaml_ng::from_str(
            &V2.replace("schema_version: 2", "schema_version: 1")
                .replace("      rules:", "      roots: [{path: '.'}]\n      rules:"),
        )
        .unwrap();
        assert!(!validate_workspace(&config).is_empty());
    }

    #[test]
    fn editing_round_trip_preserves_v2_rules_and_unmanaged_fields() {
        let document = WorkspaceDocument::parse_for_editing(V2).unwrap();
        assert!(validate_workspace(&document.config).is_empty());
        let encoded = document.to_yaml().unwrap();
        assert_eq!(
            WorkspaceDocument::parse_for_editing(&encoded).unwrap(),
            document
        );
        assert_eq!(
            document.config.extra["custom_workspace"],
            serde_yaml_ng::from_str::<serde_yaml_ng::Value>("{keep: true}").unwrap()
        );
        assert_eq!(
            document.config.documents.repositories[0]
                .rules
                .as_ref()
                .unwrap()[0]
                .extra["custom_rule"]
                .as_str(),
            Some("preserved")
        );
        assert!(document.config.repositories[0]
            .roles
            .contains(&crate::workspace::model::WorkspaceRepositoryRole::Frontend));
    }

    #[test]
    fn operational_reader_accepts_v2_but_rejects_unknown_versions() {
        assert!(WorkspaceDocument::parse(V2).is_ok());
        let error = WorkspaceDocument::parse(&V2.replace("schema_version: 2", "schema_version: 3"))
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::WorkspaceVersionUnsupported);
        assert_eq!(error.details["foundVersion"], "3");
        assert_eq!(
            WorkspaceDocument::parse_for_editing(
                &V2.replace("schema_version: 2", "schema_version: 3")
            )
            .unwrap_err()
            .code,
            ErrorCode::WorkspaceVersionUnsupported
        );
        assert!(WorkspaceDocument::parse_for_editing(
            &V2.replace("schema_version: 2", "schema_version: 0")
        )
        .is_err());
        assert!(WorkspaceDocument::parse_for_editing(
            &V2.replace("schema_version: 2", "schema_version: 4294967296")
        )
        .is_err());
    }

    #[test]
    fn rule_order_does_not_change_access_or_path_boundaries() {
        let mut document = WorkspaceDocument::parse_for_editing(V2).unwrap();
        let original = document.config.documents.repositories[0].clone();
        document.config.documents.repositories[0]
            .rules
            .as_mut()
            .unwrap()
            .reverse();
        let reversed = &document.config.documents.repositories[0];
        for (path, expected) in [
            ("docs/a.md", true),
            ("docs/private/a.md", false),
            ("docs/private/public/a.md", true),
            ("docs/private/public/secret/a.md", false),
            ("docs/private-other/a.md", true),
            ("Docs/a.md", false),
            ("docs2/a.md", false),
            ("docs\\private\\public\\a.md", true),
            ("../docs/a.md", false),
            ("/docs/a.md", false),
            ("C:/docs/a.md", false),
        ] {
            assert_eq!(original.includes_path(path), expected, "{path}");
            assert_eq!(reversed.includes_path(path), expected, "{path}");
        }
        // A different repository has its own policy, not the first repository's roots.
        assert!(!document.config.documents.repositories[1].includes_path("docs/a.md"));
        assert!(document.config.documents.repositories[1].includes_path("specs/a.md"));
    }

    #[test]
    fn malformed_rules_never_grant_access() {
        for rules in [
            "[]",
            "[{path: docs, action: exclude}]",
            "[{path: ../docs, action: include}]",
            "[{path: /docs, action: include}]",
            "[{path: 'C:/docs', action: include}]",
            "[{path: '', action: include}]",
            "[{path: docs, action: include}, {path: docs/, action: include}]",
            "[{path: docs, action: include}, {path: ./docs, action: exclude}]",
        ] {
            let repository: DocumentRepository = serde_yaml_ng::from_str(&format!(
                "repository: {{id: R_DOCS, full_name: team/docs}}\nrules: {rules}\n"
            ))
            .unwrap();
            assert!(!repository.includes_path("docs/a.md"), "{rules}");
            let mut config = WorkspaceDocument::parse_for_editing(V2).unwrap().config;
            config.documents.repositories = vec![repository];
            assert!(!validate_workspace(&config).is_empty(), "{rules}");
        }
    }

    #[test]
    fn mixed_formats_and_unknown_actions_are_rejected() {
        for fixture in [
            V2.replace("\r\n", "\n"),
            V2.replace("\r\n", "\n").replace('\n', "\r\n"),
        ] {
            for yaml in [
                fixture.replace("      rules:", "      roots: [{path: docs}]\n      rules:"),
                fixture.replace("documents:", "documents:\n  roots: [{path: docs}]"),
                fixture.replace("action: include", "action: allow"),
                fixture.replace("      rules:", "      rules: wrong\n      ignored:"),
            ] {
                assert!(
                    WorkspaceDocument::parse_for_editing(&yaml).is_err(),
                    "{yaml}"
                );
            }
        }
    }

    #[test]
    fn empty_legacy_fields_are_still_mixed_formats() {
        for fixture in [
            V2.replace("\r\n", "\n"),
            V2.replace("\r\n", "\n").replace('\n', "\r\n"),
        ] {
            for yaml in [
                fixture.replace("      rules:", "      roots: []\n      rules:"),
                fixture.replace("documents:", "documents:\n  roots: []"),
                fixture.replace("documents:", "documents:\n  repository: null"),
            ] {
                assert!(WorkspaceDocument::parse_for_editing(&yaml).is_err());
            }
        }
    }

    #[test]
    fn schema_contract_preserves_access_for_lf_and_crlf_documents() {
        let unix = V2.replace("\r\n", "\n");
        let windows = unix.replace('\n', "\r\n");
        let expected = WorkspaceDocument::parse_for_editing(&unix).unwrap();
        assert_eq!(
            WorkspaceDocument::parse_for_editing(&windows).unwrap(),
            expected
        );
        assert!(expected.config.documents.repositories[0]
            .includes_path("docs/private/public/readme.md"));
        assert!(!expected.config.documents.repositories[0].includes_path("docs/private/secret.md"));
    }

    #[test]
    fn v1_null_rules_are_not_silently_accepted() {
        let yaml = "schema_version: 1\nworkspace: {id: d5b90530-6041-47e3-a348-2bff3642d5fb, name: Team}\ndocuments:\n  repositories:\n    - repository: {id: R_DOCS, full_name: team/docs}\n      roots: [{path: docs}]\n      rules: null\n";
        assert!(WorkspaceDocument::parse(yaml).is_err());
    }

    #[test]
    fn v1_conversion_preserves_effective_access_including_shadowed_roots() {
        let yaml = "schema_version: 1\nworkspace: {id: d5b90530-6041-47e3-a348-2bff3642d5fb, name: Team}\ndocuments:\n  roots:\n    - {path: docs, exclude: [docs/private]}\n    - {path: docs/private/public}\n  repositories:\n    - repository: {id: R_API, full_name: team/api}\n      roots: [{path: '.', exclude: [private]}]\n      custom_repo: preserved\ncustom_workspace: {keep: true}\n";
        let original = WorkspaceDocument::parse_for_editing(yaml).unwrap();
        let converted = original.to_v2_for_editing(&source()).unwrap();
        assert_eq!(original.config.schema_version, 1);
        assert_eq!(converted.config.schema_version, 2);
        assert_eq!(converted.config.extra, original.config.extra);
        let before = original.config.documents.resolved_repositories(&source());
        let after = &converted.config.documents.repositories;
        assert_eq!(after.len(), 2);
        for (old, new) in before.iter().zip(after) {
            assert_eq!(old.repository, new.repository);
            assert_eq!(old.extra, new.extra);
            for path in [
                "README.md",
                "docs/a.md",
                "docs/private/a.md",
                "docs/private/public/a.md",
                "docs/private-other/a.md",
                "private/a.md",
                "private-other/a.md",
            ] {
                assert_eq!(new.includes_path(path), old.includes_path(path), "{path}");
            }
        }
        assert!(!after[0].includes_path("docs/private/public/a.md"));
        assert_eq!(converted.to_v2_for_editing(&source()).unwrap(), converted);
        assert_eq!(
            WorkspaceDocument::parse_for_editing(&converted.to_yaml().unwrap()).unwrap(),
            converted
        );
    }

    #[test]
    fn conversion_refuses_unmappable_root_metadata_without_mutating_v1() {
        let original =
            WorkspaceDocument::parse(include_str!("fixtures/multi-document-workspace.yml"))
                .unwrap();
        let snapshot = original.clone();
        assert!(original.to_v2_for_editing(&source()).is_err());
        assert_eq!(original, snapshot);
    }
}
