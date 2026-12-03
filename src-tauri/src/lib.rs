pub mod auth;
pub mod automation;
pub mod build_info;
pub mod commands;
pub mod documents;
pub mod error;
pub mod github;
pub mod project_board;
pub mod realtime;
pub mod repository;
pub mod settings;
pub mod state;
pub mod workspace;

pub const APP_TITLE: &str = "OkHub";
const OFFICIAL_GITHUB_CLIENT_ID: &str = "Iv23liwme4YWGbzRMNxH";
const DEV_GITHUB_CLIENT_ID: &str = "Iv23liyngSBIJkAS6iqq";

fn default_github_client_id(is_dev: bool) -> &'static str {
    if is_dev {
        DEV_GITHUB_CLIENT_ID
    } else {
        OFFICIAL_GITHUB_CLIENT_ID
    }
}

pub(crate) fn github_client_id() -> String {
    let runtime = std::env::var("OKHUB_GITHUB_CLIENT_ID").ok();
    select_github_client_id(runtime.as_deref(), option_env!("OKHUB_GITHUB_CLIENT_ID"))
}

fn select_github_client_id(runtime: Option<&str>, compiled: Option<&str>) -> String {
    select_github_client_id_for_mode(runtime, compiled, cfg!(debug_assertions))
}

fn select_github_client_id_for_mode(
    runtime: Option<&str>,
    compiled: Option<&str>,
    is_dev: bool,
) -> String {
    runtime
        .and_then(non_empty_trimmed)
        .or_else(|| compiled.and_then(non_empty_trimmed))
        .unwrap_or_else(|| default_github_client_id(is_dev))
        .to_owned()
}

fn non_empty_trimmed(value: &str) -> Option<&str> {
    let value = value.trim();
    (!value.is_empty()).then_some(value)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .manage(realtime::chat_window_draft::ChatWindowDrafts::default())
        .setup(|app| {
            use tauri::Manager;

            if let Some(window) = app.get_webview_window("main") {
                window.set_title(&build_info::window_title())?;
            }

            let store = tauri_plugin_store::StoreBuilder::new(
                app,
                settings::store_adapter::SETTINGS_FILE_NAME,
            )
            .disable_auto_save()
            .build()?;
            let local_settings = settings::service::LocalSettingsService::new(
                settings::store_adapter::TauriLocalSettingsStore::new(store),
            );
            let document_cache_root = app.path().app_data_dir()?.join("document-search");
            let document_draft_root = app.path().app_data_dir()?.join("document-drafts");
            std::fs::create_dir_all(&document_cache_root)?;
            std::fs::create_dir_all(&document_draft_root)?;
            let credentials = auth::keyring_store::KeyringCredentialStore::new()
                .map_err(|_| std::io::Error::other("failed to initialize credential storage"))?;
            let auth_jobs = state::JobRegistry::default();
            let auth = auth::service::AuthService::new(
                github_client_id(),
                auth::reqwest_api::ReqwestDeviceFlowApi::new(),
                credentials,
                auth::ports::SystemClock,
                auth::ports::TokioDelay,
                commands::auth::LifecycleAuthEventSink::new(
                    commands::auth::TauriAuthEventSink::new(app.handle().clone()),
                    auth_jobs.clone(),
                ),
            );
            app.manage(settings::ai_terminal::AiTerminalRegistry::default());
            app.manage(
                state::AppServices::with_auth_jobs(local_settings, auth, auth_jobs)
                    .with_document_storage(
                        documents::runtime::DocumentRuntime::new(),
                        document_cache_root,
                        document_draft_root,
                    )
                    .with_realtime_sink(std::sync::Arc::new(
                        realtime::service::TauriRealtimeEventSink::new(app.handle().clone()),
                    )),
            );
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            build_info::get_build_info,
            commands::auth::get_auth_state,
            commands::auth::begin_github_auth,
            commands::auth::cancel_github_auth,
            commands::auth::logout_github,
            commands::workspace::list_github_repositories,
            commands::workspace::inspect_existing_clone,
            commands::workspace::clone_repository,
            commands::workspace::cancel_repository_clone,
            commands::workspace::inspect_workspace,
            commands::workspace::connect_workspace,
            commands::workspace::preview_workspace_initialization,
            commands::workspace::initialize_workspace,
            commands::workspace::get_current_workspace,
            commands::documents::start_document_session,
            commands::documents::stop_document_session,
            commands::documents::refresh_document_session,
            commands::documents::list_document_templates,
            commands::documents::validate_document_creation,
            commands::documents::create_document_draft,
            commands::documents::edit_existing_document_draft,
            commands::documents::duplicate_team_template,
            commands::documents::list_local_document_drafts,
            commands::documents::get_active_draft_recovery,
            commands::documents::switch_local_document_draft,
            commands::documents::close_local_document_draft,
            commands::documents::save_document_draft,
            commands::documents::search_documents,
            commands::documents::read_document,
            commands::documents::read_document_asset,
            commands::documents::open_document_window,
            commands::documents::read_standalone_document,
            commands::documents::read_standalone_document_asset,
            commands::documents::list_document_history,
            commands::documents::read_document_version,
            commands::documents::list_docs_pull_requests,
            commands::documents::get_docs_pull_request_detail,
            commands::documents::publish_document_draft,
            commands::documents::approve_and_merge_docs_pull_request,
            commands::docs_repository::prepare_docs_repository,
            commands::docs_repository::connect_project_docs_repository,
            commands::docs_repository::pull_docs_repository,
            commands::docs_repository::list_hub_workspaces,
            commands::docs_repository::set_active_hub_workspace,
            commands::docs_repository::create_standalone_docs_workspace,
            commands::docs_repository::create_project_workspace,
            commands::docs_repository::connect_workspace_docs_repository,
            commands::docs_repository::attach_project_to_workspace,
            commands::docs_repository::detach_project_from_workspace,
            commands::docs_repository::remove_hub_workspace,
            commands::workspace_management::preview_workspace_registration,
            commands::workspace_management::preview_workspace_source_replacement,
            commands::workspace_management::disconnect_registered_workspace,
            commands::workspace_management::resolve_workspace_registration_source,
            commands::workspace_management::confirm_workspace_registration,
            commands::workspace_management::cancel_workspace_registration,
            commands::workspace_management::list_managed_workspaces,
            commands::workspace_management::read_managed_workspace,
            commands::workspace_management::begin_workspace_edit,
            commands::workspace_preparation::prepare_registered_workspace,
            commands::workspace_management::prepare_workspace_change,
            commands::workspace_management::apply_workspace_change,
            commands::workspace_management::resolve_workspace_change,
            commands::workspace_management::list_pending_workspace_changes,
            commands::workspace_management::read_workspace_edit,
            commands::workspace_management::update_workspace_edit,
            commands::workspace_management::cancel_workspace_edit,
            commands::workspace_management::list_workspace_repository_folders,
            commands::workspace_management::list_workspace_project_candidates,
            commands::workspace_management::resolve_workspace_project_candidate,
            commands::code_repositories::list_workspace_code_repositories,
            commands::code_repositories::set_code_repository_local_path,
            commands::code_repositories::clear_code_repository_local_path,
            commands::code_repositories::read_code_repository_file,
            commands::project_board::get_project_board,
            commands::project_board::sync_project_board,
            commands::project_board::resolve_github_project,
            commands::project_board::link_github_project,
            commands::project_board::list_linked_projects,
            commands::project_board::set_active_github_project,
            commands::project_board::unlink_github_project,
            commands::project_board::list_github_projects,
            commands::project_board::list_project_writable_repositories,
            commands::project_board::get_project_board_issue_detail,
            commands::project_board::create_project_board_issues,
            commands::project_board::update_project_board_item,
            commands::project_board::get_workspace_team_assignees,
            commands::project_board::save_workspace_team_assignees,
            commands::project_board::assign_board_issue_to_self,
            commands::dashboard::get_personal_dashboard,
            settings::commands::get_display_density,
            settings::commands::set_display_density,
            settings::commands::get_dashboard_last_seen_at,
            settings::commands::mark_dashboard_seen,
            settings::commands::set_dashboard_notification_checked,
            settings::commands::get_ai_config,
            settings::commands::set_ai_config,
            settings::commands::detect_ai_tools,
            settings::commands::start_ai_terminal,
            settings::commands::write_ai_terminal,
            settings::commands::resize_ai_terminal,
            settings::commands::stop_ai_terminal,
            settings::commands::resolve_app_agents_md,
            settings::commands::resolve_agents_md,
            settings::commands::create_agents_md,
            settings::rule_editor::load_team_rules,
            settings::rule_editor::save_team_rules,
            settings::rule_editor::save_app_rules,
            commands::realtime::get_realtime_status,
            commands::realtime::set_realtime_hub_url,
            commands::realtime::reconnect_realtime_hub,
            commands::realtime::list_shared_workspaces,
            commands::realtime::publish_shared_workspace,
            commands::realtime::delete_shared_workspace,
            commands::realtime::list_realtime_notifications,
            commands::realtime::list_workspace_chat_messages,
            commands::realtime::send_workspace_chat_message,
            commands::realtime::mark_workspace_chat_read,
            commands::realtime::list_workspace_chat_unread_counts,
            commands::realtime::list_cached_workspace_chat_messages,
            commands::realtime::sync_workspace_chat_messages,
            commands::realtime::edit_workspace_chat_message,
            commands::realtime::delete_workspace_chat_message,
            commands::realtime::send_workspace_chat_typing,
            commands::realtime::list_realtime_presence,
            commands::realtime::list_workspace_chat_participants,
            commands::realtime::upload_workspace_chat_image,
            commands::realtime::realtime_upload_chat_file,
            commands::realtime::realtime_save_chat_file,
            commands::realtime::realtime_list_chat_reactions,
            commands::realtime::realtime_set_chat_reaction,
            commands::realtime::get_workspace_chat_image_data_url,
            commands::realtime::open_chat_window,
            commands::realtime::focus_chat_window,
            commands::realtime::abort_chat_window,
            commands::realtime::chat_window_draft,
            commands::realtime::set_chat_window_always_on_top,
        ])
        .run(tauri::generate_context!())
        .expect("failed to run OkHub");
}

#[cfg(test)]
mod tests {
    use super::{
        default_github_client_id, select_github_client_id, select_github_client_id_for_mode,
        APP_TITLE,
    };

    #[test]
    fn application_title_matches_product_name() {
        assert_eq!(APP_TITLE, "OkHub");
    }

    #[test]
    fn runtime_client_id_overrides_the_compiled_public_client_id() {
        assert_eq!(
            select_github_client_id(Some(" runtime-id "), Some("compiled-id")),
            "runtime-id"
        );
    }

    #[test]
    fn compiled_client_id_overrides_the_official_public_client_id() {
        assert_eq!(
            select_github_client_id(None, Some(" compiled-id ")),
            "compiled-id"
        );
    }

    #[test]
    fn blank_overrides_fall_back_to_the_official_public_client_id() {
        assert_eq!(
            select_github_client_id_for_mode(Some("  "), Some("\t"), false),
            "Iv23liwme4YWGbzRMNxH"
        );
        assert_eq!(
            select_github_client_id_for_mode(Some("  "), Some("\t"), true),
            "Iv23liyngSBIJkAS6iqq"
        );
    }

    #[test]
    fn official_repository_build_always_has_a_client_id() {
        assert!(!select_github_client_id(None, None).is_empty());
        assert_eq!(
            select_github_client_id_for_mode(None, None, false),
            "Iv23liwme4YWGbzRMNxH"
        );
        assert_eq!(
            select_github_client_id_for_mode(None, None, true),
            "Iv23liyngSBIJkAS6iqq"
        );
        assert_eq!(
            select_github_client_id(None, None),
            default_github_client_id(cfg!(debug_assertions))
        );
    }
}
