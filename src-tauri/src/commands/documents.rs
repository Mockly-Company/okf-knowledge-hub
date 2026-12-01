use std::future::Future;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tokio::sync::{broadcast, mpsc};
use tokio_util::sync::CancellationToken;
use uuid::{Uuid, Variant, Version};

use crate::commands::docs_repository::{app_data_dir, clone_matches};
use crate::documents::authoring::{
    load_document_templates, validate_document_target, DocumentTargetValidation,
    DocumentTemplateCatalog,
};
use crate::documents::contract::{
    DocumentAsset, DocumentCatalog, DocumentContent, DocumentEvent, HistoryCursor, HistoryPage,
    IndexStatus, SearchResult,
};
use crate::documents::drafts::{
    CreatedDocument, DraftSummary, RecoveredDocument, SaveDocumentResult,
};
use crate::documents::history::{DocumentHistory, DEFAULT_HISTORY_PAGE_LIMIT};
use crate::documents::reader::{
    extract_local_stylesheet_hrefs, normalize_portable_doc_path, sanitize_and_inline_html,
};
use crate::documents::runtime::{DocumentRuntime, DocumentRuntimeGeneration, DocumentWorkspace};
use crate::error::{AppError, CommandResult, ErrorCode, RecoveryAction};
use crate::github::model::{
    CreatePullRequestInput, DocsPullRequestSummary, PullRequestChangedFile,
};
use crate::repository::managed::managed_clone_dir;
use crate::settings::service::ConnectedDocumentWorkspace;
use crate::state::{
    AppServices, DocumentCommandSessionContext, DocumentCommandSessionRegistry,
    DocumentCommandWorkspaceContext, DocumentSessionListener,
};
use crate::workspace::service::{WorkspaceInspection, WorkspaceService};

pub const DOCUMENT_EVENT: &str = "okhub://documents/event";

pub(crate) trait DocumentEventEmitter: Send + Sync {
    fn emit(&self, event: DocumentEventEnvelope);
}

struct TauriDocumentEventEmitter {
    app: AppHandle,
}

impl TauriDocumentEventEmitter {
    fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl DocumentEventEmitter for TauriDocumentEventEmitter {
    fn emit(&self, event: DocumentEventEnvelope) {
        let _ = self.app.emit(DOCUMENT_EVENT, event);
    }
}

#[cfg(test)]
struct NoopDocumentEventEmitter;

#[cfg(test)]
impl DocumentEventEmitter for NoopDocumentEventEmitter {
    fn emit(&self, _event: DocumentEventEnvelope) {}
}

#[derive(Debug, Clone, Serialize)]
pub struct DocumentEventEnvelope {
    pub revision: u64,
    #[serde(flatten)]
    pub event: DocumentEvent,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DocumentSessionSnapshot {
    pub session_id: Uuid,
    pub revision: u64,
    pub workspace_id: Uuid,
    pub repository_full_name: String,
    pub branch: String,
    pub catalog: DocumentCatalog,
    pub index_status: IndexStatus,
    pub last_opened_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DocumentSearchResponse {
    pub session_id: Uuid,
    pub request_id: Uuid,
    pub items: Vec<SearchResult>,
}

#[cfg(test)]
pub(crate) async fn start_document_session_inner(
    services: &AppServices,
    request_id: Uuid,
) -> CommandResult<DocumentSessionSnapshot> {
    start_document_session_with_hook(
        services,
        request_id,
        Arc::new(NoopDocumentEventEmitter),
        || {},
    )
    .await
}

#[derive(Clone, Default)]
struct StartDocumentSessionTestBoundaries {
    #[cfg(test)]
    before_previous_listener_wait:
        Option<(Arc<tokio::sync::Semaphore>, Arc<tokio::sync::Semaphore>)>,
    #[cfg(test)]
    after_runtime_reservation: Option<(Arc<tokio::sync::Semaphore>, Arc<tokio::sync::Semaphore>)>,
}

#[cfg(test)]
async fn wait_for_start_boundary(
    boundary: &Option<(Arc<tokio::sync::Semaphore>, Arc<tokio::sync::Semaphore>)>,
) {
    if let Some((reached, release)) = boundary {
        reached.add_permits(1);
        release.acquire().await.unwrap().forget();
    }
}

struct DocumentStartCleanup {
    registry: DocumentCommandSessionRegistry,
    runtime: DocumentRuntime,
    context: Arc<DocumentCommandSessionContext>,
    previous_listener: Option<DocumentSessionListener>,
    previous_generation: Option<DocumentRuntimeGeneration>,
    listener: Option<DocumentSessionListener>,
    runtime_generation: Option<DocumentRuntimeGeneration>,
    armed: bool,
}

impl DocumentStartCleanup {
    fn new(services: &AppServices, context: Arc<DocumentCommandSessionContext>) -> Self {
        Self {
            registry: services.document_sessions.clone(),
            runtime: services.document_runtime.clone(),
            context,
            previous_listener: None,
            previous_generation: None,
            listener: None,
            runtime_generation: None,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for DocumentStartCleanup {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }

        let mut listeners = Vec::new();
        if let Some(active) = self.registry.remove_exact(&self.context) {
            let _ = self.runtime.stop_generation(active.runtime_generation);
            active.listener.cancel();
            listeners.push(active.listener);
        }
        for generation in [
            self.previous_generation.take(),
            self.runtime_generation.take(),
        ]
        .into_iter()
        .flatten()
        {
            let _ = self.runtime.stop_generation(generation);
        }
        for listener in [self.previous_listener.take(), self.listener.take()]
            .into_iter()
            .flatten()
        {
            listener.cancel();
            listeners.push(listener);
        }

        if !listeners.is_empty() {
            let _cleanup = tokio::spawn(async move {
                for listener in listeners {
                    listener.wait().await;
                }
            });
        }
    }
}

async fn start_document_session_with_hook<F>(
    services: &AppServices,
    request_id: Uuid,
    emitter: Arc<dyn DocumentEventEmitter>,
    before_result: F,
) -> CommandResult<DocumentSessionSnapshot>
where
    F: FnOnce(),
{
    start_document_session_impl(
        services,
        request_id,
        emitter,
        move || async move { before_result() },
        StartDocumentSessionTestBoundaries::default(),
    )
    .await
}

#[cfg(test)]
async fn start_document_session_with_boundaries<F>(
    services: &AppServices,
    request_id: Uuid,
    emitter: Arc<dyn DocumentEventEmitter>,
    before_result: F,
    boundaries: StartDocumentSessionTestBoundaries,
) -> CommandResult<DocumentSessionSnapshot>
where
    F: FnOnce(),
{
    start_document_session_impl(
        services,
        request_id,
        emitter,
        move || async move { before_result() },
        boundaries,
    )
    .await
}

#[cfg(test)]
async fn start_document_session_with_async_hook<F, Fut>(
    services: &AppServices,
    request_id: Uuid,
    emitter: Arc<dyn DocumentEventEmitter>,
    before_result: F,
) -> CommandResult<DocumentSessionSnapshot>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = ()>,
{
    start_document_session_impl(
        services,
        request_id,
        emitter,
        before_result,
        StartDocumentSessionTestBoundaries::default(),
    )
    .await
}

async fn start_document_session_impl<F, Fut>(
    services: &AppServices,
    request_id: Uuid,
    emitter: Arc<dyn DocumentEventEmitter>,
    before_result: F,
    _boundaries: StartDocumentSessionTestBoundaries,
) -> CommandResult<DocumentSessionSnapshot>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = ()>,
{
    validate_client_id(request_id, "문서 세션")?;
    let context = services
        .document_sessions
        .reserve_pending(request_id)
        .map_err(|_| document_session_conflict())?;
    let mut cleanup = DocumentStartCleanup::new(services, context.clone());

    let (workspace, branch, cache_key) = load_document_workspace(services).await?;
    let cache_directory = services
        .document_cache_root
        .join(workspace.workspace_id.to_string())
        .join(cache_key);
    let cache_path = cache_directory.join("search.sqlite3");
    run_blocking(move || {
        std::fs::create_dir_all(cache_directory).map_err(|_| document_index_unavailable())
    })
    .await?;

    let runtime_workspace = load_document_collection(services, &workspace, cache_path).await?;
    context
        .initialize(DocumentCommandWorkspaceContext {
            document_scope: runtime_workspace.clone(),
            workspace_id: workspace.workspace_id,
            repository_root: workspace.repository_root.clone(),
            document_roots: workspace.document_roots.clone(),
            repository_full_name: workspace.repository_full_name.clone(),
            branch,
        })
        .map_err(|_| document_session_conflict())?;

    {
        let _mutation = services.document_sessions.lock_mutation().await;
        if !services.document_sessions.is_pending(&context) {
            return Err(document_session_stale());
        }
        if let Some(previous) = services
            .document_sessions
            .take_active_for_pending(&context)
            .map_err(|_| document_session_stale())?
        {
            previous.listener.cancel();
            cleanup.previous_generation = Some(previous.runtime_generation);
            cleanup.previous_listener = Some(previous.listener);
            #[cfg(test)]
            wait_for_start_boundary(&_boundaries.before_previous_listener_wait).await;
            if let Some(listener) = cleanup.previous_listener.take() {
                listener.wait().await;
            }
            if let Some(generation) = cleanup.previous_generation.take() {
                let _ = services.document_runtime.stop_generation(generation);
            }
        }
    }

    let mut receiver = services.document_runtime.subscribe();
    let runtime_start = services
        .document_runtime
        .reserve_session(request_id)
        .await
        .map_err(sanitize_document_error)?;
    #[cfg(test)]
    wait_for_start_boundary(&_boundaries.after_runtime_reservation).await;
    let runtime_snapshot = services
        .document_runtime
        .finish_reserved_session(&runtime_start, runtime_workspace)
        .await
        .map_err(sanitize_document_error)?;
    let runtime_generation = runtime_start.complete();
    cleanup.runtime_generation = Some(runtime_generation);

    flush_document_events(
        &mut receiver,
        &context,
        emitter.as_ref(),
        &services.document_runtime,
        runtime_generation,
    );
    let listener_cancellation = CancellationToken::new();
    let listener_task = tokio::spawn(forward_document_events(
        receiver,
        context.clone(),
        emitter,
        listener_cancellation.clone(),
        services.document_runtime.clone(),
        runtime_generation,
    ));
    cleanup.listener = Some(DocumentSessionListener::new(
        listener_cancellation,
        listener_task,
    ));

    {
        let _mutation = services.document_sessions.lock_mutation().await;
        let listener = cleanup
            .listener
            .take()
            .expect("document listener prepared before activation");
        let runtime_generation = cleanup
            .runtime_generation
            .take()
            .expect("runtime generation prepared before activation");
        if let Err((listener, runtime_generation)) = services.document_sessions.activate_pending(
            context.clone(),
            listener,
            runtime_generation,
        ) {
            cleanup.listener = Some(listener);
            cleanup.runtime_generation = Some(runtime_generation);
            return Err(document_session_stale());
        }
    }

    before_result().await;
    let result = public_snapshot(runtime_snapshot, &context);
    cleanup.disarm();
    Ok(result)
}

#[tauri::command]
pub async fn start_document_session(
    state: State<'_, AppServices>,
    app: AppHandle,
    request_id: Uuid,
) -> CommandResult<DocumentSessionSnapshot> {
    let _access = state.acquire_authenticated_command().await?;
    start_document_session_with_hook(
        &state,
        request_id,
        Arc::new(TauriDocumentEventEmitter::new(app)),
        || {},
    )
    .await
}

pub(crate) async fn stop_document_session_inner(
    services: &AppServices,
    session_id: Uuid,
) -> CommandResult<()> {
    validate_client_id(session_id, "문서 세션")?;
    let _mutation = services.document_sessions.lock_mutation().await;
    // Stale configuration blocks reads, but must never prevent releasing a session.
    let context = services
        .document_sessions
        .active_context(session_id)
        .ok_or_else(document_session_stale)?;
    let active = services
        .document_sessions
        .take_if(&context)
        .ok_or_else(document_session_stale)?;
    active.listener.cancel();
    let result = services
        .document_runtime
        .stop_generation(active.runtime_generation)
        .map_err(map_active_session_error);
    active.listener.wait().await;
    result
}

#[tauri::command]
pub async fn stop_document_session(
    state: State<'_, AppServices>,
    session_id: Uuid,
) -> CommandResult<()> {
    stop_document_session_inner(&state, session_id).await
}

pub(crate) async fn refresh_document_session_inner(
    services: &AppServices,
    session_id: Uuid,
) -> CommandResult<()> {
    validate_client_id(session_id, "문서 세션")?;
    super::workspace_activation::refresh_registered_activation(services).await?;
    let _mutation = services.document_sessions.lock_mutation().await;
    let context = active_context(services, session_id)?;
    services
        .document_runtime
        .refresh(session_id)
        .await
        .map_err(map_active_session_error)?;
    ensure_active_context(services, &context)
}

#[tauri::command]
pub async fn refresh_document_session(
    state: State<'_, AppServices>,
    session_id: Uuid,
) -> CommandResult<()> {
    let _access = state.acquire_authenticated_command().await?;
    refresh_document_session_inner(&state, session_id).await
}

pub(crate) async fn list_document_templates_inner(
    services: &AppServices,
    session_id: Uuid,
) -> CommandResult<DocumentTemplateCatalog> {
    validate_client_id(session_id, "문서 세션")?;
    let context = active_context(services, session_id)?;
    let repository_root = context.workspace().repository_root.clone();
    let catalog = run_blocking(move || load_document_templates(&repository_root)).await;
    let _mutation = services.document_sessions.lock_mutation().await;
    ensure_active_context(services, &context)?;
    catalog.map_err(sanitize_document_error)
}

#[tauri::command]
pub async fn list_document_templates(
    state: State<'_, AppServices>,
    session_id: Uuid,
) -> CommandResult<DocumentTemplateCatalog> {
    with_local_draft_access(&state, list_document_templates_inner(&state, session_id)).await
}

pub(crate) async fn validate_document_creation_inner(
    services: &AppServices,
    session_id: Uuid,
    folder: String,
    file_name: String,
) -> CommandResult<DocumentTargetValidation> {
    validate_client_id(session_id, "문서 세션")?;
    require_primary_document_path(&folder)?;
    let context = active_context(services, session_id)?;
    reject_excluded_document_path(&context, &folder)?;
    let repository_root = context.workspace().repository_root.clone();
    let document_roots = context.workspace().document_roots.clone();
    let validation = run_blocking(move || {
        validate_document_target(&repository_root, &document_roots, &folder, &file_name)
    })
    .await;
    let _mutation = services.document_sessions.lock_mutation().await;
    ensure_active_context(services, &context)?;
    validation.map_err(sanitize_document_error)
}

#[tauri::command]
pub async fn validate_document_creation(
    state: State<'_, AppServices>,
    session_id: Uuid,
    folder: String,
    file_name: String,
) -> CommandResult<DocumentTargetValidation> {
    let _access = state.acquire_authenticated_command().await?;
    validate_document_creation_inner(&state, session_id, folder, file_name).await
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateDocumentDraftRequest {
    pub session_id: Uuid,
    pub request_id: Uuid,
    pub title: String,
    pub folder: String,
    pub file_name: String,
    pub template_id: String,
    pub separate_change: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CreateDocumentDraftResponse {
    pub request_id: Uuid,
    pub document: CreatedDocument,
}

pub(crate) async fn create_document_draft_inner(
    services: &AppServices,
    request: CreateDocumentDraftRequest,
    authenticated_author_login: &str,
) -> CommandResult<CreateDocumentDraftResponse> {
    validate_client_id(request.session_id, "문서 세션")?;
    require_primary_document_path(&request.folder)?;
    validate_client_id(request.request_id, "문서 생성 요청")?;
    let _mutation = services.document_sessions.lock_mutation().await;
    let context = active_context(services, request.session_id)?;
    reject_excluded_document_path(&context, &request.folder)?;
    let workspace_id = context.workspace().workspace_id;
    let template_root = context.workspace().repository_root.clone();
    let settings = services.local_settings.clone();
    let manager = scoped_document_drafts(services).await?;
    let request_for_work = request.clone();
    let author_login = authenticated_author_login.to_owned();
    let document = run_blocking(move || {
        let connected = settings.load_connected_document_workspace()?;
        if connected.workspace_id != workspace_id {
            return Err(document_session_stale());
        }
        let catalog = load_document_templates(&template_root)?;
        let template = catalog
            .templates
            .into_iter()
            .find(|template| template.id == request_for_work.template_id)
            .ok_or_else(|| document_path_invalid(&request_for_work.template_id))?;
        let active = manager.active_change(workspace_id)?;
        let created_change = request_for_work.separate_change || active.is_none();
        let change_id = if created_change {
            let change_id = Uuid::new_v4();
            manager.create_change(
                &connected.repository_root,
                workspace_id,
                &author_login,
                &request_for_work.title,
                change_id,
                connected.document_roots,
            )?;
            change_id
        } else {
            active.expect("checked above").change_id
        };
        let result = manager.add_document(
            workspace_id,
            change_id,
            &request_for_work.folder,
            &request_for_work.file_name,
            &request_for_work.title,
            &template,
            Uuid::new_v4(),
        );
        if result.is_err() && created_change {
            manager.discard_empty_change(workspace_id, change_id);
        }
        result
    })
    .await
    .map_err(sanitize_document_error)?;
    ensure_active_context(services, &context)?;
    Ok(CreateDocumentDraftResponse {
        request_id: request.request_id,
        document,
    })
}

#[tauri::command]
pub async fn create_document_draft(
    state: State<'_, AppServices>,
    request: CreateDocumentDraftRequest,
) -> CommandResult<CreateDocumentDraftResponse> {
    let _access = state.acquire_authenticated_command().await?;
    let author_login = state
        .auth
        .as_ref()
        .ok_or_else(github_unavailable)?
        .authenticated_principal()
        .await?
        .login;
    create_document_draft_inner(&state, request, &author_login).await
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditExistingDocumentDraftRequest {
    pub session_id: Uuid,
    pub request_id: Uuid,
    pub path: String,
    pub title: String,
}

pub(crate) async fn edit_existing_document_draft_inner(
    services: &AppServices,
    request: EditExistingDocumentDraftRequest,
    authenticated_author_login: &str,
) -> CommandResult<CreateDocumentDraftResponse> {
    validate_client_id(request.session_id, "문서 세션")?;
    require_primary_document_path(&request.path)?;
    validate_client_id(request.request_id, "기존 문서 편집 요청")?;
    let _mutation = services.document_sessions.lock_mutation().await;
    let context = active_context(services, request.session_id)?;
    reject_excluded_document_path(&context, &request.path)?;
    let workspace_id = context.workspace().workspace_id;
    let settings = services.local_settings.clone();
    let manager = scoped_document_drafts(services).await?;
    let request_for_work = request.clone();
    let author_login = authenticated_author_login.to_owned();
    let document = run_blocking(move || {
        let connected = settings.load_connected_document_workspace()?;
        if connected.workspace_id != workspace_id {
            return Err(document_session_stale());
        }
        let active = manager.active_change(workspace_id)?;
        let created_change = active.is_none();
        let change_id = if let Some(active) = active {
            active.change_id
        } else {
            let change_id = Uuid::new_v4();
            manager.create_change(
                &connected.repository_root,
                workspace_id,
                &author_login,
                &format!("{} 수정", request_for_work.title),
                change_id,
                connected.document_roots,
            )?;
            change_id
        };
        let result = manager.add_existing_document(
            workspace_id,
            change_id,
            &request_for_work.path,
            &request_for_work.title,
            Uuid::new_v4(),
        );
        if result.is_err() && created_change {
            manager.discard_empty_change(workspace_id, change_id);
        }
        result
    })
    .await
    .map_err(sanitize_document_error)?;
    ensure_active_context(services, &context)?;
    Ok(CreateDocumentDraftResponse {
        request_id: request.request_id,
        document,
    })
}

#[tauri::command]
pub async fn edit_existing_document_draft(
    state: State<'_, AppServices>,
    request: EditExistingDocumentDraftRequest,
) -> CommandResult<CreateDocumentDraftResponse> {
    let _access = state.acquire_authenticated_command().await?;
    let author_login = state
        .auth
        .as_ref()
        .ok_or_else(github_unavailable)?
        .authenticated_principal()
        .await?
        .login;
    edit_existing_document_draft_inner(&state, request, &author_login).await
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateTeamTemplateRequest {
    pub session_id: Uuid,
    pub request_id: Uuid,
    pub source_template_id: String,
    pub file_name: String,
    pub label: String,
    pub description: Option<String>,
    pub separate_change: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateTeamTemplateResponse {
    pub request_id: Uuid,
    pub path: String,
    pub draft: DraftSummary,
}

pub(crate) async fn duplicate_team_template_inner(
    services: &AppServices,
    request: DuplicateTeamTemplateRequest,
    authenticated_author_login: &str,
) -> CommandResult<DuplicateTeamTemplateResponse> {
    validate_client_id(request.session_id, "문서 세션")?;
    validate_client_id(request.request_id, "팀 템플릿 생성 요청")?;
    let _mutation = services.document_sessions.lock_mutation().await;
    let context = active_context(services, request.session_id)?;
    let workspace_id = context.workspace().workspace_id;
    let template_root = context.workspace().repository_root.clone();
    let settings = services.local_settings.clone();
    let manager = scoped_document_drafts(services).await?;
    let request_for_work = request.clone();
    let author_login = authenticated_author_login.to_owned();
    let (path, draft) = run_blocking(move || {
        let connected = settings.load_connected_document_workspace()?;
        if connected.workspace_id != workspace_id {
            return Err(document_session_stale());
        }
        let source = load_document_templates(&template_root)?
            .templates
            .into_iter()
            .find(|template| template.id == request_for_work.source_template_id)
            .ok_or_else(|| document_path_invalid(&request_for_work.source_template_id))?;
        let active = manager.active_change(workspace_id)?;
        let created_change = request_for_work.separate_change || active.is_none();
        let change_id = if created_change {
            let change_id = Uuid::new_v4();
            manager.create_change(
                &connected.repository_root,
                workspace_id,
                &author_login,
                &request_for_work.label,
                change_id,
                connected.document_roots,
            )?;
            change_id
        } else {
            active.expect("checked above").change_id
        };
        let path = match manager.add_team_template(
            workspace_id,
            change_id,
            &request_for_work.file_name,
            &request_for_work.label,
            request_for_work.description.as_deref(),
            &source,
        ) {
            Ok(path) => path,
            Err(error) => {
                if created_change {
                    manager.discard_empty_change(workspace_id, change_id);
                }
                return Err(error);
            }
        };
        let draft = manager
            .active_change(workspace_id)?
            .ok_or_else(document_session_stale)?;
        Ok((path, draft))
    })
    .await
    .map_err(sanitize_document_error)?;
    ensure_active_context(services, &context)?;
    Ok(DuplicateTeamTemplateResponse {
        request_id: request.request_id,
        path,
        draft,
    })
}

#[tauri::command]
pub async fn duplicate_team_template(
    state: State<'_, AppServices>,
    request: DuplicateTeamTemplateRequest,
) -> CommandResult<DuplicateTeamTemplateResponse> {
    let _access = state.acquire_authenticated_command().await?;
    let author_login = state
        .auth
        .as_ref()
        .ok_or_else(github_unavailable)?
        .authenticated_principal()
        .await?
        .login;
    duplicate_team_template_inner(&state, request, &author_login).await
}

fn github_unavailable() -> AppError {
    AppError::new(
        ErrorCode::GithubUnavailable,
        "GitHub 계정 정보를 확인할 수 없습니다.",
    )
    .with_recovery(RecoveryAction::Retry)
}

async fn scoped_document_drafts(
    services: &AppServices,
) -> CommandResult<crate::documents::drafts::DraftManager> {
    // Only internal unit-test commands run with no auth service.
    #[cfg(test)]
    if services.auth.is_none() {
        return Ok(services.document_drafts.clone());
    }
    let account = services
        .auth
        .as_ref()
        .ok_or_else(github_unavailable)?
        .authenticated_principal()
        .await?;
    Ok(services.document_drafts.for_account(account.id))
}

async fn with_local_draft_access<T>(
    services: &AppServices,
    operation: impl Future<Output = CommandResult<T>>,
) -> CommandResult<T> {
    let _access = services.acquire_local_document_command().await?;
    operation.await
}

pub(crate) async fn list_local_document_drafts_inner(
    services: &AppServices,
    session_id: Uuid,
) -> CommandResult<Vec<DraftSummary>> {
    validate_client_id(session_id, "문서 세션")?;
    let context = active_context(services, session_id)?;
    let workspace_id = context.workspace().workspace_id;
    let manager = scoped_document_drafts(services).await?;
    let drafts = run_blocking(move || manager.list_changes(workspace_id)).await?;
    ensure_active_context(services, &context)?;
    Ok(drafts)
}

#[tauri::command]
pub async fn list_local_document_drafts(
    state: State<'_, AppServices>,
    session_id: Uuid,
) -> CommandResult<Vec<DraftSummary>> {
    with_local_draft_access(&state, list_local_document_drafts_inner(&state, session_id)).await
}

pub(crate) async fn get_active_draft_recovery_inner(
    services: &AppServices,
    session_id: Uuid,
) -> CommandResult<Option<RecoveredDocument>> {
    validate_client_id(session_id, "문서 세션")?;
    let context = active_context(services, session_id)?;
    let workspace_id = context.workspace().workspace_id;
    let manager = scoped_document_drafts(services).await?;
    let recovery = run_blocking(move || manager.active_recovery(workspace_id)).await?;
    ensure_active_context(services, &context)?;
    Ok(recovery)
}

#[tauri::command]
pub async fn get_active_draft_recovery(
    state: State<'_, AppServices>,
    session_id: Uuid,
) -> CommandResult<Option<RecoveredDocument>> {
    with_local_draft_access(&state, get_active_draft_recovery_inner(&state, session_id)).await
}

pub(crate) async fn switch_local_document_draft_inner(
    services: &AppServices,
    session_id: Uuid,
    change_id: Option<Uuid>,
) -> CommandResult<Option<DraftSummary>> {
    validate_client_id(session_id, "문서 세션")?;
    let _mutation = services.document_sessions.lock_mutation().await;
    let context = active_context(services, session_id)?;
    let workspace_id = context.workspace().workspace_id;
    let manager = scoped_document_drafts(services).await?;
    run_blocking(move || match change_id {
        Some(change_id) => manager.switch_change(workspace_id, change_id).map(Some),
        None => manager.close_active(workspace_id).map(|_| None),
    })
    .await
    .map_err(sanitize_document_error)
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SwitchLocalDocumentDraftResponse {
    pub request_id: Uuid,
    pub draft: Option<DraftSummary>,
}

#[tauri::command]
pub async fn switch_local_document_draft(
    state: State<'_, AppServices>,
    session_id: Uuid,
    request_id: Uuid,
    change_id: Option<Uuid>,
) -> CommandResult<SwitchLocalDocumentDraftResponse> {
    let _access = state.acquire_authenticated_command().await?;
    validate_client_id(request_id, "Draft 전환 요청")?;
    let draft = switch_local_document_draft_inner(&state, session_id, change_id).await?;
    Ok(SwitchLocalDocumentDraftResponse { request_id, draft })
}

#[tauri::command]
pub async fn close_local_document_draft(
    state: State<'_, AppServices>,
    session_id: Uuid,
) -> CommandResult<()> {
    let _access = state.acquire_authenticated_command().await?;
    switch_local_document_draft_inner(&state, session_id, None)
        .await
        .map(|_| ())
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SaveDocumentDraftResponse {
    pub request_id: Uuid,
    pub result: SaveDocumentResult,
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn save_document_draft_inner(
    services: &AppServices,
    session_id: Uuid,
    request_id: Uuid,
    change_id: Uuid,
    document_id: Uuid,
    path: String,
    expected_hash: String,
    markdown: String,
) -> CommandResult<SaveDocumentDraftResponse> {
    validate_client_id(session_id, "문서 세션")?;
    require_primary_document_path(&path)?;
    validate_client_id(request_id, "문서 저장 요청")?;
    let _mutation = services.document_sessions.lock_mutation().await;
    let context = active_context(services, session_id)?;
    reject_excluded_document_path(&context, &path)?;
    let workspace_id = context.workspace().workspace_id;
    let manager = scoped_document_drafts(services).await?;
    let result = run_blocking(move || {
        manager.save_document(
            workspace_id,
            change_id,
            document_id,
            &path,
            &expected_hash,
            &markdown,
        )
    })
    .await
    .map_err(sanitize_document_error)?;
    ensure_active_context(services, &context)?;
    Ok(SaveDocumentDraftResponse { request_id, result })
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn save_document_draft(
    state: State<'_, AppServices>,
    session_id: Uuid,
    request_id: Uuid,
    change_id: Uuid,
    document_id: Uuid,
    path: String,
    expected_hash: String,
    markdown: String,
) -> CommandResult<SaveDocumentDraftResponse> {
    with_local_draft_access(
        &state,
        save_document_draft_inner(
            &state,
            session_id,
            request_id,
            change_id,
            document_id,
            path,
            expected_hash,
            markdown,
        ),
    )
    .await
}

pub(crate) async fn search_documents_inner(
    services: &AppServices,
    session_id: Uuid,
    request_id: Uuid,
    query: String,
    limit: usize,
) -> CommandResult<DocumentSearchResponse> {
    search_documents_with_completion_hook(services, session_id, request_id, query, limit, || {})
        .await
}

async fn search_documents_with_completion_hook<F>(
    services: &AppServices,
    session_id: Uuid,
    request_id: Uuid,
    query: String,
    limit: usize,
    before_publication: F,
) -> CommandResult<DocumentSearchResponse>
where
    F: FnOnce(),
{
    validate_client_id(session_id, "문서 세션")?;
    validate_client_id(request_id, "문서 검색 요청")?;
    let context = active_context(services, session_id)?;
    let response = services
        .document_runtime
        .search(session_id, &query, limit)
        .await;
    before_publication();
    let _mutation = services.document_sessions.lock_mutation().await;
    ensure_active_context(services, &context)?;
    let response = response.map_err(map_active_session_error)?;
    Ok(DocumentSearchResponse {
        session_id,
        request_id,
        items: response.items,
    })
}

#[tauri::command]
pub async fn search_documents(
    state: State<'_, AppServices>,
    session_id: Uuid,
    request_id: Uuid,
    query: String,
    limit: usize,
) -> CommandResult<DocumentSearchResponse> {
    let _access = state.acquire_authenticated_command().await?;
    search_documents_inner(&state, session_id, request_id, query, limit).await
}

pub(crate) async fn read_document_inner(
    services: &AppServices,
    session_id: Uuid,
    request_id: String,
    path: String,
) -> CommandResult<DocumentContent> {
    read_document_with_completion_hook(services, session_id, request_id, path, || {}).await
}

async fn read_document_with_completion_hook<F>(
    services: &AppServices,
    session_id: Uuid,
    request_id: String,
    path: String,
    before_publication: F,
) -> CommandResult<DocumentContent>
where
    F: FnOnce(),
{
    validate_client_id(session_id, "문서 세션")?;
    let (context, read_owner) = {
        let _mutation = services.document_sessions.lock_mutation().await;
        let context = active_context(services, session_id)?;
        let read_owner = context.register_document_read(request_id);
        (context, read_owner)
    };
    let resolved = context.workspace().document_scope.resolve_path(&path)?;
    let content = run_blocking(move || {
        let reader = resolved.reader()?;
        let mut content = reader.read_document(&resolved.path)?;
        let history = DocumentHistory::open(&resolved.repository_root)?;
        content.last_commit =
            history.latest_change(&content.summary.path, content.summary.document_id)?;
        Ok(resolved.qualify_content(content))
    })
    .await;

    before_publication();
    let _mutation = services.document_sessions.lock_mutation().await;
    ensure_active_context(services, &context)?;
    let content = content.map_err(sanitize_document_error)?;
    if context.document_read_is_latest(&read_owner) {
        let snapshot = services
            .document_runtime
            .snapshot(session_id)
            .map_err(map_active_session_error)?;
        if snapshot.last_opened_path.as_deref() != Some(path.as_str()) {
            services
                .document_runtime
                .set_open_document(session_id, &path)
                .map_err(map_active_session_error)?;
        }
    }
    Ok(content)
}

#[tauri::command]
pub async fn read_document(
    state: State<'_, AppServices>,
    session_id: Uuid,
    request_id: String,
    path: String,
) -> CommandResult<DocumentContent> {
    let _access = state.acquire_authenticated_command().await?;
    read_document_inner(&state, session_id, request_id, path).await
}

pub(crate) async fn read_document_asset_inner(
    services: &AppServices,
    session_id: Uuid,
    document_path: String,
    asset_path: String,
) -> CommandResult<DocumentAsset> {
    read_document_asset_with_completion_hook(services, session_id, document_path, asset_path, || {})
        .await
}

async fn read_document_asset_with_completion_hook<F>(
    services: &AppServices,
    session_id: Uuid,
    document_path: String,
    asset_path: String,
    before_publication: F,
) -> CommandResult<DocumentAsset>
where
    F: FnOnce(),
{
    validate_client_id(session_id, "문서 세션")?;
    let context = active_context(services, session_id)?;
    let resolved = context
        .workspace()
        .document_scope
        .resolve_path(&document_path)?;
    let preparation = require_current_document(services, session_id, &document_path)
        .and_then(|_| resolve_asset_path(&resolved.path, &asset_path));
    let asset = match preparation {
        Ok(resolved_asset_path) => {
            run_blocking(move || resolved.reader()?.read_asset(&resolved_asset_path)).await
        }
        Err(error) => Err(error),
    };
    before_publication();
    let _mutation = services.document_sessions.lock_mutation().await;
    ensure_active_context(services, &context)?;
    asset.map_err(sanitize_document_error)
}

#[tauri::command]
pub async fn read_document_asset(
    state: State<'_, AppServices>,
    session_id: Uuid,
    document_path: String,
    asset_path: String,
) -> CommandResult<DocumentAsset> {
    let _access = state.acquire_authenticated_command().await?;
    read_document_asset_inner(&state, session_id, document_path, asset_path).await
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StandaloneDocumentPayload {
    pub workspace_id: Uuid,
    pub workspace_title: String,
    pub repository_full_name: String,
    pub document: DocumentContent,
}

fn normalize_standalone_doc_path(raw_path: &str) -> Result<(String, Option<String>), AppError> {
    let clean = normalize_portable_doc_path(raw_path);
    if clean.is_empty() {
        return Err(document_path_invalid(raw_path));
    }
    let _validated = normalized_repository_path(Path::new(&clean))?;
    let lower = clean.to_ascii_lowercase();
    if lower.ends_with(".html") {
        let stem_len = clean.len() - 5;
        return Ok((
            format!("{}.md", &clean[..stem_len]),
            Some("html".to_owned()),
        ));
    }
    if lower.ends_with(".md") {
        return Ok((clean, None));
    }
    Err(document_path_invalid(raw_path))
}

fn resolve_registered_document_workspace(
    local_settings: &crate::settings::service::LocalSettingsService,
    app_data: &Path,
    requested_workspace_id: Option<Uuid>,
) -> CommandResult<(ConnectedDocumentWorkspace, String)> {
    use crate::settings::workspace_registry::RegistrationLookup;
    if let Some(id) = requested_workspace_id {
        match local_settings
            .workspace_registry()
            .lookup_id(&id.to_string())?
        {
            RegistrationLookup::Removed => return Err(document_session_stale()),
            RegistrationLookup::Registered(_)
                if local_settings
                    .workspace_registry()
                    .snapshot()?
                    .active_workspace_id
                    != Some(id) =>
            {
                return Err(AppError::new(
                    ErrorCode::WorkspaceMissing,
                    "먼저 해당 워크스페이스를 선택해 주세요.",
                ))
            }
            _ => {}
        }
    }
    let hubs = local_settings
        .load_hub_workspaces()?
        .into_iter()
        .map(|workspace| {
            local_settings
                .workspace_registry()
                .lookup_id(&workspace.id)
                .map(|lookup| (workspace, lookup))
        })
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .filter_map(|(workspace, lookup)| {
            matches!(lookup, RegistrationLookup::Unregistered).then_some(workspace)
        })
        .collect::<Vec<_>>();
    if let Ok(connected) = local_settings.load_connected_document_workspace() {
        if requested_workspace_id.is_none()
            || requested_workspace_id == Some(connected.workspace_id)
        {
            let title = hubs
                .iter()
                .find(|ws| {
                    ws.docs_repository.as_ref().is_some_and(|repo| {
                        repo.full_name
                            .eq_ignore_ascii_case(&connected.repository_full_name)
                    })
                })
                .map(|ws| ws.title.clone())
                .unwrap_or_else(|| connected.repository_full_name.clone());
            return Ok((connected, title));
        }
    }

    if let Some(target_id) = requested_workspace_id {
        for ws in hubs {
            let Some(repo) = ws.docs_repository.as_ref() else {
                continue;
            };
            let Ok(dir) = managed_clone_dir(app_data, &repo.full_name) else {
                continue;
            };
            if !clone_matches(&dir, &repo.full_name) {
                continue;
            }
            match WorkspaceService::inspect(&dir) {
                Ok(WorkspaceInspection::Ready { summary }) if summary.id == target_id => {
                    return Ok((
                        ConnectedDocumentWorkspace {
                            repository_root: dir,
                            workspace_id: summary.id,
                            document_roots: summary.document_roots,
                            repository_full_name: repo.full_name.clone(),
                        },
                        ws.title,
                    ));
                }
                Ok(
                    WorkspaceInspection::InitializationRequired
                    | WorkspaceInspection::Invalid { .. },
                ) => {
                    let non_okf_id =
                        Uuid::new_v5(&Uuid::NAMESPACE_URL, repo.repository_id.as_bytes());
                    if non_okf_id == target_id {
                        return Ok((
                            ConnectedDocumentWorkspace {
                                repository_root: dir,
                                workspace_id: non_okf_id,
                                document_roots: vec![".".to_owned()],
                                repository_full_name: repo.full_name.clone(),
                            },
                            ws.title,
                        ));
                    }
                }
                _ => {}
            }
        }
    }

    Err(AppError::new(
        ErrorCode::WorkspaceMissing,
        "요청한 문서 워크스페이스를 찾을 수 없습니다.",
    )
    .with_recovery(RecoveryAction::Retry))
}

pub(crate) async fn read_standalone_document_inner(
    services: &AppServices,
    app_data: &Path,
    workspace_id: Option<Uuid>,
    path: String,
) -> CommandResult<StandaloneDocumentPayload> {
    let (normalized_path, _) = normalize_standalone_doc_path(&path)?;
    super::workspace_activation::refresh_registered_activation(services).await?;
    let local_settings = services.local_settings.clone();
    let app_data = app_data.to_path_buf();
    let (connected, workspace_title) = run_blocking(move || {
        resolve_registered_document_workspace(&local_settings, &app_data, workspace_id)
    })
    .await?;
    let collection = load_standalone_document_collection(services, &connected).await?;
    run_blocking(move || {
        collection.ensure_current_configuration()?;
        let resolved = collection.resolve_path(&normalized_path)?;
        let mut document = resolved.reader()?.read_document(&resolved.path)?;
        let history = DocumentHistory::open(&resolved.repository_root)?;
        document.last_commit =
            history.latest_change(&document.summary.path, document.summary.document_id)?;
        collection.ensure_current_configuration()?;
        let repository_full_name = resolved
            .prefix
            .strip_prefix("repo:")
            .and_then(|prefix| prefix.strip_suffix('/'))
            .unwrap_or(&connected.repository_full_name)
            .to_owned();
        Ok(StandaloneDocumentPayload {
            workspace_id: connected.workspace_id,
            workspace_title,
            repository_full_name,
            document: resolved.qualify_content(document),
        })
    })
    .await
    .map_err(sanitize_document_error)
}

pub(crate) async fn read_standalone_document_asset_inner(
    services: &AppServices,
    app_data: &Path,
    workspace_id: Option<Uuid>,
    document_path: String,
    asset_path: String,
) -> CommandResult<DocumentAsset> {
    let (normalized_doc, _) = normalize_standalone_doc_path(&document_path)?;
    super::workspace_activation::refresh_registered_activation(services).await?;
    let local_settings = services.local_settings.clone();
    let app_data = app_data.to_path_buf();
    let (connected, _) = run_blocking(move || {
        resolve_registered_document_workspace(&local_settings, &app_data, workspace_id)
    })
    .await?;
    let collection = load_standalone_document_collection(services, &connected).await?;
    run_blocking(move || {
        collection.ensure_current_configuration()?;
        let resolved = collection.resolve_path(&normalized_doc)?;
        let reader = resolved.reader()?;
        reader.read_document(&resolved.path)?;
        let resolved_asset_path = resolve_asset_path(&resolved.path, &asset_path)?;
        let asset = reader.read_asset(&resolved_asset_path)?;
        collection.ensure_current_configuration()?;
        Ok(asset)
    })
    .await
    .map_err(sanitize_document_error)
}

async fn load_standalone_document_collection(
    services: &AppServices,
    connected: &ConnectedDocumentWorkspace,
) -> CommandResult<DocumentWorkspace> {
    let cache_path = services.document_cache_root.join("standalone.sqlite3");
    if connected
        .repository_root
        .join(".okf/workspace.yml")
        .exists()
        || services
            .local_settings
            .workspace_registry()
            .snapshot()?
            .active_workspace_id
            .is_some()
    {
        return load_document_collection(services, connected, cache_path).await;
    }
    // Preserve ordinary repository viewing when no shared definition exists.
    // Invalid existing definitions never fall back to an unrestricted scope.
    Ok(DocumentWorkspace {
        scope_policy: None,
        workspace_id: connected.workspace_id,
        repository_root: connected.repository_root.clone(),
        document_roots: connected.document_roots.clone(),
        excluded_paths: Vec::new(),
        additional_repositories: Vec::new(),
        cache_path,
        source_config: None,
        registered_guard: None,
    })
}

fn doc_viewer_window_label(workspace_id: Uuid, normalized_path: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(workspace_id.as_bytes());
    hasher.update(normalized_path.to_ascii_lowercase().as_bytes());
    let digest = hasher.finalize();
    // 128 bits: a reused label must never point at another document's window.
    let suffix: String = digest[..16]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("doc-viewer-{suffix}")
}

/// Event the standalone document page (`StandaloneDocumentWindowPage`) listens for when an
/// already-open `doc-viewer-*` window is reused.
const DOC_WINDOW_NAVIGATE_EVENT: &str = "okhub:doc-window-navigate";

fn doc_viewer_navigate_script(normalized_path: &str, view: Option<&str>) -> String {
    // serde_json escapes quotes/backslashes; escaping `<` additionally keeps the literal inert
    // even if the script were ever embedded in markup.
    let detail = serde_json::json!({ "path": normalized_path, "view": view })
        .to_string()
        .replace('<', "\\u003c");
    format!(
        "window.dispatchEvent(new CustomEvent({}, {{ detail: {detail} }}))",
        serde_json::Value::from(DOC_WINDOW_NAVIGATE_EVENT)
    )
}

#[tauri::command]
pub async fn open_document_window(
    app: AppHandle,
    state: State<'_, AppServices>,
    path: String,
    view_mode: Option<String>,
    title: Option<String>,
    workspace_id: Option<Uuid>,
) -> CommandResult<()> {
    let _access = state.acquire_authenticated_command().await?;
    let app_data = app_data_dir(&app)?;
    let (normalized_path, inferred_view) = normalize_standalone_doc_path(&path)?;
    let local_settings = state.local_settings.clone();
    let (connected, _) = run_blocking(move || {
        resolve_registered_document_workspace(&local_settings, &app_data, workspace_id)
    })
    .await?;

    let label = doc_viewer_window_label(connected.workspace_id, &normalized_path);

    let resolved_view = view_mode
        .as_deref()
        .map(str::trim)
        .filter(|view| *view == "html" || *view == "markdown")
        .map(str::to_owned)
        .or(inferred_view);

    if let Some(existing) = app.get_webview_window(&label) {
        // The window may have navigated elsewhere or be showing the other view; ask its page to
        // return to the requested document/view without resetting its in-window history.
        let _ = existing.eval(doc_viewer_navigate_script(
            &normalized_path,
            resolved_view.as_deref(),
        ));
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }

    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    serializer.append_pair("workspaceId", &connected.workspace_id.to_string());
    serializer.append_pair("doc", &normalized_path);
    if let Some(view) = resolved_view.as_deref() {
        serializer.append_pair("view", view);
    }
    let route = format!("index.html#/doc-window?{}", serializer.finish());
    let window_title = title
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(|text| format!("{text} — OkHub Docs"))
        .unwrap_or_else(|| format!("{normalized_path} — OkHub Docs"));

    WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(PathBuf::from(route)))
        .title(&window_title)
        .inner_size(1080.0, 820.0)
        .min_inner_size(680.0, 480.0)
        .build()
        .map_err(|error| {
            AppError::new(
                ErrorCode::LocalSettingsUnavailable,
                "새 문서 창을 열지 못했습니다.",
            )
            .with_detail("reason", error.to_string())
        })?;

    Ok(())
}

/// Standalone document read for `doc-viewer-*` windows.
/// Because `build.rs` calls `tauri_build::build()` without `AppManifest::commands`,
/// Tauri v2 leaves `has_app_acl == false`, so local `WebviewUrl::App` windows matched by
/// `capabilities/doc-viewer.json` can invoke top-level `#[tauri::command]` handlers without
/// phantom `"documents:allow-*"` permission entries (which fail ACL schema resolution).
#[tauri::command]
pub async fn read_standalone_document(
    app: AppHandle,
    state: State<'_, AppServices>,
    workspace_id: Option<Uuid>,
    path: String,
) -> CommandResult<StandaloneDocumentPayload> {
    let _access = state.acquire_authenticated_command().await?;
    let app_data = app_data_dir(&app)?;
    read_standalone_document_inner(&state, &app_data, workspace_id, path).await
}

#[tauri::command]
pub async fn read_standalone_document_asset(
    app: AppHandle,
    state: State<'_, AppServices>,
    workspace_id: Option<Uuid>,
    document_path: String,
    asset_path: String,
) -> CommandResult<DocumentAsset> {
    let _access = state.acquire_authenticated_command().await?;
    let app_data = app_data_dir(&app)?;
    read_standalone_document_asset_inner(&state, &app_data, workspace_id, document_path, asset_path)
        .await
}

pub(crate) async fn list_document_history_inner(
    services: &AppServices,
    session_id: Uuid,
    path: String,
    cursor: Option<HistoryCursor>,
) -> CommandResult<HistoryPage> {
    list_document_history_with_completion_hook(services, session_id, path, cursor, || {}).await
}

async fn list_document_history_with_completion_hook<F>(
    services: &AppServices,
    session_id: Uuid,
    path: String,
    cursor: Option<HistoryCursor>,
    before_publication: F,
) -> CommandResult<HistoryPage>
where
    F: FnOnce(),
{
    validate_client_id(session_id, "문서 세션")?;
    let context = active_context(services, session_id)?;
    let resolved = context.workspace().document_scope.resolve_path(&path)?;
    let document_id = require_current_document(services, session_id, &path);
    let page = match document_id {
        Ok(document_id) => {
            run_blocking(move || {
                let cursor = cursor.map(|mut cursor| {
                    cursor.tracked_path = cursor
                        .tracked_path
                        .strip_prefix(&resolved.prefix)
                        .unwrap_or(&cursor.tracked_path)
                        .to_owned();
                    cursor
                });
                let mut page = DocumentHistory::open(&resolved.repository_root)?.history_page(
                    &resolved.path,
                    document_id,
                    cursor,
                    DEFAULT_HISTORY_PAGE_LIMIT,
                )?;
                page.items
                    .retain(|item| !resolved.excludes(&item.path_at_commit));
                if page
                    .next_cursor
                    .as_ref()
                    .is_some_and(|cursor| resolved.excludes(&cursor.tracked_path))
                {
                    page.next_cursor = None;
                }
                for item in &mut page.items {
                    item.path_at_commit = format!("{}{}", resolved.prefix, item.path_at_commit);
                }
                if let Some(cursor) = page.next_cursor.as_mut() {
                    cursor.tracked_path = format!("{}{}", resolved.prefix, cursor.tracked_path);
                }
                Ok(page)
            })
            .await
        }
        Err(error) => Err(error),
    };
    before_publication();
    let _mutation = services.document_sessions.lock_mutation().await;
    ensure_active_context(services, &context)?;
    let page = page.map_err(sanitize_document_error)?;
    context.issue_versions(
        page.items
            .iter()
            .map(|item| (item.commit_oid.as_str(), item.path_at_commit.as_str())),
    );
    Ok(page)
}

#[tauri::command]
pub async fn list_document_history(
    state: State<'_, AppServices>,
    session_id: Uuid,
    path: String,
    cursor: Option<HistoryCursor>,
) -> CommandResult<HistoryPage> {
    let _access = state.acquire_authenticated_command().await?;
    list_document_history_inner(&state, session_id, path, cursor).await
}

pub(crate) async fn read_document_version_inner(
    services: &AppServices,
    session_id: Uuid,
    request_id: String,
    commit_oid: String,
    path_at_commit: String,
) -> CommandResult<DocumentContent> {
    read_document_version_with_completion_hook(
        services,
        session_id,
        request_id,
        commit_oid,
        path_at_commit,
        || {},
    )
    .await
}

async fn read_document_version_with_completion_hook<F>(
    services: &AppServices,
    session_id: Uuid,
    request_id: String,
    commit_oid: String,
    path_at_commit: String,
    before_publication: F,
) -> CommandResult<DocumentContent>
where
    F: FnOnce(),
{
    validate_client_id(session_id, "문서 세션")?;
    let context = {
        let _mutation = services.document_sessions.lock_mutation().await;
        let context = active_context(services, session_id)?;
        context.register_document_read(request_id);
        context
    };
    let resolved = context
        .workspace()
        .document_scope
        .resolve_path(&path_at_commit)?;
    let authorized = context.version_was_issued(&commit_oid, &path_at_commit);
    let content = if authorized && !resolved.excludes(&resolved.path) {
        run_blocking(move || {
            let content = DocumentHistory::open(&resolved.repository_root)?
                .read_version(&commit_oid, &resolved.path)?;
            Ok(resolved.qualify_content(content))
        })
        .await
    } else {
        Err(document_history_not_issued())
    };
    before_publication();
    let _mutation = services.document_sessions.lock_mutation().await;
    ensure_active_context(services, &context)?;
    content.map_err(sanitize_document_error)
}

#[tauri::command]
pub async fn read_document_version(
    state: State<'_, AppServices>,
    session_id: Uuid,
    request_id: String,
    commit_oid: String,
    path_at_commit: String,
) -> CommandResult<DocumentContent> {
    let _access = state.acquire_authenticated_command().await?;
    read_document_version_inner(&state, session_id, request_id, commit_oid, path_at_commit).await
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlanningPrDocumentChange {
    pub path: String,
    pub title: String,
    pub status: String,
    pub base_markdown: Option<String>,
    pub head_markdown: Option<String>,
    pub companion_html: Option<String>,
    pub has_companion_html: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DocsPullRequestDetail {
    pub pull_request: DocsPullRequestSummary,
    pub viewer_login: String,
    pub documents: Vec<PlanningPrDocumentChange>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishDocumentDraftRequest {
    pub session_id: Uuid,
    pub intent: String,
    pub message: String,
    #[serde(default)]
    pub review_note: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PublishDocumentDraftResponse {
    pub intent: String,
    pub pull_request: DocsPullRequestSummary,
    pub merged: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ApproveAndMergeDocsPrResponse {
    pub number: u64,
    pub merged: bool,
    pub merge_sha: Option<String>,
    pub review_submitted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct GroupedPrDocTarget {
    pub md_path: String,
    pub html_path: Option<String>,
    pub status: String,
}

fn is_auxiliary_pr_doc(path: &str) -> bool {
    let norm = crate::documents::reader::normalize_portable_doc_path(path);
    let file_name = norm.rsplit('/').next().unwrap_or(&norm);
    crate::documents::reader::is_reserved_markdown_path(&norm, file_name)
        || crate::documents::reader::is_reserved_html_path(&norm, file_name)
}

pub(crate) fn group_planning_pr_document_targets(
    files: &[PullRequestChangedFile],
) -> Vec<GroupedPrDocTarget> {
    let mut targets: Vec<GroupedPrDocTarget> = Vec::new();
    for file in files {
        let norm_path = crate::documents::reader::normalize_portable_doc_path(&file.filename);
        if let Some((stem, ext)) = norm_path.rsplit_once('.') {
            if ext.eq_ignore_ascii_case("md") {
                let is_aux = is_auxiliary_pr_doc(&norm_path);
                let companion = (!is_aux).then(|| format!("{stem}.html"));
                if let Some(existing) = targets
                    .iter_mut()
                    .find(|t| t.md_path.eq_ignore_ascii_case(&norm_path))
                {
                    existing.md_path = norm_path;
                    existing.status = file.status.clone();
                    existing.html_path = if is_aux {
                        None
                    } else {
                        existing.html_path.take().or(companion)
                    };
                } else {
                    targets.push(GroupedPrDocTarget {
                        md_path: norm_path,
                        html_path: companion,
                        status: file.status.clone(),
                    });
                }
            } else if ext.eq_ignore_ascii_case("html") {
                // `.okf/` 하위 HTML 파일(예: `.okf/templates/human-view.html`)은 문서가 아닌
                // 내부 스캐폴딩 템플릿 자산이므로 그룹 목록에서 제외한다.
                if crate::documents::reader::is_okf_path(&norm_path) {
                    continue;
                }
                let paired_md = format!("{stem}.md");
                if is_auxiliary_pr_doc(&norm_path) {
                    // `docs/index.html`, `AGENTS.html` 등 예약 보조 `.html` 단독 변경 PR이
                    // 문서 목록에서 통째로 누락되지 않도록 동반 HTML 없이(`html_path: None`) `md_path` 폴백을 남긴다(S17).
                    if !targets
                        .iter()
                        .any(|t| t.md_path.eq_ignore_ascii_case(&paired_md))
                    {
                        targets.push(GroupedPrDocTarget {
                            md_path: paired_md,
                            html_path: None,
                            status: file.status.clone(),
                        });
                    }
                    continue;
                }
                if let Some(existing) = targets
                    .iter_mut()
                    .find(|t| t.md_path.eq_ignore_ascii_case(&paired_md))
                {
                    existing.html_path = Some(norm_path);
                } else {
                    targets.push(GroupedPrDocTarget {
                        md_path: paired_md,
                        html_path: Some(norm_path),
                        status: file.status.clone(),
                    });
                }
            }
        }
    }
    targets.sort_by(|a, b| {
        is_auxiliary_pr_doc(&a.md_path)
            .cmp(&is_auxiliary_pr_doc(&b.md_path))
            .then_with(|| a.md_path.to_lowercase().cmp(&b.md_path.to_lowercase()))
            .then_with(|| a.md_path.cmp(&b.md_path))
    });
    targets
}

fn extract_markdown_title(markdown: Option<&str>, fallback_path: &str) -> String {
    if let Some(md) = markdown {
        let parsed = crate::documents::frontmatter::parse_document(
            md,
            Path::new(fallback_path)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(fallback_path),
        );
        if !parsed.title.trim().is_empty() {
            return parsed.title;
        }
    }
    Path::new(fallback_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(fallback_path)
        .to_owned()
}

#[tauri::command]
pub async fn list_docs_pull_requests(
    state: State<'_, AppServices>,
    session_id: Uuid,
) -> CommandResult<Vec<DocsPullRequestSummary>> {
    let _access = state.acquire_authenticated_command().await?;
    validate_client_id(session_id, "문서 세션")?;
    let context = active_context(&state, session_id)?;
    let repository_full_name = context.workspace().repository_full_name.clone();
    let github = state.github.as_ref().ok_or_else(github_unavailable)?;
    github.list_open_pull_requests(&repository_full_name).await
}

#[tauri::command]
pub async fn get_docs_pull_request_detail(
    state: State<'_, AppServices>,
    session_id: Uuid,
    number: u64,
) -> CommandResult<DocsPullRequestDetail> {
    let _access = state.acquire_authenticated_command().await?;
    validate_client_id(session_id, "문서 세션")?;
    let context = active_context(&state, session_id)?;
    let repository_full_name = context.workspace().repository_full_name.clone();
    let github = state.github.as_ref().ok_or_else(github_unavailable)?;
    let viewer_login = state
        .auth
        .as_ref()
        .ok_or_else(github_unavailable)?
        .authenticated_principal()
        .await?
        .login;
    let pull_request = github
        .get_pull_request(&repository_full_name, number)
        .await?;
    let files = github
        .list_pull_request_files(&repository_full_name, number)
        .await?;
    let documents = read_planning_pr_documents(
        github,
        &repository_full_name,
        &context.workspace().document_scope,
        &pull_request.base_sha,
        &pull_request.head_sha,
        &files,
    )
    .await?;
    ensure_active_context(&state, &context)?;
    Ok(DocsPullRequestDetail {
        pull_request,
        viewer_login,
        documents,
    })
}

/// Remote PR additions need not exist locally. Authorize against the configured
/// logical primary scope, never canonicalize a local candidate to decide access.
fn allows_primary_remote_document_path(scope: &DocumentWorkspace, path: &str) -> bool {
    if let Some(policy) = &scope.scope_policy {
        return policy.allows_path(path);
    }
    use crate::workspace::model::document_scopes::{normalized_path, within};
    let Some(path) = normalized_path(path).filter(|path| path != ".") else {
        return false;
    };
    let included = scope
        .document_roots
        .iter()
        .any(|root| normalized_path(root).is_some_and(|root| within(&path, &root)));
    included
        && !scope.excluded_paths.iter().any(|excluded| {
            normalized_path(excluded).is_none_or(|excluded| within(&path, &excluded))
        })
}

async fn read_planning_pr_documents(
    github: &crate::github::GithubService,
    repository_full_name: &str,
    scope: &DocumentWorkspace,
    base_sha: &str,
    head_sha: &str,
    files: &[PullRequestChangedFile],
) -> CommandResult<Vec<PlanningPrDocumentChange>> {
    let targets = group_planning_pr_document_targets(files);

    let mut css_cache: std::collections::HashMap<String, Option<String>> =
        std::collections::HashMap::new();
    let mut documents = Vec::with_capacity(targets.len());

    for target in targets {
        if !allows_primary_remote_document_path(scope, &target.md_path) {
            continue;
        }
        let base_markdown = if target.status == "added" {
            None
        } else {
            github
                .read_repository_text_file_at_ref(repository_full_name, &target.md_path, base_sha)
                .await?
        };
        let head_markdown = if target.status == "removed" {
            None
        } else {
            github
                .read_repository_text_file_at_ref(repository_full_name, &target.md_path, head_sha)
                .await?
        };
        let companion_html = if target.status == "removed" {
            None
        } else if let Some(html_path) = target
            .html_path
            .as_ref()
            .filter(|path| allows_primary_remote_document_path(scope, path))
        {
            let raw_html = github
                .read_repository_text_file_at_ref(repository_full_name, html_path, head_sha)
                .await?;
            if let Some(raw_html) = raw_html {
                for href in extract_local_stylesheet_hrefs(&raw_html) {
                    if let Ok(resolved_css) = resolve_asset_path(html_path, &href) {
                        if !allows_primary_remote_document_path(scope, &resolved_css) {
                            continue;
                        }
                        if let std::collections::hash_map::Entry::Vacant(entry) =
                            css_cache.entry(resolved_css)
                        {
                            let css = github
                                .read_repository_text_file_at_ref(
                                    repository_full_name,
                                    entry.key(),
                                    head_sha,
                                )
                                .await
                                .ok()
                                .flatten();
                            entry.insert(css);
                        }
                    }
                }
                Some(sanitize_and_inline_html(&raw_html, |clean_href| {
                    let resolved = match resolve_asset_path(html_path, clean_href) {
                        Ok(path) if allows_primary_remote_document_path(scope, &path) => path,
                        // An empty replacement removes the denied link instead
                        // of leaving a stylesheet URL in the rendered preview.
                        _ => return Some(String::new()),
                    };
                    css_cache.get(&resolved).and_then(|v| v.clone())
                }))
            } else {
                None
            }
        } else {
            None
        };
        let title = extract_markdown_title(
            head_markdown.as_deref().or(base_markdown.as_deref()),
            &target.md_path,
        );
        let has_companion_html = companion_html.is_some();
        documents.push(PlanningPrDocumentChange {
            path: target.md_path,
            title,
            status: target.status,
            base_markdown,
            head_markdown,
            companion_html,
            has_companion_html,
        });
    }

    Ok(documents)
}

#[tauri::command]
pub async fn publish_document_draft(
    state: State<'_, AppServices>,
    request: PublishDocumentDraftRequest,
) -> CommandResult<PublishDocumentDraftResponse> {
    if request.intent != "review" && request.intent != "publish" {
        return Err(AppError::new(
            ErrorCode::DocumentPathInvalid,
            "지원하지 않는 발행 방식입니다.",
        ));
    }
    let _access = state.acquire_authenticated_command().await?;
    validate_client_id(request.session_id, "문서 세션")?;
    let context = active_context(&state, request.session_id)?;
    let workspace_id = context.workspace().workspace_id;
    let repository_full_name = context.workspace().repository_full_name.clone();
    let auth = state.auth.clone().ok_or_else(github_unavailable)?;
    let github = state.github.clone().ok_or_else(github_unavailable)?;
    let principal = auth.authenticated_principal().await?;
    let push_token = auth.valid_access_token().await?;

    let manager = state.document_drafts.for_account(principal.id);
    let repository_git = state.repository_git.clone();
    let message = request.message.trim().to_owned();
    let remote_url = format!("https://github.com/{repository_full_name}.git");
    let login = principal.login.clone();
    let user_id = principal.id;

    let (draft, source_root, base_branch) = run_blocking(move || {
        let (draft, source_root, _commit_oid) =
            manager.commit_active_change(workspace_id, &login, user_id, &message)?;
        let snapshot = repository_git.inspect(&source_root)?;
        let base_branch = snapshot
            .default_branch
            .filter(|b| !b.trim().is_empty())
            .unwrap_or_else(|| "main".to_owned());
        repository_git.push_branch(&source_root, &draft.branch, &remote_url, push_token)?;
        Ok((draft, source_root, base_branch))
    })
    .await?;

    let pr_body = if request.review_note.trim().is_empty() {
        format!("OkHub 문서 변경 요청 (`{}`)", draft.branch)
    } else {
        request.review_note.trim().to_owned()
    };

    let pull_request = github
        .create_pull_request(&CreatePullRequestInput {
            repository_full_name: repository_full_name.clone(),
            head: draft.branch.clone(),
            base: base_branch,
            title: request.message.trim().to_owned(),
            body: pr_body,
            draft: false,
        })
        .await?;

    if request.intent == "publish" {
        let _ = github
            .squash_merge_pull_request(
                &repository_full_name,
                pull_request.number,
                Some(&format!(
                    "{} (#{})",
                    pull_request.title, pull_request.number
                )),
                Some(&pull_request.head_sha),
            )
            .await?;

        let pull_token = auth.valid_access_token().await?;
        let manager_cleanup = state.document_drafts.for_account(user_id);
        let git_pull = state.repository_git.clone();
        let remote_for_pull = format!("https://github.com/{repository_full_name}.git");
        let change_id = draft.change_id;
        let _ = run_blocking(move || {
            let _ = manager_cleanup.discard_change(workspace_id, change_id);
            let _ =
                git_pull.fast_forward_default_branch(&source_root, &remote_for_pull, pull_token);
            Ok(())
        })
        .await;

        return Ok(PublishDocumentDraftResponse {
            intent: "publish".to_owned(),
            pull_request,
            merged: true,
        });
    }

    Ok(PublishDocumentDraftResponse {
        intent: "review".to_owned(),
        pull_request,
        merged: false,
    })
}

#[tauri::command]
pub async fn approve_and_merge_docs_pull_request(
    state: State<'_, AppServices>,
    session_id: Uuid,
    number: u64,
    comment: Option<String>,
) -> CommandResult<ApproveAndMergeDocsPrResponse> {
    let _access = state.acquire_authenticated_command().await?;
    validate_client_id(session_id, "문서 세션")?;
    let context = active_context(&state, session_id)?;
    let repository_full_name = context.workspace().repository_full_name.clone();
    let auth = state.auth.clone().ok_or_else(github_unavailable)?;
    let github = state.github.clone().ok_or_else(github_unavailable)?;

    let principal = auth.authenticated_principal().await?;
    let pr = github
        .get_pull_request(&repository_full_name, number)
        .await?;

    let review_submitted = if !pr.author_login.eq_ignore_ascii_case(&principal.login) {
        github
            .approve_pull_request(&repository_full_name, number, comment.as_deref())
            .await?;
        true
    } else {
        false
    };

    let merge_sha = github
        .squash_merge_pull_request(
            &repository_full_name,
            number,
            Some(&format!("{} (#{})", pr.title, pr.number)),
            Some(&pr.head_sha),
        )
        .await?;

    if let Ok(pull_token) = auth.valid_access_token().await {
        let settings = state.local_settings.clone();
        let git_pull = state.repository_git.clone();
        let remote_url = format!("https://github.com/{repository_full_name}.git");
        let _ = run_blocking(move || {
            if let Ok(connected) = settings.load_connected_document_workspace() {
                let _ = git_pull.fast_forward_default_branch(
                    &connected.repository_root,
                    &remote_url,
                    pull_token,
                );
            }
            Ok(())
        })
        .await;
    }

    let _ = state.document_runtime.refresh(session_id).await;

    Ok(ApproveAndMergeDocsPrResponse {
        number,
        merged: true,
        merge_sha,
        review_submitted,
    })
}

async fn load_document_collection(
    services: &AppServices,
    workspace: &ConnectedDocumentWorkspace,
    cache_path: PathBuf,
) -> CommandResult<DocumentWorkspace> {
    let workspace = workspace.clone();
    let settings = services.local_settings.clone();
    let git = services.repository_git.clone();
    let managed_app_data = (services
        .document_cache_root
        .file_name()
        .and_then(|name| name.to_str())
        == Some("document-search"))
    .then(|| services.document_cache_root.parent().map(Path::to_path_buf))
    .flatten();
    run_blocking(move || {
        use crate::documents::runtime::DocumentRepositoryWorkspace;
        use crate::workspace::model::{GithubRepositoryRef, WorkspaceDocument};
        let (repositories, source_config, registered_guard) =
            if let Some(active) = settings.registered_activation()? {
                if active.context.workspace.id != workspace.workspace_id
                    || active.context.workspace.docs_repository.full_name
                        != workspace.repository_full_name
                {
                    return Err(document_session_stale());
                }
                (
                    active.context.workspace.document_repositories.clone(),
                    None,
                    settings.registered_document_guard()?,
                )
            } else {
                let source =
                    std::fs::read_to_string(workspace.repository_root.join(".okf/workspace.yml"))
                        .map_err(|_| document_workspace_unavailable())?;
                let config = WorkspaceDocument::parse(&source)?.config;
                if !crate::workspace::validation::validate_workspace(&config).is_empty() {
                    return Err(document_workspace_unavailable());
                }
                let source_repository = GithubRepositoryRef {
                    id: String::new(),
                    full_name: workspace.repository_full_name.clone(),
                    extra: Default::default(),
                };
                (
                    config.documents.resolved_repositories(&source_repository),
                    Some((
                        workspace.repository_root.join(".okf/workspace.yml"),
                        crate::documents::collection::configuration_fingerprint(source.as_bytes()),
                    )),
                    None,
                )
            };
        let mut collection = DocumentWorkspace {
            scope_policy: None,
            workspace_id: workspace.workspace_id,
            repository_root: workspace.repository_root.clone(),
            document_roots: Vec::new(),
            excluded_paths: Vec::new(),
            additional_repositories: Vec::new(),
            cache_path,
            source_config,
            registered_guard,
        };
        let mut seen_repositories = std::collections::HashSet::new();
        for repository in repositories {
            let full_name = &repository.repository.full_name;
            if !seen_repositories.insert(full_name.to_ascii_lowercase()) {
                return Err(AppError::new(
                    ErrorCode::WorkspaceInvalid,
                    "문서 저장소 범위가 중복되었습니다.",
                )
                .with_detail("repository", full_name));
            }
            let policy = repository.scope_policy();
            let roots = policy.discovery_roots();
            let exclusions = policy.legacy_exclusions();
            if full_name.eq_ignore_ascii_case(&workspace.repository_full_name) {
                collection.document_roots = roots;
                collection.excluded_paths = exclusions;
                collection.scope_policy = Some(policy);
                continue;
            }
            let root = settings
                .code_repository_local_path(full_name)?
                .or_else(|| {
                    managed_app_data.as_ref().and_then(|app_data| {
                        crate::repository::managed::managed_clone_dir(app_data, full_name).ok()
                    })
                })
                .ok_or_else(|| document_repository_unavailable(full_name))?;
            let snapshot = git
                .inspect(&root)
                .map_err(|_| document_repository_unavailable(full_name))?;
            let canonical_root = root
                .canonicalize()
                .map_err(|_| document_repository_unavailable(full_name))?;
            if snapshot.root.canonicalize().ok().as_ref() != Some(&canonical_root)
                || !document_origin_matches(snapshot.remote_url.as_deref(), full_name)
            {
                return Err(document_repository_unavailable(full_name));
            }
            collection
                .additional_repositories
                .push(DocumentRepositoryWorkspace {
                    scope_policy: Some(policy),
                    full_name: full_name.clone(),
                    repository_root: canonical_root,
                    document_roots: roots,
                    excluded_paths: exclusions,
                });
        }
        if collection.document_roots.is_empty() && collection.additional_repositories.is_empty() {
            return Err(document_workspace_unavailable());
        }
        Ok(collection)
    })
    .await
    .map_err(sanitize_document_error)
}

fn document_repository_unavailable(full_name: &str) -> AppError {
    AppError::new(
        ErrorCode::DocumentPathInvalid,
        "문서 저장소의 검증된 로컬 복제본이 필요합니다.",
    )
    .with_detail("repository", full_name)
}

fn document_origin_matches(origin: Option<&str>, full_name: &str) -> bool {
    let Some(origin) = origin else {
        return false;
    };
    let path = origin
        .strip_prefix("https://github.com/")
        .or_else(|| origin.strip_prefix("git@github.com:"))
        .or_else(|| origin.strip_prefix("ssh://git@github.com/"));
    path.is_some_and(|path| {
        let path = path.strip_suffix('/').unwrap_or(path);
        path.strip_suffix(".git")
            .unwrap_or(path)
            .eq_ignore_ascii_case(full_name)
    })
}

fn require_primary_document_path(path: &str) -> CommandResult<()> {
    if path.starts_with("repo:") {
        Err(AppError::new(
            ErrorCode::DocumentPathInvalid,
            "추가 문서 저장소는 읽기 전용입니다.",
        ))
    } else {
        Ok(())
    }
}

fn reject_excluded_document_path(
    context: &DocumentCommandSessionContext,
    path: &str,
) -> CommandResult<()> {
    let resolved = context.workspace().document_scope.resolve_path(path)?;
    if resolved.excludes(path) {
        return Err(document_path_invalid(path));
    }
    let mut candidate = resolved.repository_root.join(&resolved.path);
    while !candidate.exists() {
        if !candidate.pop() {
            return Err(document_path_invalid(path));
        }
    }
    if !resolved.reader()?.allows_path(&candidate) {
        return Err(document_path_invalid(path));
    }
    Ok(())
}

async fn load_document_workspace(
    services: &AppServices,
) -> CommandResult<(ConnectedDocumentWorkspace, String, String)> {
    super::workspace_activation::refresh_registered_activation(services).await?;
    let settings = services.local_settings.clone();
    let repository_git = services.repository_git.clone();
    let document_drafts = scoped_document_drafts(services).await?;
    run_blocking(move || {
        let workspace = settings.load_connected_document_workspace()?;
        let active = document_drafts.active_change(workspace.workspace_id)?;
        let repository_root = if active.is_some() {
            document_drafts.active_worktree(workspace.workspace_id)?
        } else {
            workspace.repository_root.clone()
        };
        let repository = repository_git
            .inspect(&repository_root)
            .map_err(|_| document_workspace_unavailable())?;
        let (branch, cache_key) = match active {
            Some(draft) => (draft.branch, draft.change_id.to_string()),
            None => (
                repository
                    .default_branch
                    .filter(|branch| !branch.trim().is_empty())
                    .ok_or_else(document_workspace_unavailable)?,
                "main".to_owned(),
            ),
        };
        Ok((
            ConnectedDocumentWorkspace {
                repository_root,
                ..workspace
            },
            branch,
            cache_key,
        ))
    })
    .await
    .map_err(sanitize_document_error)
}

fn active_context(
    services: &AppServices,
    session_id: Uuid,
) -> CommandResult<Arc<DocumentCommandSessionContext>> {
    let context = services
        .document_sessions
        .active_context(session_id)
        .ok_or_else(document_session_stale)?;
    context
        .workspace()
        .document_scope
        .ensure_current_configuration()?;
    Ok(context)
}

fn ensure_active_context(
    services: &AppServices,
    context: &Arc<DocumentCommandSessionContext>,
) -> CommandResult<()> {
    if services.document_sessions.is_active(context) {
        context
            .workspace()
            .document_scope
            .ensure_current_configuration()?;
        Ok(())
    } else {
        Err(document_session_stale())
    }
}

fn require_current_document(
    services: &AppServices,
    session_id: Uuid,
    path: &str,
) -> CommandResult<Option<Uuid>> {
    services
        .document_runtime
        .snapshot(session_id)
        .map_err(map_active_session_error)?
        .catalog
        .documents
        .into_iter()
        .find(|document| document.path == path)
        .map(|document| document.document_id)
        .ok_or_else(|| document_path_invalid(path))
}

fn resolve_asset_path(document_path: &str, asset_path: &str) -> CommandResult<String> {
    if asset_path.contains('\\') {
        return Err(document_path_invalid(asset_path));
    }
    let document = normalized_repository_path(Path::new(document_path))?;
    let asset = Path::new(asset_path);
    if asset.is_absolute() || asset.as_os_str().is_empty() {
        return Err(document_path_invalid(asset_path));
    }
    let mut resolved = document.parent().map(Path::to_path_buf).unwrap_or_default();
    for component in asset.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(part) => resolved.push(part),
            Component::ParentDir => {
                if !resolved.pop() {
                    return Err(document_path_invalid(asset_path));
                }
            }
            Component::Prefix(_) | Component::RootDir => {
                return Err(document_path_invalid(asset_path));
            }
        }
    }
    if resolved.as_os_str().is_empty() {
        return Err(document_path_invalid(asset_path));
    }
    resolved
        .to_str()
        // Repository/API paths use Git's separator, not the host filesystem's.
        .map(|path| path.replace(std::path::MAIN_SEPARATOR, "/"))
        .ok_or_else(|| document_path_invalid(asset_path))
}

fn normalized_repository_path(path: &Path) -> CommandResult<PathBuf> {
    if path.is_absolute() || path.as_os_str().is_empty() {
        return Err(document_path_invalid(path.to_string_lossy().as_ref()));
    }
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(part) => normalized.push(part),
            Component::ParentDir | Component::Prefix(_) | Component::RootDir => {
                return Err(document_path_invalid(path.to_string_lossy().as_ref()));
            }
        }
    }
    if normalized.as_os_str().is_empty() {
        Err(document_path_invalid(path.to_string_lossy().as_ref()))
    } else {
        Ok(normalized)
    }
}

fn public_snapshot(
    runtime: crate::documents::contract::DocumentSessionSnapshot,
    context: &DocumentCommandSessionContext,
) -> DocumentSessionSnapshot {
    let workspace = context.workspace();
    DocumentSessionSnapshot {
        session_id: runtime.session_id,
        revision: 0,
        workspace_id: workspace.workspace_id,
        repository_full_name: workspace.repository_full_name.clone(),
        branch: workspace.branch.clone(),
        catalog: runtime.catalog,
        index_status: runtime.index_status,
        last_opened_path: runtime.last_opened_path,
    }
}

fn flush_document_events(
    receiver: &mut broadcast::Receiver<DocumentEvent>,
    context: &Arc<DocumentCommandSessionContext>,
    emitter: &dyn DocumentEventEmitter,
    runtime: &DocumentRuntime,
    generation: DocumentRuntimeGeneration,
) {
    loop {
        match receiver.try_recv() {
            Ok(event) => emit_if_owned(context, emitter, event),
            Err(broadcast::error::TryRecvError::Lagged(_)) => {
                if !recover_lagged_document_events_sync(
                    receiver, context, emitter, runtime, generation,
                ) {
                    return;
                }
            }
            Err(broadcast::error::TryRecvError::Empty | broadcast::error::TryRecvError::Closed) => {
                return
            }
        }
    }
}

async fn forward_document_events(
    receiver: broadcast::Receiver<DocumentEvent>,
    context: Arc<DocumentCommandSessionContext>,
    emitter: Arc<dyn DocumentEventEmitter>,
    cancellation: CancellationToken,
    runtime: DocumentRuntime,
    generation: DocumentRuntimeGeneration,
) {
    let (queue, mut queued_events) = mpsc::unbounded_channel();
    let ingress_cancellation = cancellation.clone();
    let ingress = tokio::spawn(receive_document_events(
        receiver,
        context,
        queue,
        ingress_cancellation,
        runtime,
        generation,
    ));

    loop {
        tokio::select! {
            biased;
            _ = cancellation.cancelled() => break,
            event = queued_events.recv() => match event {
                Some(event) => emitter.emit(event),
                None => break,
            }
        }
    }

    cancellation.cancel();
    let _ = ingress.await;
}

async fn receive_document_events(
    mut receiver: broadcast::Receiver<DocumentEvent>,
    context: Arc<DocumentCommandSessionContext>,
    queue: mpsc::UnboundedSender<DocumentEventEnvelope>,
    cancellation: CancellationToken,
    runtime: DocumentRuntime,
    generation: DocumentRuntimeGeneration,
) {
    loop {
        tokio::select! {
            biased;
            _ = cancellation.cancelled() => return,
            event = receiver.recv() => match event {
                Ok(event) => {
                    if let Some(event) = published_event(&context, event) {
                        if queue.send(event).is_err() {
                            return;
                        }
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    if !recover_lagged_document_events(
                        &mut receiver,
                        &context,
                        &queue,
                        &cancellation,
                        &runtime,
                        generation,
                        || {},
                    )
                    .await
                    {
                        return;
                    }
                }
                Err(broadcast::error::RecvError::Closed) => return,
            },
        }
    }
}

fn recover_lagged_document_events_sync(
    receiver: &mut broadcast::Receiver<DocumentEvent>,
    context: &Arc<DocumentCommandSessionContext>,
    emitter: &dyn DocumentEventEmitter,
    runtime: &DocumentRuntime,
    generation: DocumentRuntimeGeneration,
) -> bool {
    if !discard_retained_document_events(receiver) {
        return false;
    }
    let mut barrier_id = match runtime.publish_resync_barrier(generation) {
        Ok(barrier_id) => barrier_id,
        Err(_) => return false,
    };
    loop {
        match receiver.try_recv() {
            Ok(event)
                if matches!(
                    &event,
                    DocumentEvent::Resynced {
                        barrier_id: event_barrier,
                        ..
                    } if *event_barrier == barrier_id
                ) =>
            {
                emit_if_owned(
                    context,
                    emitter,
                    DocumentEvent::Failed {
                        session_id: context.session_id,
                        error: document_event_lagged(),
                    },
                );
                emit_if_owned(context, emitter, event);
                return true;
            }
            Ok(_) => {}
            Err(broadcast::error::TryRecvError::Lagged(_)) => {
                if !discard_retained_document_events(receiver) {
                    return false;
                }
                barrier_id = match runtime.publish_resync_barrier(generation) {
                    Ok(barrier_id) => barrier_id,
                    Err(_) => return false,
                };
            }
            Err(broadcast::error::TryRecvError::Empty | broadcast::error::TryRecvError::Closed) => {
                return false;
            }
        }
    }
}

async fn recover_lagged_document_events<F>(
    receiver: &mut broadcast::Receiver<DocumentEvent>,
    context: &Arc<DocumentCommandSessionContext>,
    queue: &mpsc::UnboundedSender<DocumentEventEnvelope>,
    cancellation: &CancellationToken,
    runtime: &DocumentRuntime,
    generation: DocumentRuntimeGeneration,
    after_barrier_published: F,
) -> bool
where
    F: FnOnce(),
{
    if !discard_retained_document_events(receiver) {
        return false;
    }
    let mut barrier_id = match runtime.publish_resync_barrier(generation) {
        Ok(barrier_id) => barrier_id,
        Err(_) => return false,
    };
    after_barrier_published();
    loop {
        let event = tokio::select! {
            biased;
            _ = cancellation.cancelled() => return false,
            event = receiver.recv() => event,
        };
        match event {
            Ok(event)
                if matches!(
                    &event,
                    DocumentEvent::Resynced {
                        barrier_id: event_barrier,
                        ..
                    } if *event_barrier == barrier_id
                ) =>
            {
                let Some(failed) = published_event(
                    context,
                    DocumentEvent::Failed {
                        session_id: context.session_id,
                        error: document_event_lagged(),
                    },
                ) else {
                    return false;
                };
                let Some(resynced) = published_event(context, event) else {
                    return false;
                };
                return queue.send(failed).is_ok() && queue.send(resynced).is_ok();
            }
            Ok(_) => {}
            Err(broadcast::error::RecvError::Lagged(_)) => {
                if !discard_retained_document_events(receiver) {
                    return false;
                }
                barrier_id = match runtime.publish_resync_barrier(generation) {
                    Ok(barrier_id) => barrier_id,
                    Err(_) => return false,
                };
            }
            Err(broadcast::error::RecvError::Closed) => return false,
        }
    }
}

fn discard_retained_document_events(receiver: &mut broadcast::Receiver<DocumentEvent>) -> bool {
    loop {
        match receiver.try_recv() {
            Ok(_) | Err(broadcast::error::TryRecvError::Lagged(_)) => {}
            Err(broadcast::error::TryRecvError::Empty) => return true,
            Err(broadcast::error::TryRecvError::Closed) => return false,
        }
    }
}

fn emit_if_owned(
    context: &Arc<DocumentCommandSessionContext>,
    emitter: &dyn DocumentEventEmitter,
    event: DocumentEvent,
) {
    if let Some(event) = published_event(context, event) {
        emitter.emit(event);
    }
}

fn published_event(
    context: &Arc<DocumentCommandSessionContext>,
    event: DocumentEvent,
) -> Option<DocumentEventEnvelope> {
    (document_event_session_id(&event) == context.session_id).then(|| DocumentEventEnvelope {
        revision: context.next_revision(),
        event: sanitize_document_event(event),
    })
}

fn document_event_session_id(event: &DocumentEvent) -> Uuid {
    match event {
        DocumentEvent::TreeChanged { session_id, .. }
        | DocumentEvent::IndexStatusChanged { session_id, .. }
        | DocumentEvent::OpenDocumentChanged { session_id, .. }
        | DocumentEvent::Failed { session_id, .. }
        | DocumentEvent::Resynced { session_id, .. } => *session_id,
    }
}

fn sanitize_document_event(event: DocumentEvent) -> DocumentEvent {
    match event {
        DocumentEvent::Failed { session_id, error } => DocumentEvent::Failed {
            session_id,
            error: sanitize_document_error(error),
        },
        event => event,
    }
}

fn validate_client_id(id: Uuid, label: &str) -> CommandResult<()> {
    if id.get_version() == Some(Version::Random) && id.get_variant() == Variant::RFC4122 {
        Ok(())
    } else {
        Err(AppError::new(
            ErrorCode::DocumentSessionConflict,
            format!("{label} ID는 UUID v4여야 합니다."),
        )
        .with_recovery(RecoveryAction::Retry))
    }
}

fn map_active_session_error(error: AppError) -> AppError {
    if error.code == ErrorCode::DocumentSessionConflict {
        document_session_stale()
    } else {
        sanitize_document_error(error)
    }
}

fn sanitize_document_error(mut error: AppError) -> AppError {
    error.details.clear();
    error
}

fn document_session_conflict() -> AppError {
    AppError::new(
        ErrorCode::DocumentSessionConflict,
        "같은 문서 세션이 이미 활성 상태입니다.",
    )
    .with_recovery(RecoveryAction::Retry)
}

fn document_session_stale() -> AppError {
    AppError::new(
        ErrorCode::DocumentSessionStale,
        "문서 세션이 더 이상 활성 상태가 아닙니다.",
    )
    .with_recovery(RecoveryAction::Retry)
}

fn document_workspace_unavailable() -> AppError {
    AppError::new(
        ErrorCode::WorkspaceInvalid,
        "현재 워크스페이스의 Git 상태를 읽을 수 없습니다.",
    )
    .with_recovery(RecoveryAction::OpenWorkspaceFile)
}

fn document_index_unavailable() -> AppError {
    AppError::new(
        ErrorCode::DocumentIndexUnavailable,
        "문서 검색 색인을 준비할 수 없습니다.",
    )
    .with_recovery(RecoveryAction::Retry)
}

fn document_event_lagged() -> AppError {
    AppError::new(
        ErrorCode::DocumentIndexUnavailable,
        "문서 변경 이벤트를 모두 전달하지 못해 현재 상태를 다시 동기화했습니다.",
    )
    .with_recovery(RecoveryAction::Retry)
}

fn document_history_not_issued() -> AppError {
    AppError::new(
        ErrorCode::DocumentHistoryInvalid,
        "이 문서 버전은 현재 세션의 기록에서 선택되지 않았습니다.",
    )
}

fn document_path_invalid(_path: &str) -> AppError {
    AppError::new(
        ErrorCode::DocumentPathInvalid,
        "문서 또는 자산 경로가 현재 워크스페이스에 속하지 않습니다.",
    )
}

async fn run_blocking<T, F>(operation: F) -> CommandResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> CommandResult<T> + Send + 'static,
{
    tokio::task::spawn_blocking(operation)
        .await
        .map_err(|_| document_index_unavailable())?
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::fs;
    use std::path::Path;
    use std::sync::{Arc, Barrier, Mutex};
    use std::time::Duration;

    use git2::{IndexAddOption, Repository, RepositoryInitOptions, Signature};
    use tempfile::TempDir;
    use tokio::sync::{mpsc, Semaphore};
    use tokio_util::sync::CancellationToken;
    use uuid::Uuid;

    use crate::documents::contract::{DocumentAsset, DocumentEvent, IndexStatus};
    use crate::documents::runtime::DocumentRuntime;
    use crate::error::ErrorCode;
    use crate::settings::model::KnowledgeRepository;
    use crate::settings::service::{LocalSettingsService, LocalSettingsStore};
    use crate::state::AppServices;

    use super::{
        create_document_draft_inner, edit_existing_document_draft_inner,
        list_document_history_inner, list_document_history_with_completion_hook,
        list_document_templates_inner, list_local_document_drafts_inner, published_event,
        read_document_asset_inner, read_document_asset_with_completion_hook, read_document_inner,
        read_document_version_inner, read_document_version_with_completion_hook,
        read_document_with_completion_hook, recover_lagged_document_events,
        refresh_document_session_inner, save_document_draft_inner, search_documents_inner,
        search_documents_with_completion_hook, start_document_session_inner,
        start_document_session_with_async_hook, start_document_session_with_boundaries,
        start_document_session_with_hook, stop_document_session_inner,
        validate_document_creation_inner, CreateDocumentDraftRequest, DocumentEventEmitter,
        DocumentEventEnvelope, EditExistingDocumentDraftRequest,
        StartDocumentSessionTestBoundaries,
    };

    const REPOSITORY_FULL_NAME: &str = "Mockly-Company/mockly-knowledge";

    #[tokio::test]
    async fn v2_registered_selection_reaches_multi_repository_sessions_and_standalone_reads() {
        use crate::commands::workspace_activation::{
            activate_operational_workspace_inner,
            tests::{replies, services, yaml, ID},
        };
        use crate::workspace::shared::{SharedWorkspaceLookup, WorkspaceSourceRef};
        let temp = tempfile::tempdir().unwrap();
        let (mut services, _) = services(temp.path(), 0).await;
        let text=yaml().replace("schema_version: 1","schema_version: 2")
            .replace("roots: [{path: docs, exclude: [docs/private]}]","rules: [{path: docs, action: include}, {path: docs/private, action: exclude}, {path: docs/private/public, action: include}, {path: docs/private/public/secret, action: exclude}]")
            .replace("roots: [{path: notes, exclude: [notes/private]}]","rules: [{path: notes, action: include}, {path: notes/private, action: exclude}, {path: notes/private/public, action: include}, {path: notes/private/public/secret, action: exclude}]");
        let source = WorkspaceSourceRef {
            repository_id: "R_SOURCE".into(),
            full_name: "team/source".into(),
        };
        let (lookup, _) = crate::github::automation_test_support::fixture(replies(&text));
        let SharedWorkspaceLookup::Found { workspace } =
            crate::workspace::shared_read::read_shared_workspace(&lookup, &source, None)
                .await
                .unwrap()
        else {
            panic!("v2 fixture")
        };
        let mut registration = services
            .local_settings
            .workspace_registry()
            .snapshot()
            .unwrap()
            .registrations[0]
            .clone();
        registration.accepted_config_fingerprint = workspace.config_fingerprint;
        registration.accepted_target_fingerprint = workspace.target_fingerprint;
        services
            .local_settings
            .workspace_registry()
            .confirm_registration(registration)
            .unwrap();
        let mut response = vec![];
        for _ in 0..10 {
            response.extend(replies(&text));
        }
        let (github, calls) = crate::github::automation_test_support::fixture(response);
        services.github = Some(Arc::new(github));
        for (repo, base) in [("team/docs", "docs"), ("team/notes", "notes")] {
            let root = crate::repository::managed::managed_clone_dir(temp.path(), repo).unwrap();
            std::fs::create_dir_all(root.join(format!("{base}/private/public/secret"))).unwrap();
            std::fs::write(
                root.join(format!("{base}/private/public/allowed.md")),
                "# ReIncluded searchable",
            )
            .unwrap();
            std::fs::write(
                root.join(format!("{base}/private/public/secret/hidden.md")),
                "# secretneedle",
            )
            .unwrap();
        }
        activate_operational_workspace_inner(&services, temp.path(), ID)
            .await
            .unwrap();
        let (connected, _, _) = super::load_document_workspace(&services).await.unwrap();
        let collection = super::load_document_collection(
            &services,
            &connected,
            temp.path().join("v2-index.sqlite3"),
        )
        .await
        .unwrap();
        assert!(collection.scope_policy.as_ref().unwrap().is_v2());
        assert!(collection.additional_repositories[0]
            .scope_policy
            .as_ref()
            .unwrap()
            .is_v2());
        let runtime = DocumentRuntime::new();
        let id = Uuid::new_v4();
        let snapshot = runtime.start_session(id, collection).await.unwrap();
        assert_eq!(snapshot.catalog.documents.len(), 4);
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
        assert_eq!(
            runtime
                .search(id, "searchable", 20)
                .await
                .unwrap()
                .items
                .len(),
            4
        );
        assert!(runtime
            .search(id, "secretneedle", 20)
            .await
            .unwrap()
            .items
            .is_empty());
        for path in [
            "docs/private/public/allowed.md",
            "repo:team/notes/notes/private/public/allowed.md",
        ] {
            assert!(
                super::read_standalone_document_inner(
                    &services,
                    temp.path(),
                    Some(Uuid::parse_str(ID).unwrap()),
                    path.into()
                )
                .await
                .is_ok(),
                "{path}"
            );
        }
        for path in [
            "docs/private/secret.md",
            "repo:team/notes/notes/private/public/secret/hidden.md",
        ] {
            assert!(
                super::read_standalone_document_inner(
                    &services,
                    temp.path(),
                    Some(Uuid::parse_str(ID).unwrap()),
                    path.into()
                )
                .await
                .is_err(),
                "{path}"
            );
        }
        runtime.stop_session(id).await.unwrap();
        assert!(calls.lock().unwrap().iter().all(|(_, body)| body.is_none()));
    }

    #[tokio::test]
    async fn registered_selection_drives_multi_repo_catalog_search_and_direct_reads_without_local_yaml(
    ) {
        use crate::commands::workspace_activation::{
            activate_operational_workspace_inner,
            tests::{services, ID},
        };
        let temp = tempfile::tempdir().unwrap();
        let (services, store) = services(temp.path(), 6).await;
        activate_operational_workspace_inner(&services, temp.path(), ID)
            .await
            .unwrap();
        let (connected, _, _) = super::load_document_workspace(&services).await.unwrap();
        let collection = super::load_document_collection(
            &services,
            &connected,
            temp.path().join("index.sqlite3"),
        )
        .await
        .unwrap();
        assert_eq!(collection.excluded_paths, ["docs/private"]);
        assert_eq!(collection.additional_repositories.len(), 1);
        let runtime = DocumentRuntime::new();
        let id = Uuid::new_v4();
        let snapshot = runtime.start_session(id, collection.clone()).await.unwrap();
        assert_eq!(
            snapshot
                .catalog
                .documents
                .iter()
                .map(|doc| doc.path.as_str())
                .collect::<Vec<_>>(),
            ["docs/public.md", "repo:team/notes/notes/public.md"]
        );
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
        assert!(runtime
            .search(id, "secretneedle", 20)
            .await
            .unwrap()
            .items
            .is_empty());
        assert_eq!(
            runtime
                .search(id, "searchable", 20)
                .await
                .unwrap()
                .items
                .len(),
            2
        );
        for path in ["docs/public.md", "repo:team/notes/notes/public.md"] {
            assert!(
                super::read_standalone_document_inner(
                    &services,
                    temp.path(),
                    Some(Uuid::parse_str(ID).unwrap()),
                    path.into()
                )
                .await
                .is_ok(),
                "{path}"
            );
        }
        for path in [
            "docs/private/secret.md",
            "repo:team/notes/notes/private/secret.md",
        ] {
            assert!(
                super::read_standalone_document_inner(
                    &services,
                    temp.path(),
                    Some(Uuid::parse_str(ID).unwrap()),
                    path.into()
                )
                .await
                .is_err(),
                "{path}"
            );
        }
        store.write(crate::settings::service::HUB_WORKSPACES_KEY,&serde_json::json!([{"id":"legacy","title":"Legacy","docsRepository":{"repositoryId":"R_DOCS","fullName":"team/docs"}}]).to_string()).unwrap();
        activate_operational_workspace_inner(&services, temp.path(), "legacy")
            .await
            .unwrap();
        assert_eq!(
            collection.ensure_current_configuration().unwrap_err().code,
            ErrorCode::DocumentSessionStale
        );
        assert!(runtime.search(id, "searchable", 20).await.is_err());
        runtime.stop_session(id).await.unwrap();
    }

    #[test]
    fn document_origins_match_one_git_suffix_and_never_url_anomalies() {
        assert!(super::document_origin_matches(
            Some("https://github.com/team/docs.git"),
            "team/docs"
        ));
        assert!(super::document_origin_matches(
            Some("git@github.com:team/docs.git"),
            "team/docs"
        ));
        assert!(super::document_origin_matches(
            Some("ssh://git@github.com/team/docs.git"),
            "team/docs"
        ));
        for remote in [
            "https://github.com/team/docs.git.git",
            "https://github.com/team/docs?token=hidden",
            "https://github.com/team/docs#fragment",
            "https://user@github.com/team/docs.git",
            "https://github.com.evil.test/team/docs.git",
        ] {
            assert!(
                !super::document_origin_matches(Some(remote), "team/docs"),
                "{remote}"
            );
        }
    }

    #[tokio::test]
    async fn same_session_rejects_reads_search_and_refresh_after_scope_definition_changes() {
        let fixture = DocumentServicesFixture::new();
        let id = Uuid::new_v4();
        start_document_session_inner(&fixture.services, id)
            .await
            .unwrap();
        let config_path = fixture._repository.path().join(".okf/workspace.yml");
        let yaml = fs::read_to_string(&config_path).unwrap().replace(
            "    - path: docs\n",
            "    - path: docs\n      exclude: [docs/private]\n",
        );
        fs::write(config_path, yaml).unwrap();
        assert!(read_document_inner(
            &fixture.services,
            id,
            "stale-read".into(),
            "docs/guide.md".into()
        )
        .await
        .is_err());
        assert!(
            search_documents_inner(&fixture.services, id, Uuid::new_v4(), "API".into(), 20)
                .await
                .is_err()
        );
        assert!(refresh_document_session_inner(&fixture.services, id)
            .await
            .is_err());
        stop_document_session_inner(&fixture.services, id)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn document_commands_dispatch_secondary_reads_and_block_secondary_edits() {
        let fixture = DocumentServicesFixture::new();
        let secondary = TempDir::new().unwrap();
        fs::create_dir_all(secondary.path().join("docs/private")).unwrap();
        fs::write(
            secondary.path().join("docs/guide.md"),
            "# Secondary guide\n\nunique secondary token",
        )
        .unwrap();
        fs::write(secondary.path().join("docs/private/secret.md"), "# Secret").unwrap();
        initialize_repository(secondary.path());
        Repository::open(secondary.path())
            .unwrap()
            .remote("origin", "https://github.com/team/secondary.git")
            .unwrap();
        fixture
            .services
            .local_settings
            .set_code_repository_local_path("team/secondary", secondary.path())
            .unwrap();
        let config_path = fixture._repository.path().join(".okf/workspace.yml");
        let yaml = fs::read_to_string(&config_path).unwrap().replace(
            "    - path: docs\n", "    - path: docs\n  repositories:\n    - repository: {id: R_SECONDARY, full_name: team/secondary}\n      roots:\n        - path: docs\n          exclude: [docs/private]\n");
        fs::write(config_path, yaml).unwrap();
        let id = Uuid::new_v4();
        let snapshot = start_document_session_inner(&fixture.services, id)
            .await
            .unwrap();
        assert!(snapshot
            .catalog
            .documents
            .iter()
            .any(|doc| doc.path == "repo:team/secondary/docs/guide.md"));
        let content = read_document_inner(
            &fixture.services,
            id,
            "secondary-read".into(),
            "repo:team/secondary/docs/guide.md".into(),
        )
        .await
        .unwrap();
        assert!(content.markdown.contains("unique secondary token"));
        assert_eq!(content.summary.path, "repo:team/secondary/docs/guide.md");
        assert!(read_document_inner(
            &fixture.services,
            id,
            "secret-read".into(),
            "repo:team/secondary/docs/private/secret.md".into()
        )
        .await
        .is_err());
        let history = list_document_history_inner(
            &fixture.services,
            id,
            "repo:team/secondary/docs/guide.md".into(),
            None,
        )
        .await
        .unwrap();
        let version = &history.items[0];
        assert_eq!(version.path_at_commit, "repo:team/secondary/docs/guide.md");
        let historic = read_document_version_inner(
            &fixture.services,
            id,
            "secondary-version".into(),
            version.commit_oid.clone(),
            version.path_at_commit.clone(),
        )
        .await
        .unwrap();
        assert!(historic.markdown.contains("unique secondary token"));
        let edit = edit_existing_document_draft_inner(
            &fixture.services,
            EditExistingDocumentDraftRequest {
                session_id: id,
                request_id: Uuid::new_v4(),
                path: "repo:team/secondary/docs/guide.md".into(),
                title: "Edit".into(),
            },
            "tester",
        )
        .await;
        assert!(edit.is_err());
        stop_document_session_inner(&fixture.services, id)
            .await
            .unwrap();
    }

    #[derive(Clone, Default)]
    struct MemorySettings(Arc<Mutex<HashMap<String, String>>>);

    impl LocalSettingsStore for MemorySettings {
        fn read(&self, key: &str) -> Result<Option<String>, crate::error::AppError> {
            Ok(self.0.lock().unwrap().get(key).cloned())
        }

        fn write(&self, key: &str, value: &str) -> Result<(), crate::error::AppError> {
            self.0
                .lock()
                .unwrap()
                .insert(key.to_owned(), value.to_owned());
            Ok(())
        }

        fn remove(&self, key: &str) -> Result<(), crate::error::AppError> {
            self.0.lock().unwrap().remove(key);
            Ok(())
        }
    }

    #[derive(Clone, Default)]
    struct RecordedEvents(Arc<Mutex<Vec<DocumentEventEnvelope>>>);

    impl RecordedEvents {
        fn clear(&self) {
            self.0.lock().unwrap().clear();
        }

        fn snapshot(&self) -> Vec<DocumentEventEnvelope> {
            self.0.lock().unwrap().clone()
        }
    }

    impl DocumentEventEmitter for RecordedEvents {
        fn emit(&self, event: DocumentEventEnvelope) {
            self.0.lock().unwrap().push(event);
        }
    }

    struct DocumentServicesFixture {
        _repository: TempDir,
        _cache: TempDir,
        services: Arc<AppServices>,
        workspace_id: Uuid,
    }

    impl DocumentServicesFixture {
        fn new() -> Self {
            let repository = tempfile::tempdir().unwrap();
            let cache = tempfile::tempdir().unwrap();
            let workspace_id = Uuid::new_v4();
            write_workspace(repository.path(), workspace_id);
            initialize_repository(repository.path());

            let settings = LocalSettingsService::new(MemorySettings::default());
            settings
                .set_current_for_repository(
                    repository.path(),
                    KnowledgeRepository {
                        id: "R_kgDOExample".into(),
                        full_name: REPOSITORY_FULL_NAME.into(),
                    },
                )
                .unwrap();
            let services = AppServices::new(settings)
                .with_documents(DocumentRuntime::new(), cache.path().to_path_buf());

            Self {
                _repository: repository,
                _cache: cache,
                services: Arc::new(services),
                workspace_id,
            }
        }
    }

    fn write_workspace(root: &Path, workspace_id: Uuid) {
        write_workspace_with_document_root(root, workspace_id, "docs");
    }

    fn write_workspace_with_document_root(root: &Path, workspace_id: Uuid, document_root: &str) {
        fs::create_dir_all(root.join(".okf")).unwrap();
        fs::create_dir_all(root.join("docs/images")).unwrap();
        fs::write(
            root.join(".okf/workspace.yml"),
            format!(
                "schema_version: 1\nworkspace:\n  id: {workspace_id}\n  name: Mockly\ndocuments:\n  roots:\n    - path: {document_root}\nrepositories: []\n"
            ),
        )
        .unwrap();
        fs::write(
            root.join("docs/guide.md"),
            format!(
                "---\nokf_hub_id: {}\ntitle: API Guide\n---\n\n# API Guide\n\nSearchable API text.\n",
                Uuid::new_v4()
            ),
        )
        .unwrap();
        fs::write(root.join("docs/other.md"), "# Other Document\n").unwrap();
        fs::write(root.join("docs/images/map.png"), b"not-a-decoded-png").unwrap();
    }

    fn initialize_repository(root: &Path) {
        let mut options = RepositoryInitOptions::new();
        options.initial_head("main");
        let repository = Repository::init_opts(root, &options).unwrap();
        let mut index = repository.index().unwrap();
        index
            .add_all(["*"].iter(), IndexAddOption::DEFAULT, None)
            .unwrap();
        index.write().unwrap();
        let tree_id = index.write_tree().unwrap();
        let tree = repository.find_tree(tree_id).unwrap();
        let signature = Signature::now("OkHub Test", "test@example.com").unwrap();
        repository
            .commit(
                Some("HEAD"),
                &signature,
                &signature,
                "docs: add guide",
                &tree,
                &[],
            )
            .unwrap();
    }

    fn commit_all(root: &Path, message: &str) -> String {
        let repository = Repository::open(root).unwrap();
        let mut index = repository.index().unwrap();
        index
            .add_all(["*"].iter(), IndexAddOption::DEFAULT, None)
            .unwrap();
        index.update_all(["*"].iter(), None).unwrap();
        index.write().unwrap();
        let tree_id = index.write_tree().unwrap();
        let tree = repository.find_tree(tree_id).unwrap();
        let signature = Signature::now("OkHub Test", "test@example.com").unwrap();
        let parent = repository.head().unwrap().peel_to_commit().unwrap();
        repository
            .commit(
                Some("HEAD"),
                &signature,
                &signature,
                message,
                &tree,
                &[&parent],
            )
            .unwrap()
            .to_string()
    }

    async fn wait_at(barrier: Arc<Barrier>) {
        tokio::task::spawn_blocking(move || {
            barrier.wait();
        })
        .await
        .unwrap();
    }

    fn retained_operation_checkpoint(
        name: &'static str,
        reached: mpsc::UnboundedSender<&'static str>,
        budget: Duration,
    ) -> (impl FnOnce() + Send + 'static, std::sync::mpsc::Sender<()>) {
        let (release, released) = std::sync::mpsc::channel();
        let checkpoint = move || {
            // Completion hooks are synchronous. Hand the worker back to Tokio
            // before waiting, and never leave a test thread blocked indefinitely.
            tokio::task::block_in_place(|| {
                reached
                    .send(name)
                    .expect("retained-operation driver dropped");
                released.recv_timeout(budget).unwrap_or_else(|error| {
                    panic!("retained operation {name} was not released: {error}")
                });
            });
        };
        (checkpoint, release)
    }

    async fn wait_for_retained_operations(
        reached: &mut mpsc::UnboundedReceiver<&'static str>,
        expected: &[&'static str],
        budget: Duration,
    ) -> Result<(), String> {
        let mut pending: std::collections::BTreeSet<_> = expected.iter().copied().collect();
        let deadline = tokio::time::Instant::now() + budget;
        while !pending.is_empty() {
            match tokio::time::timeout_at(deadline, reached.recv()).await {
                Ok(Some(name)) if pending.remove(name) => {}
                Ok(Some(name)) => return Err(format!("unexpected retained operation: {name}")),
                Ok(None) => {
                    return Err(format!(
                        "retained-operation channel closed; missing: {pending:?}"
                    ))
                }
                Err(_) => {
                    return Err(format!(
                        "timed out waiting for retained operations: {pending:?}"
                    ))
                }
            }
        }
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn retained_operation_checkpoint_keeps_the_single_worker_available() {
        let (reached, mut arrivals) = mpsc::unbounded_channel();
        let (checkpoint, release) =
            retained_operation_checkpoint("read", reached, Duration::from_secs(2));
        let operation = tokio::spawn(async move {
            checkpoint();
        });
        wait_for_retained_operations(&mut arrivals, &["read"], Duration::from_secs(1))
            .await
            .unwrap();
        let other_task = tokio::spawn(async { 42 });
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), other_task)
                .await
                .unwrap()
                .unwrap(),
            42
        );
        release.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(1), operation)
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn retained_operation_wait_reports_the_missing_operation_instead_of_hanging() {
        let (reached, mut arrivals) = mpsc::unbounded_channel();
        reached.send("search").unwrap();
        let error = wait_for_retained_operations(
            &mut arrivals,
            &["search", "read"],
            Duration::from_millis(20),
        )
        .await
        .unwrap_err();
        assert!(error.contains("timed out"));
        assert!(error.contains("read"));
        assert!(!error.contains("search"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn retained_operation_checkpoint_reports_a_missing_release() {
        let (reached, mut arrivals) = mpsc::unbounded_channel();
        let (checkpoint, release) =
            retained_operation_checkpoint("version", reached, Duration::from_millis(20));
        let operation = tokio::spawn(async move {
            checkpoint();
        });
        wait_for_retained_operations(&mut arrivals, &["version"], Duration::from_secs(1))
            .await
            .unwrap();
        let failure = tokio::time::timeout(Duration::from_secs(1), operation)
            .await
            .unwrap()
            .unwrap_err();
        assert!(failure.is_panic());
        let message = *failure.into_panic().downcast::<String>().unwrap();
        assert!(message.contains("version"));
        assert!(message.contains("not released"));
        drop(release);
    }

    fn read_request_id() -> String {
        Uuid::new_v4().to_string()
    }

    #[tokio::test]
    async fn start_session_uses_the_saved_workspace_and_echoes_client_id() {
        let fixture = DocumentServicesFixture::new();
        let request_id = Uuid::new_v4();

        let snapshot = start_document_session_inner(&fixture.services, request_id)
            .await
            .unwrap();

        assert_eq!(snapshot.session_id, request_id);
        assert_eq!(snapshot.workspace_id, fixture.workspace_id);
        assert_eq!(snapshot.repository_full_name, REPOSITORY_FULL_NAME);
        assert_eq!(snapshot.branch, "main");
        let value = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(value["sessionId"], request_id.to_string());
        assert_eq!(value["workspaceId"], fixture.workspace_id.to_string());
        assert_eq!(value["repositoryFullName"], REPOSITORY_FULL_NAME);
        assert_eq!(value["branch"], "main");
        assert!(value.get("repositoryRoot").is_none());
        assert!(value.get("cachePath").is_none());
        let serialized = value.to_string();
        assert!(!serialized.contains(fixture._repository.path().to_str().unwrap()));
        assert!(!serialized.contains(fixture._cache.path().to_str().unwrap()));
        assert!(!serialized.contains("token"));

        stop_document_session_inner(&fixture.services, request_id)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn template_catalog_and_target_validation_use_only_the_active_session_workspace() {
        let fixture = DocumentServicesFixture::new();
        fs::create_dir_all(fixture._repository.path().join(".okf/templates")).unwrap();
        fs::write(
            fixture._repository.path().join(".okf/templates/team.md"),
            "---\nlabel: Team template\n---\n# {{title}}\n",
        )
        .unwrap();
        let session_id = Uuid::new_v4();
        start_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();

        let catalog = list_document_templates_inner(&fixture.services, session_id)
            .await
            .unwrap();
        let validation = validate_document_creation_inner(
            &fixture.services,
            session_id,
            "docs".into(),
            "새 API.md".into(),
        )
        .await
        .unwrap();

        assert!(catalog
            .templates
            .iter()
            .any(|template| template.id == "team:team.md"));
        assert_eq!(validation.relative_path, "docs/새-api.md");
        let json = serde_json::to_string(&(catalog, validation)).unwrap();
        assert!(!json.contains(fixture._repository.path().to_str().unwrap()));
        assert!(!json.contains(fixture._cache.path().to_str().unwrap()));
    }

    #[tokio::test]
    async fn creating_documents_reuses_the_active_change_and_restart_reads_its_worktree() {
        let fixture = DocumentServicesFixture::new();
        let session_id = Uuid::new_v4();
        start_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();

        let first = create_document_draft_inner(
            &fixture.services,
            CreateDocumentDraftRequest {
                session_id,
                request_id: Uuid::new_v4(),
                title: "지도 API 계약".into(),
                folder: "docs/api".into(),
                file_name: "지도 API 계약.md".into(),
                template_id: "builtin:api_contract".into(),
                separate_change: true,
            },
            "KANCHOEUN",
        )
        .await
        .unwrap();
        let second = create_document_draft_inner(
            &fixture.services,
            CreateDocumentDraftRequest {
                session_id,
                request_id: Uuid::new_v4(),
                title: "검색 시퀀스".into(),
                folder: "docs".into(),
                file_name: "검색 시퀀스.md".into(),
                template_id: "builtin:feature_design".into(),
                separate_change: false,
            },
            "KANCHOEUN",
        )
        .await
        .unwrap();

        assert_eq!(first.document.change_id, second.document.change_id);
        assert_ne!(first.request_id, Uuid::nil());
        let drafts = list_local_document_drafts_inner(&fixture.services, session_id)
            .await
            .unwrap();
        assert_eq!(drafts.len(), 1);
        stop_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();
        let restarted = start_document_session_inner(&fixture.services, Uuid::new_v4())
            .await
            .unwrap();
        assert_eq!(restarted.branch, first.document.draft.branch);
        assert!(restarted
            .catalog
            .documents
            .iter()
            .any(|document| document.path == first.document.path));
    }

    #[tokio::test]
    async fn local_drafts_survive_offline_token_refresh_for_a_verified_account() {
        use crate::auth::{
            model::{
                DeviceCodeResponse, DeviceTokenPoll, GithubUserSummary, StoredTokens, TokenGrant,
            },
            ports::{Clock, CredentialStore, DeviceFlowApi, NoopAuthEvents, TokioDelay},
            service::AuthService,
        };
        use crate::error::AppError;
        use secrecy::SecretString;

        struct Offline;
        #[async_trait::async_trait]
        impl DeviceFlowApi for Offline {
            async fn request_device_code(&self, _: &str) -> Result<DeviceCodeResponse, AppError> {
                unreachable!()
            }
            async fn poll_access_token(
                &self,
                _: &str,
                _: &SecretString,
            ) -> Result<DeviceTokenPoll, AppError> {
                unreachable!()
            }
            async fn refresh_access_token(
                &self,
                _: &str,
                _: &SecretString,
            ) -> Result<TokenGrant, AppError> {
                Err(AppError::new(
                    ErrorCode::GithubUnavailable,
                    "fixture: offline",
                ))
            }
            async fn authenticated_user(
                &self,
                _: &SecretString,
            ) -> Result<GithubUserSummary, AppError> {
                unreachable!()
            }
        }

        struct FixtureCredentials;
        #[async_trait::async_trait]
        impl CredentialStore for FixtureCredentials {
            async fn load(&self) -> Result<Option<StoredTokens>, AppError> {
                Ok(Some(StoredTokens::new(
                    "fixture-access",
                    "fixture-refresh",
                    1_001,
                    8_200,
                )))
            }
            async fn save(&self, _: &StoredTokens) -> Result<(), AppError> {
                unreachable!()
            }
            async fn delete(&self) -> Result<(), AppError> {
                Ok(())
            }
        }

        struct FixedClock;
        impl Clock for FixedClock {
            fn now_unix(&self) -> i64 {
                1_000
            }
        }

        let mut fixture = DocumentServicesFixture::new();
        let auth = Arc::new(AuthService::new(
            "fixture-client",
            Offline,
            FixtureCredentials,
            FixedClock,
            TokioDelay,
            NoopAuthEvents,
        ));
        Arc::get_mut(&mut fixture.services).unwrap().auth = Some(auth.clone());
        let services = &fixture.services;
        let generation = auth.lifecycle_generation().await.unwrap();
        assert!(
            auth.establish_authenticated_principal_if_current(
                generation,
                GithubUserSummary {
                    id: 42,
                    login: "alice".into(),
                    avatar_url: String::new(),
                }
            )
            .await
        );
        let session = Uuid::new_v4();
        start_document_session_inner(services, session)
            .await
            .unwrap();
        let file = edit_existing_document_draft_inner(
            services,
            EditExistingDocumentDraftRequest {
                session_id: session,
                request_id: Uuid::new_v4(),
                path: "docs/guide.md".into(),
                title: "API Guide".into(),
            },
            "alice",
        )
        .await
        .unwrap()
        .document;

        let listed = super::with_local_draft_access(
            services,
            list_local_document_drafts_inner(services, session),
        )
        .await;
        let recovered = super::with_local_draft_access(
            services,
            super::get_active_draft_recovery_inner(services, session),
        )
        .await;
        let updated = format!("{}\nOffline edit.\n", file.markdown);
        let saved = super::with_local_draft_access(
            services,
            save_document_draft_inner(
                services,
                session,
                Uuid::new_v4(),
                file.change_id,
                file.document_id,
                file.path,
                file.content_hash,
                updated.clone(),
            ),
        )
        .await;
        assert!(
            listed.is_ok() && recovered.is_ok() && saved.is_ok(),
            "offline errors: list={:?}, recovery={:?}, save={:?}",
            listed.as_ref().err(),
            recovered.as_ref().err(),
            saved.as_ref().err(),
        );
        assert_eq!(listed.unwrap()[0].change_id, file.change_id);
        assert_eq!(recovered.unwrap().unwrap().document.markdown, file.markdown);
        assert_eq!(
            super::get_active_draft_recovery_inner(services, session)
                .await
                .unwrap()
                .unwrap()
                .document
                .markdown,
            updated
        );
        assert_eq!(
            services
                .acquire_authenticated_command()
                .await
                .unwrap_err()
                .code,
            ErrorCode::GithubUnavailable
        );
        crate::commands::auth::logout_github_inner(services)
            .await
            .unwrap();
        let denied = super::with_local_draft_access(
            services,
            list_local_document_drafts_inner(services, session),
        )
        .await;
        assert_eq!(
            denied.unwrap_err().code,
            ErrorCode::ReauthenticationRequired
        );
    }

    #[tokio::test]
    async fn document_commands_use_numeric_account_scope_for_draft_recovery() {
        let mut fixture = DocumentServicesFixture::new();
        let auth = Arc::new(crate::auth::service::AuthService::with_static_token(
            "test-client",
            secrecy::SecretString::from("fixture-token".to_owned()),
        ));
        Arc::get_mut(&mut fixture.services).unwrap().auth = Some(auth.clone());
        let generation = auth.lifecycle_generation().await.unwrap();
        let principal = |id, login: &str| crate::auth::model::GithubUserSummary {
            id,
            login: login.to_owned(),
            avatar_url: String::new(),
        };
        assert!(
            auth.establish_authenticated_principal_if_current(generation, principal(42, "alice"))
                .await
        );
        let alice_session = Uuid::new_v4();
        start_document_session_inner(&fixture.services, alice_session)
            .await
            .unwrap();
        let file = edit_existing_document_draft_inner(
            &fixture.services,
            EditExistingDocumentDraftRequest {
                session_id: alice_session,
                request_id: Uuid::new_v4(),
                path: "docs/guide.md".into(),
                title: "API Guide".into(),
            },
            "alice",
        )
        .await
        .unwrap()
        .document;
        stop_document_session_inner(&fixture.services, alice_session)
            .await
            .unwrap();

        assert!(
            auth.establish_authenticated_principal_if_current(generation, principal(93, "bob"))
                .await
        );
        let bob_session = Uuid::new_v4();
        let bob = start_document_session_inner(&fixture.services, bob_session)
            .await
            .unwrap();
        assert_eq!(bob.branch, "main");
        assert!(
            list_local_document_drafts_inner(&fixture.services, bob_session)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            super::get_active_draft_recovery_inner(&fixture.services, bob_session)
                .await
                .unwrap()
                .is_none()
        );
        assert!(super::switch_local_document_draft_inner(
            &fixture.services,
            bob_session,
            Some(file.change_id)
        )
        .await
        .is_err());
        assert!(save_document_draft_inner(
            &fixture.services,
            bob_session,
            Uuid::new_v4(),
            file.change_id,
            file.document_id,
            file.path.clone(),
            file.content_hash.clone(),
            "other account".into(),
        )
        .await
        .is_err());
        stop_document_session_inner(&fixture.services, bob_session)
            .await
            .unwrap();

        assert!(
            auth.establish_authenticated_principal_if_current(
                generation,
                principal(42, "renamed-alice")
            )
            .await
        );
        let return_session = Uuid::new_v4();
        let returned = start_document_session_inner(&fixture.services, return_session)
            .await
            .unwrap();
        assert_eq!(returned.branch, file.draft.branch);
        let recovered = super::get_active_draft_recovery_inner(&fixture.services, return_session)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(recovered.document.change_id, file.change_id);
        assert_eq!(recovered.document.markdown, file.markdown);
    }

    #[tokio::test]
    async fn editing_an_existing_document_creates_a_draft_and_echoes_the_request_id() {
        let fixture = DocumentServicesFixture::new();
        let session_id = Uuid::new_v4();
        start_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();
        let request_id = Uuid::new_v4();

        let response = edit_existing_document_draft_inner(
            &fixture.services,
            EditExistingDocumentDraftRequest {
                session_id,
                request_id,
                path: "docs/guide.md".into(),
                title: "API Guide".into(),
            },
            "KANCHOEUN",
        )
        .await
        .unwrap();

        assert_eq!(response.request_id, request_id);
        assert_eq!(response.document.path, "docs/guide.md");
        assert_eq!(response.document.draft.author_login, "KANCHOEUN");
        assert!(response.document.markdown.contains("# API Guide"));
        assert!(!response.document.content_hash.is_empty());
    }

    #[tokio::test]
    async fn save_command_echoes_request_id_and_reports_external_change_without_overwrite() {
        let fixture = DocumentServicesFixture::new();
        let session_id = Uuid::new_v4();
        start_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();
        let created = create_document_draft_inner(
            &fixture.services,
            CreateDocumentDraftRequest {
                session_id,
                request_id: Uuid::new_v4(),
                title: "충돌".into(),
                folder: "docs".into(),
                file_name: "충돌.md".into(),
                template_id: "builtin:blank".into(),
                separate_change: true,
            },
            "hyeeun",
        )
        .await
        .unwrap();
        let worktree = fixture
            .services
            .document_drafts
            .active_worktree(fixture.workspace_id)
            .unwrap();
        fs::write(worktree.join(&created.document.path), "external\n").unwrap();
        let request_id = Uuid::new_v4();

        let saved = save_document_draft_inner(
            &fixture.services,
            session_id,
            request_id,
            created.document.change_id,
            created.document.document_id,
            created.document.path.clone(),
            created.document.content_hash.clone(),
            "hub\n".into(),
        )
        .await
        .unwrap();

        assert_eq!(saved.request_id, request_id);
        assert!(matches!(
            saved.result,
            crate::documents::drafts::SaveDocumentResult::Conflict(_)
        ));
        assert_eq!(
            fs::read_to_string(worktree.join(&created.document.path)).unwrap(),
            "external\n"
        );
    }

    #[tokio::test]
    async fn search_rejects_an_inactive_session() {
        let fixture = DocumentServicesFixture::new();

        let error = search_documents_inner(
            &fixture.services,
            Uuid::new_v4(),
            Uuid::new_v4(),
            "api".into(),
            20,
        )
        .await
        .unwrap_err();

        assert_eq!(error.code, ErrorCode::DocumentSessionStale);
        assert_eq!(
            serde_json::to_value(&error).unwrap()["code"],
            "document_session_stale"
        );
    }

    #[tokio::test]
    async fn search_echoes_the_valid_client_request_id() {
        let fixture = DocumentServicesFixture::new();
        let session_id = Uuid::new_v4();
        let request_id = Uuid::new_v4();
        start_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();

        let response =
            search_documents_inner(&fixture.services, session_id, request_id, "api".into(), 20)
                .await
                .unwrap();

        assert_eq!(response.session_id, session_id);
        assert_eq!(response.request_id, request_id);
        let value = serde_json::to_value(&response).unwrap();
        assert_eq!(value["sessionId"], session_id.to_string());
        assert_eq!(value["requestId"], request_id.to_string());
        let invalid =
            search_documents_inner(&fixture.services, session_id, Uuid::nil(), "api".into(), 20)
                .await
                .unwrap_err();
        assert_eq!(invalid.code, ErrorCode::DocumentSessionConflict);
        stop_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn an_invalid_start_id_cannot_replace_the_active_session() {
        let fixture = DocumentServicesFixture::new();
        let session_id = Uuid::new_v4();
        start_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();

        let error = start_document_session_inner(&fixture.services, Uuid::nil())
            .await
            .unwrap_err();

        assert_eq!(error.code, ErrorCode::DocumentSessionConflict);
        assert_eq!(
            fixture
                .services
                .document_runtime
                .snapshot(session_id)
                .unwrap()
                .session_id,
            session_id
        );
        stop_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn start_requires_the_saved_workspace_to_include_repository_identity() {
        let repository = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        write_workspace(repository.path(), Uuid::new_v4());
        initialize_repository(repository.path());
        let settings = LocalSettingsService::new(MemorySettings::default());
        settings.set_current(repository.path()).unwrap();
        let services = AppServices::new(settings)
            .with_documents(DocumentRuntime::new(), cache.path().to_path_buf());
        let session_id = Uuid::new_v4();

        let error = start_document_session_inner(&services, session_id)
            .await
            .unwrap_err();

        assert_eq!(error.code, ErrorCode::WorkspaceInvalid);
        assert_eq!(
            services
                .document_runtime
                .snapshot(session_id)
                .unwrap_err()
                .code,
            ErrorCode::DocumentSessionConflict
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn start_publishes_the_client_owned_status_before_returning() {
        let fixture = DocumentServicesFixture::new();
        let request_id = Uuid::new_v4();
        let events = Arc::new(RecordedEvents::default());
        let reached = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        let services = fixture.services.clone();
        let command_events = events.clone();
        let command_reached = reached.clone();
        let command_release = release.clone();

        let command = tokio::spawn(async move {
            start_document_session_with_hook(&services, request_id, command_events, move || {
                command_reached.wait();
                command_release.wait();
            })
            .await
        });
        wait_at(reached).await;

        assert!(!command.is_finished());
        assert!(events.snapshot().iter().any(|event| matches!(
            &event.event,
            DocumentEvent::IndexStatusChanged { session_id, status: IndexStatus::Preparing { .. } }
                if *session_id == request_id
        )));

        wait_at(release).await;
        let snapshot = command.await.unwrap().unwrap();
        assert_eq!(snapshot.session_id, request_id);
        stop_document_session_inner(&fixture.services, request_id)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn reconcile_before_start_result_has_a_newer_revision_than_the_start_snapshot() {
        let fixture = DocumentServicesFixture::new();
        let session_id = Uuid::new_v4();
        let events = Arc::new(RecordedEvents::default());
        let services = fixture.services.clone();
        let hook_events = events.clone();
        let waiting_events = hook_events.clone();

        let snapshot = start_document_session_with_async_hook(
            &fixture.services,
            session_id,
            events,
            move || async move {
                services.document_runtime.refresh(session_id).await.unwrap();
                tokio::time::timeout(Duration::from_secs(1), async {
                    loop {
                        if waiting_events.snapshot().iter().any(|event| {
                            matches!(
                                event.event,
                                DocumentEvent::IndexStatusChanged {
                                    session_id: id,
                                    status: IndexStatus::Ready,
                                } if id == session_id
                            )
                        }) {
                            break;
                        }
                        tokio::task::yield_now().await;
                    }
                })
                .await
                .unwrap();
            },
        )
        .await
        .unwrap();

        let ready_revision = hook_events
            .snapshot()
            .iter()
            .filter_map(|event| {
                matches!(
                    event.event,
                    DocumentEvent::IndexStatusChanged {
                        session_id: id,
                        status: IndexStatus::Ready,
                    } if id == session_id
                )
                .then_some(event.revision)
            })
            .max()
            .unwrap();
        assert!(ready_revision > snapshot.revision);

        stop_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stopped_generation_cannot_publish_or_mutate_a_reused_session_id() {
        let fixture = DocumentServicesFixture::new();
        let session_id = Uuid::new_v4();
        let events = Arc::new(RecordedEvents::default());
        start_document_session_with_hook(&fixture.services, session_id, events.clone(), || {})
            .await
            .unwrap();
        let reached = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        let command_reached = reached.clone();
        let command_release = release.clone();
        let services = fixture.services.clone();

        let read = tokio::spawn(async move {
            read_document_with_completion_hook(
                &services,
                session_id,
                read_request_id(),
                "docs/guide.md".into(),
                move || {
                    command_reached.wait();
                    command_release.wait();
                },
            )
            .await
        });
        wait_at(reached).await;
        stop_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();
        start_document_session_with_hook(&fixture.services, session_id, events.clone(), || {})
            .await
            .unwrap();
        events.clear();

        wait_at(release).await;
        let error = read.await.unwrap().unwrap_err();

        assert_eq!(error.code, ErrorCode::DocumentSessionStale);
        assert_eq!(
            fixture
                .services
                .document_runtime
                .snapshot(session_id)
                .unwrap()
                .last_opened_path,
            None
        );
        assert!(!events
            .snapshot()
            .iter()
            .any(|event| matches!(event.event, DocumentEvent::OpenDocumentChanged { .. })));
        stop_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn stopping_a_session_releases_its_emitter_and_rejects_every_adapter_command() {
        let fixture = DocumentServicesFixture::new();
        let session_id = Uuid::new_v4();
        let events = Arc::new(RecordedEvents::default());
        start_document_session_with_hook(&fixture.services, session_id, events.clone(), || {})
            .await
            .unwrap();
        assert_eq!(Arc::strong_count(&events), 2);

        stop_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();

        assert_eq!(Arc::strong_count(&events), 1);
        let refresh = refresh_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap_err();
        let search = search_documents_inner(
            &fixture.services,
            session_id,
            Uuid::new_v4(),
            "api".into(),
            20,
        )
        .await
        .unwrap_err();
        let read = read_document_inner(
            &fixture.services,
            session_id,
            read_request_id(),
            "docs/guide.md".into(),
        )
        .await
        .unwrap_err();
        let asset = read_document_asset_inner(
            &fixture.services,
            session_id,
            "docs/guide.md".into(),
            "images/map.png".into(),
        )
        .await
        .unwrap_err();
        let history = list_document_history_inner(
            &fixture.services,
            session_id,
            "docs/guide.md".into(),
            None,
        )
        .await
        .unwrap_err();
        let version = read_document_version_inner(
            &fixture.services,
            session_id,
            read_request_id(),
            "0000000000000000000000000000000000000000".into(),
            "docs/guide.md".into(),
        )
        .await
        .unwrap_err();

        for error in [refresh, search, read, asset, history, version] {
            assert_eq!(error.code, ErrorCode::DocumentSessionStale);
        }
    }

    #[tokio::test]
    async fn replacing_a_session_drops_the_previous_emitter() {
        let fixture = DocumentServicesFixture::new();
        let first_id = Uuid::new_v4();
        let second_id = Uuid::new_v4();
        let first_events = Arc::new(RecordedEvents::default());
        let second_events = Arc::new(RecordedEvents::default());
        start_document_session_with_hook(&fixture.services, first_id, first_events.clone(), || {})
            .await
            .unwrap();
        assert_eq!(Arc::strong_count(&first_events), 2);

        start_document_session_with_hook(
            &fixture.services,
            second_id,
            second_events.clone(),
            || {},
        )
        .await
        .unwrap();

        assert_eq!(Arc::strong_count(&first_events), 1);
        assert_eq!(Arc::strong_count(&second_events), 2);
        assert!(second_events
            .snapshot()
            .iter()
            .all(|event| super::document_event_session_id(&event.event) == second_id));
        stop_document_session_inner(&fixture.services, second_id)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn aborting_start_while_waiting_for_the_old_listener_cleans_exact_pending_ownership() {
        let fixture = DocumentServicesFixture::new();
        let first_id = Uuid::new_v4();
        let second_id = Uuid::new_v4();
        let first_events = Arc::new(RecordedEvents::default());
        let second_events = Arc::new(RecordedEvents::default());
        start_document_session_with_hook(&fixture.services, first_id, first_events.clone(), || {})
            .await
            .unwrap();
        let reached = Arc::new(Semaphore::new(0));
        let release = Arc::new(Semaphore::new(0));
        let services = fixture.services.clone();
        let command_events = second_events.clone();
        let command_reached = reached.clone();
        let command_release = release.clone();

        let command = tokio::spawn(async move {
            start_document_session_with_boundaries(
                &services,
                second_id,
                command_events,
                || {},
                StartDocumentSessionTestBoundaries {
                    before_previous_listener_wait: Some((command_reached, command_release)),
                    after_runtime_reservation: None,
                },
            )
            .await
        });
        reached.acquire().await.unwrap().forget();

        command.abort();
        assert!(command.await.unwrap_err().is_cancelled());
        release.add_permits(1);

        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if Arc::strong_count(&first_events) == 1
                    && Arc::strong_count(&second_events) == 1
                    && fixture
                        .services
                        .document_runtime
                        .snapshot(first_id)
                        .is_err()
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();

        start_document_session_inner(&fixture.services, second_id)
            .await
            .unwrap();
        stop_document_session_inner(&fixture.services, second_id)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn aborting_start_after_runtime_reservation_stops_only_that_generation_and_emitter() {
        let fixture = DocumentServicesFixture::new();
        let session_id = Uuid::new_v4();
        let events = Arc::new(RecordedEvents::default());
        let reached = Arc::new(Semaphore::new(0));
        let release = Arc::new(Semaphore::new(0));
        let services = fixture.services.clone();
        let command_events = events.clone();
        let command_reached = reached.clone();
        let command_release = release.clone();

        let command = tokio::spawn(async move {
            start_document_session_with_boundaries(
                &services,
                session_id,
                command_events,
                || {},
                StartDocumentSessionTestBoundaries {
                    before_previous_listener_wait: None,
                    after_runtime_reservation: Some((command_reached, command_release)),
                },
            )
            .await
        });
        reached.acquire().await.unwrap().forget();

        command.abort();
        assert!(command.await.unwrap_err().is_cancelled());
        release.add_permits(1);

        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if Arc::strong_count(&events) == 1
                    && fixture
                        .services
                        .document_runtime
                        .snapshot(session_id)
                        .is_err()
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();

        start_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();
        stop_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn lag_recovery_discards_through_the_barrier_before_forwarding_a_concurrent_event() {
        let fixture = DocumentServicesFixture::new();
        let session_id = Uuid::new_v4();
        start_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();
        let context = fixture
            .services
            .document_sessions
            .active_context(session_id)
            .unwrap();
        let generation = fixture
            .services
            .document_sessions
            .active_generation(&context)
            .unwrap();
        let runtime = &fixture.services.document_runtime;
        let mut receiver = runtime.subscribe();
        for _ in 0..65 {
            runtime.publish_resync_barrier(generation).unwrap();
        }
        assert!(matches!(
            receiver.recv().await,
            Err(tokio::sync::broadcast::error::RecvError::Lagged(_))
        ));
        let (queue, mut queued) = mpsc::unbounded_channel();
        let cancellation = CancellationToken::new();

        assert!(
            recover_lagged_document_events(
                &mut receiver,
                &context,
                &queue,
                &cancellation,
                runtime,
                generation,
                || runtime
                    .set_open_document(session_id, "docs/guide.md")
                    .unwrap(),
            )
            .await
        );

        let failed = queued.recv().await.unwrap();
        let resynced = queued.recv().await.unwrap();
        let post_barrier = published_event(&context, receiver.recv().await.unwrap()).unwrap();
        assert!(matches!(failed.event, DocumentEvent::Failed { .. }));
        assert!(matches!(resynced.event, DocumentEvent::Resynced { .. }));
        assert!(matches!(
            post_barrier.event,
            DocumentEvent::OpenDocumentChanged { ref path, .. } if path == "docs/guide.md"
        ));
        assert!(failed.revision < resynced.revision);
        assert!(resynced.revision < post_barrier.revision);

        stop_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn same_uuid_replacement_wins_over_every_retained_operation_error() {
        let fixture = DocumentServicesFixture::new();
        let session_id = Uuid::new_v4();
        let budget = Duration::from_secs(10);
        tokio::time::timeout(
            budget,
            start_document_session_inner(&fixture.services, session_id),
        )
        .await
        .expect("initial document session startup timed out")
        .unwrap();
        tokio::time::timeout(
            budget,
            fixture.services.document_runtime.stop_session(session_id),
        )
        .await
        .expect("initial runtime shutdown timed out")
        .unwrap();

        // A checkpoint can arrive before the driver waits for the remaining
        // arrivals, stops the stale session, and starts its replacement. Cover
        // those three phase budgets plus scheduling margin, still bounded.
        let release_budget = budget * 4;
        let (reached, mut arrivals) = mpsc::unbounded_channel();
        let (search_checkpoint, search_release) =
            retained_operation_checkpoint("search", reached.clone(), release_budget);
        let (read_checkpoint, read_release) =
            retained_operation_checkpoint("read", reached.clone(), release_budget);
        let (asset_checkpoint, asset_release) =
            retained_operation_checkpoint("asset", reached.clone(), release_budget);
        let (history_checkpoint, history_release) =
            retained_operation_checkpoint("history", reached.clone(), release_budget);
        let (version_checkpoint, version_release) =
            retained_operation_checkpoint("version", reached, release_budget);
        let search = {
            let services = fixture.services.clone();
            tokio::spawn(async move {
                search_documents_with_completion_hook(
                    &services,
                    session_id,
                    Uuid::new_v4(),
                    "api".into(),
                    20,
                    search_checkpoint,
                )
                .await
            })
        };
        let read = {
            let services = fixture.services.clone();
            tokio::spawn(async move {
                read_document_with_completion_hook(
                    &services,
                    session_id,
                    read_request_id(),
                    "docs/missing.md".into(),
                    read_checkpoint,
                )
                .await
            })
        };
        let asset = {
            let services = fixture.services.clone();
            tokio::spawn(async move {
                read_document_asset_with_completion_hook(
                    &services,
                    session_id,
                    "docs/missing.md".into(),
                    "missing.png".into(),
                    asset_checkpoint,
                )
                .await
            })
        };
        let history = {
            let services = fixture.services.clone();
            tokio::spawn(async move {
                list_document_history_with_completion_hook(
                    &services,
                    session_id,
                    "docs/missing.md".into(),
                    None,
                    history_checkpoint,
                )
                .await
            })
        };
        let version = {
            let services = fixture.services.clone();
            tokio::spawn(async move {
                read_document_version_with_completion_hook(
                    &services,
                    session_id,
                    read_request_id(),
                    "0000000000000000000000000000000000000000".into(),
                    "docs/missing.md".into(),
                    version_checkpoint,
                )
                .await
            })
        };

        wait_for_retained_operations(
            &mut arrivals,
            &["search", "read", "asset", "history", "version"],
            budget,
        )
        .await
        .unwrap();
        assert_eq!(
            tokio::time::timeout(
                budget,
                stop_document_session_inner(&fixture.services, session_id)
            )
            .await
            .expect("stale session shutdown timed out")
            .unwrap_err()
            .code,
            ErrorCode::DocumentSessionStale
        );
        tokio::time::timeout(
            budget,
            start_document_session_inner(&fixture.services, session_id),
        )
        .await
        .expect("replacement session startup timed out")
        .unwrap();
        for (name, release) in [
            ("search", search_release),
            ("read", read_release),
            ("asset", asset_release),
            ("history", history_release),
            ("version", version_release),
        ] {
            release
                .send(())
                .unwrap_or_else(|_| panic!("retained operation {name} exited before release"));
        }

        macro_rules! assert_stale {
            ($name:literal, $operation:expr) => {
                assert_eq!(
                    tokio::time::timeout(budget, $operation)
                        .await
                        .expect(concat!($name, " completion timed out"))
                        .unwrap()
                        .unwrap_err()
                        .code,
                    ErrorCode::DocumentSessionStale
                );
            };
        }
        assert_stale!("search", search);
        assert_stale!("read", read);
        assert_stale!("asset", asset);
        assert_stale!("history", history);
        assert_stale!("version", version);
        tokio::time::timeout(
            budget,
            stop_document_session_inner(&fixture.services, session_id),
        )
        .await
        .expect("replacement session cleanup timed out")
        .unwrap();
    }

    #[tokio::test]
    async fn reads_use_only_the_active_workspace_boundaries() {
        let fixture = DocumentServicesFixture::new();
        let session_id = Uuid::new_v4();
        start_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();

        let content = read_document_inner(
            &fixture.services,
            session_id,
            read_request_id(),
            "docs/guide.md".into(),
        )
        .await
        .unwrap();
        assert_eq!(content.summary.title, "API Guide");
        assert_eq!(
            content.last_commit.as_ref().unwrap().message,
            "docs: add guide"
        );

        let asset = read_document_asset_inner(
            &fixture.services,
            session_id,
            "docs/guide.md".into(),
            "images/map.png".into(),
        )
        .await
        .unwrap();
        assert!(
            matches!(asset, DocumentAsset::Raster { mime_type, .. } if mime_type == "image/png")
        );

        let history = list_document_history_inner(
            &fixture.services,
            session_id,
            "docs/guide.md".into(),
            None,
        )
        .await
        .unwrap();
        assert_eq!(history.items.len(), 1);
        let version = read_document_version_inner(
            &fixture.services,
            session_id,
            read_request_id(),
            history.items[0].commit_oid.clone(),
            history.items[0].path_at_commit.clone(),
        )
        .await
        .unwrap();
        assert_eq!(version.summary.title, "API Guide");

        stop_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn version_reads_require_an_exact_pair_issued_by_the_exact_session_context() {
        let fixture = DocumentServicesFixture::new();
        let session_id = Uuid::new_v4();
        start_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();
        let history = list_document_history_inner(
            &fixture.services,
            session_id,
            "docs/guide.md".into(),
            None,
        )
        .await
        .unwrap();
        let issued = history.items.first().unwrap();

        let guessed = read_document_version_inner(
            &fixture.services,
            session_id,
            read_request_id(),
            issued.commit_oid.clone(),
            "docs/other.md".into(),
        )
        .await
        .unwrap_err();
        assert_eq!(guessed.code, ErrorCode::DocumentHistoryInvalid);

        let issued_commit = issued.commit_oid.clone();
        let issued_path = issued.path_at_commit.clone();
        stop_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();
        start_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();
        let replacement = read_document_version_inner(
            &fixture.services,
            session_id,
            read_request_id(),
            issued_commit,
            issued_path,
        )
        .await
        .unwrap_err();
        assert_eq!(replacement.code, ErrorCode::DocumentHistoryInvalid);

        stop_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn repository_dot_root_uses_the_reader_and_history_portable_path_semantics() {
        let repository = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let workspace_id = Uuid::new_v4();
        write_workspace_with_document_root(repository.path(), workspace_id, ".");
        initialize_repository(repository.path());
        let settings = LocalSettingsService::new(MemorySettings::default());
        settings
            .set_current_for_repository(
                repository.path(),
                KnowledgeRepository {
                    id: "R_kgDOExample".into(),
                    full_name: REPOSITORY_FULL_NAME.into(),
                },
            )
            .unwrap();
        let services = AppServices::new(settings)
            .with_documents(DocumentRuntime::new(), cache.path().to_path_buf());
        let session_id = Uuid::new_v4();
        start_document_session_inner(&services, session_id)
            .await
            .unwrap();

        let history =
            list_document_history_inner(&services, session_id, "docs/guide.md".into(), None)
                .await
                .unwrap();
        let version = read_document_version_inner(
            &services,
            session_id,
            read_request_id(),
            history.items[0].commit_oid.clone(),
            history.items[0].path_at_commit.clone(),
        )
        .await
        .unwrap();
        assert_eq!(version.summary.path, "docs/guide.md");

        stop_document_session_inner(&services, session_id)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn an_issued_rename_version_may_precede_the_current_document_root() {
        let fixture = DocumentServicesFixture::new();
        let document_id = Uuid::new_v4();
        fs::create_dir_all(fixture._repository.path().join("legacy")).unwrap();
        fs::write(
            fixture._repository.path().join("legacy/renamed.md"),
            format!("---\nokf_hub_id: {document_id}\ntitle: Renamed\n---\n\n# Renamed\n"),
        )
        .unwrap();
        commit_all(fixture._repository.path(), "docs: add legacy document");
        fs::rename(
            fixture._repository.path().join("legacy/renamed.md"),
            fixture._repository.path().join("docs/renamed.md"),
        )
        .unwrap();
        commit_all(
            fixture._repository.path(),
            "docs: move document into current root",
        );
        let session_id = Uuid::new_v4();
        start_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();

        let history = list_document_history_inner(
            &fixture.services,
            session_id,
            "docs/renamed.md".into(),
            None,
        )
        .await
        .unwrap();
        let legacy = history
            .items
            .iter()
            .find(|item| item.path_at_commit == "legacy/renamed.md")
            .unwrap();
        let version = read_document_version_inner(
            &fixture.services,
            session_id,
            read_request_id(),
            legacy.commit_oid.clone(),
            legacy.path_at_commit.clone(),
        )
        .await
        .unwrap();
        assert_eq!(version.summary.path, "legacy/renamed.md");

        stop_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn v2_history_round_trip_reads_reincluded_versions_but_never_issues_excluded_rename_paths(
    ) {
        use crate::workspace::model::{
            FolderScopeAction, FolderScopeRule, GithubRepositoryRef, WorkspaceDocument,
        };
        let fixture = DocumentServicesFixture::new();
        let root = fixture._repository.path();
        let config = root.join(".okf/workspace.yml");
        let mut document = WorkspaceDocument::parse(&fs::read_to_string(&config).unwrap())
            .unwrap()
            .to_v2_for_editing(&GithubRepositoryRef {
                id: "R_kgDOExample".into(),
                full_name: REPOSITORY_FULL_NAME.into(),
                extra: Default::default(),
            })
            .unwrap();
        let rules = document.config.documents.repositories[0]
            .rules
            .as_mut()
            .unwrap();
        for (path, action) in [
            ("docs/private", FolderScopeAction::Exclude),
            ("docs/private/public", FolderScopeAction::Include),
        ] {
            rules.push(FolderScopeRule {
                path: path.into(),
                action,
                extra: Default::default(),
            });
        }
        fs::write(config, document.to_yaml().unwrap()).unwrap();
        fs::create_dir_all(root.join("docs/private/public")).unwrap();
        let doc_id = Uuid::new_v4();
        let original = format!("---\nokf_hub_id: {doc_id}\ntitle: History\n---\n# Previous body\n");
        fs::write(root.join("docs/private/old.md"), &original).unwrap();
        let excluded_commit = commit_all(root, "add excluded historical path");
        fs::rename(
            root.join("docs/private/old.md"),
            root.join("docs/private/public/history.md"),
        )
        .unwrap();
        let allowed_commit = commit_all(root, "move to re-included folder");
        fs::write(
            root.join("docs/private/public/history.md"),
            original.replace("Previous body", "Current body"),
        )
        .unwrap();
        commit_all(root, "update included document");
        let id = Uuid::new_v4();
        start_document_session_inner(&fixture.services, id)
            .await
            .unwrap();
        let page = list_document_history_inner(
            &fixture.services,
            id,
            "docs/private/public/history.md".into(),
            None,
        )
        .await
        .unwrap();
        assert!(page
            .items
            .iter()
            .all(|item| item.path_at_commit != "docs/private/old.md"));
        let item = page
            .items
            .iter()
            .find(|item| item.commit_oid == allowed_commit)
            .unwrap();
        let version = read_document_version_inner(
            &fixture.services,
            id,
            read_request_id(),
            item.commit_oid.clone(),
            item.path_at_commit.clone(),
        )
        .await
        .unwrap();
        assert!(version.markdown.contains("Previous body"));
        assert!(read_document_version_inner(
            &fixture.services,
            id,
            read_request_id(),
            excluded_commit,
            "docs/private/old.md".into()
        )
        .await
        .is_err());
        stop_document_session_inner(&fixture.services, id)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn repeated_reads_persist_selection_without_re_emitting_it() {
        let fixture = DocumentServicesFixture::new();
        let session_id = Uuid::new_v4();
        let events = Arc::new(RecordedEvents::default());
        start_document_session_with_hook(&fixture.services, session_id, events.clone(), || {})
            .await
            .unwrap();
        events.clear();

        read_document_inner(
            &fixture.services,
            session_id,
            read_request_id(),
            "docs/guide.md".into(),
        )
        .await
        .unwrap();
        read_document_inner(
            &fixture.services,
            session_id,
            read_request_id(),
            "docs/guide.md".into(),
        )
        .await
        .unwrap();

        assert_eq!(
            events
                .snapshot()
                .iter()
                .filter(|event| matches!(event.event, DocumentEvent::OpenDocumentChanged { .. }))
                .count(),
            1
        );
        stop_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn older_read_completing_last_cannot_reclaim_live_or_restored_selection() {
        let fixture = DocumentServicesFixture::new();
        let session_id = Uuid::new_v4();
        let events = Arc::new(RecordedEvents::default());
        start_document_session_with_hook(&fixture.services, session_id, events.clone(), || {})
            .await
            .unwrap();
        events.clear();

        let older_reached = Arc::new(Barrier::new(2));
        let older_release = Arc::new(Barrier::new(2));
        let older_request_id = Uuid::new_v4().to_string();
        let newer_request_id = Uuid::new_v4().to_string();
        let services = fixture.services.clone();
        let command_reached = older_reached.clone();
        let command_release = older_release.clone();
        let older = tokio::spawn(async move {
            read_document_with_completion_hook(
                &services,
                session_id,
                older_request_id,
                "docs/guide.md".into(),
                move || {
                    command_reached.wait();
                    command_release.wait();
                },
            )
            .await
        });
        wait_at(older_reached).await;

        read_document_inner(
            &fixture.services,
            session_id,
            newer_request_id,
            "docs/other.md".into(),
        )
        .await
        .unwrap();
        wait_at(older_release).await;
        older.await.unwrap().unwrap();

        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if events.snapshot().iter().any(|event| {
                    matches!(
                        &event.event,
                        DocumentEvent::OpenDocumentChanged { path, .. }
                            if path == "docs/other.md"
                    )
                }) {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();

        let live_path = fixture
            .services
            .document_runtime
            .snapshot(session_id)
            .unwrap()
            .last_opened_path;
        let open_events = events
            .snapshot()
            .into_iter()
            .filter_map(|event| match event.event {
                DocumentEvent::OpenDocumentChanged { path, .. } => Some(path),
                _ => None,
            })
            .collect::<Vec<_>>();
        stop_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();

        let restart_id = Uuid::new_v4();
        let restored = start_document_session_inner(&fixture.services, restart_id)
            .await
            .unwrap();
        stop_document_session_inner(&fixture.services, restart_id)
            .await
            .unwrap();

        assert_eq!(live_path.as_deref(), Some("docs/other.md"));
        assert_eq!(restored.last_opened_path.as_deref(), Some("docs/other.md"));
        assert_eq!(open_events, ["docs/other.md"]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn duplicate_read_request_ids_cannot_let_the_older_invocation_win() {
        let fixture = DocumentServicesFixture::new();
        let session_id = Uuid::new_v4();
        let request_id = Uuid::new_v4().to_string();
        let older_request_id = request_id.clone();
        start_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();
        let older_reached = Arc::new(Barrier::new(2));
        let older_release = Arc::new(Barrier::new(2));
        let services = fixture.services.clone();
        let command_reached = older_reached.clone();
        let command_release = older_release.clone();

        let older = tokio::spawn(async move {
            read_document_with_completion_hook(
                &services,
                session_id,
                older_request_id,
                "docs/guide.md".into(),
                move || {
                    command_reached.wait();
                    command_release.wait();
                },
            )
            .await
        });
        wait_at(older_reached).await;
        read_document_inner(
            &fixture.services,
            session_id,
            request_id,
            "docs/other.md".into(),
        )
        .await
        .unwrap();
        wait_at(older_release).await;
        older.await.unwrap().unwrap();

        assert_eq!(
            fixture
                .services
                .document_runtime
                .snapshot(session_id)
                .unwrap()
                .last_opened_path
                .as_deref(),
            Some("docs/other.md")
        );
        stop_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn newer_historical_read_prevents_an_older_current_read_from_persisting() {
        let fixture = DocumentServicesFixture::new();
        let session_id = Uuid::new_v4();
        let events = Arc::new(RecordedEvents::default());
        start_document_session_with_hook(&fixture.services, session_id, events.clone(), || {})
            .await
            .unwrap();
        let history = list_document_history_inner(
            &fixture.services,
            session_id,
            "docs/guide.md".into(),
            None,
        )
        .await
        .unwrap();
        let version = history.items.first().unwrap().clone();
        events.clear();
        let older_reached = Arc::new(Barrier::new(2));
        let older_release = Arc::new(Barrier::new(2));
        let services = fixture.services.clone();
        let command_reached = older_reached.clone();
        let command_release = older_release.clone();

        let older = tokio::spawn(async move {
            read_document_with_completion_hook(
                &services,
                session_id,
                read_request_id(),
                "docs/guide.md".into(),
                move || {
                    command_reached.wait();
                    command_release.wait();
                },
            )
            .await
        });
        wait_at(older_reached).await;
        read_document_version_inner(
            &fixture.services,
            session_id,
            read_request_id(),
            version.commit_oid,
            version.path_at_commit,
        )
        .await
        .unwrap();
        wait_at(older_release).await;
        older.await.unwrap().unwrap();

        assert_eq!(
            fixture
                .services
                .document_runtime
                .snapshot(session_id)
                .unwrap()
                .last_opened_path,
            None
        );
        assert!(!events
            .snapshot()
            .iter()
            .any(|event| matches!(event.event, DocumentEvent::OpenDocumentChanged { .. })));
        stop_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn a_new_session_restores_only_the_valid_cached_document_path() {
        let fixture = DocumentServicesFixture::new();
        let first_id = Uuid::new_v4();
        start_document_session_inner(&fixture.services, first_id)
            .await
            .unwrap();
        read_document_inner(
            &fixture.services,
            first_id,
            read_request_id(),
            "docs/guide.md".into(),
        )
        .await
        .unwrap();
        stop_document_session_inner(&fixture.services, first_id)
            .await
            .unwrap();

        let second_id = Uuid::new_v4();
        let restored = start_document_session_inner(&fixture.services, second_id)
            .await
            .unwrap();

        assert_eq!(restored.last_opened_path.as_deref(), Some("docs/guide.md"));
        stop_document_session_inner(&fixture.services, second_id)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn asset_paths_cannot_escape_and_unissued_versions_are_rejected() {
        let fixture = DocumentServicesFixture::new();
        let session_id = Uuid::new_v4();
        start_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();

        let asset = read_document_asset_inner(
            &fixture.services,
            session_id,
            "docs/guide.md".into(),
            "../../.okf/workspace.yml".into(),
        )
        .await
        .unwrap_err();
        let version = read_document_version_inner(
            &fixture.services,
            session_id,
            read_request_id(),
            "0000000000000000000000000000000000000000".into(),
            ".okf/workspace.yml".into(),
        )
        .await
        .unwrap_err();

        assert_eq!(asset.code, ErrorCode::DocumentPathInvalid);
        assert_eq!(version.code, ErrorCode::DocumentHistoryInvalid);
        stop_document_session_inner(&fixture.services, session_id)
            .await
            .unwrap();
    }

    #[test]
    fn asset_paths_use_git_slashes_on_every_platform() {
        for (document, asset, expected) in [
            ("docs/view.html", "public.css", "docs/public.css"),
            ("docs/product/view.html", "../public.css", "docs/public.css"),
            (
                "docs/view.html",
                "./styles/theme.css",
                "docs/styles/theme.css",
            ),
            ("view.html", "styles/theme.css", "styles/theme.css"),
            ("docs/기획/view.html", "../공통.css", "docs/공통.css"),
        ] {
            assert_eq!(
                super::resolve_asset_path(document, asset).unwrap(),
                expected
            );
        }
    }

    #[test]
    fn asset_path_serialization_does_not_allow_repository_escape() {
        for asset in ["../../secret.css", "/secret.css", "..\\secret.css"] {
            assert!(super::resolve_asset_path("docs/view.html", asset).is_err());
        }
    }

    #[tokio::test]
    async fn pr_preview_never_fetches_excluded_or_outside_scope_documents() {
        use super::{DocumentWorkspace, PullRequestChangedFile};
        let root = tempfile::tempdir().unwrap();
        let scope = DocumentWorkspace {
            scope_policy: None,
            workspace_id: Uuid::new_v4(),
            repository_root: root.path().into(),
            document_roots: vec!["docs".into()],
            excluded_paths: vec!["docs/private".into()],
            additional_repositories: vec![],
            source_config: None,
            registered_guard: None,
            cache_path: root.path().join("unused.sqlite3"),
        };
        let (github, requests) = crate::github::automation_test_support::fixture(vec![]);
        let files = [
            "docs/private/secret.md",
            "outside/secret.md",
            "docs/../secret.md",
        ]
        .map(|path| PullRequestChangedFile {
            filename: path.into(),
            status: "added".into(),
            previous_filename: None,
        });
        let documents =
            super::read_planning_pr_documents(&github, "acme/docs", &scope, "base", "head", &files)
                .await
                .unwrap();
        assert!(documents.is_empty());
        assert!(requests.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn v2_pr_preview_and_history_guard_honor_reinclusion_without_local_files() {
        use super::{DocumentWorkspace, PullRequestChangedFile};
        use base64::Engine;
        let root = tempfile::tempdir().unwrap();
        let repository:crate::workspace::model::DocumentRepository=serde_yaml_ng::from_str("repository: {id: R_DOCS, full_name: acme/docs}\nrules:\n - {path: docs, action: include}\n - {path: docs/private, action: exclude}\n - {path: docs/private/public, action: include}\n - {path: docs/private/public/secret, action: exclude}\n").unwrap();
        let policy = repository.scope_policy();
        let scope = DocumentWorkspace {
            scope_policy: Some(policy.clone()),
            workspace_id: Uuid::new_v4(),
            repository_root: root.path().into(),
            document_roots: policy.discovery_roots(),
            excluded_paths: vec![],
            additional_repositories: vec![],
            source_config: None,
            registered_guard: None,
            cache_path: root.path().join("unused"),
        };
        let text = |source: &str| serde_json::json!({"type":"file","encoding":"base64","content":base64::engine::general_purpose::STANDARD.encode(source)});
        let (github,requests)=crate::github::automation_test_support::fixture(vec![
            ("/repos/acme/docs/contents/docs/private/public/new.md",text("# ReIncluded")),
            ("/repos/acme/docs/contents/docs/private/public/new.html",text("<link rel=\"stylesheet\" href=\"../hidden.css\"><link rel=\"stylesheet\" href=\"visible.css\">")),
            ("/repos/acme/docs/contents/docs/private/public/visible.css",text("h1{color:green}")),
        ]);
        let files = [
            "docs/private/public/new.md",
            "docs/private/hidden.md",
            "docs/private/public/secret/new.md",
        ]
        .map(|path| PullRequestChangedFile {
            filename: path.into(),
            status: "added".into(),
            previous_filename: None,
        });
        let documents =
            super::read_planning_pr_documents(&github, "acme/docs", &scope, "base", "head", &files)
                .await
                .unwrap();
        assert_eq!(documents.len(), 1);
        assert!(documents[0]
            .companion_html
            .as_ref()
            .unwrap()
            .contains("color:green"));
        assert!(!documents[0]
            .companion_html
            .as_ref()
            .unwrap()
            .contains("hidden.css"));
        let resolved = scope.resolve_path("docs/private/public/new.md").unwrap();
        assert!(!resolved.excludes("docs/private/public/new.md"));
        assert!(resolved.excludes("docs/private/old-name.md"));
        assert!(resolved.excludes("docs/private/public/secret/old-name.md"));
        assert!(requests
            .lock()
            .unwrap()
            .iter()
            .all(|(url, body)| !url.contains("hidden")
                && !url.contains("/secret/")
                && body.is_none()));
    }

    #[tokio::test]
    async fn pr_preview_keeps_new_documents_but_never_fetches_excluded_companions_or_css() {
        use super::{DocumentWorkspace, PullRequestChangedFile};
        use base64::Engine;
        let root = tempfile::tempdir().unwrap();
        let scope = DocumentWorkspace {
            scope_policy: None,
            workspace_id: Uuid::new_v4(),
            repository_root: root.path().into(),
            document_roots: vec!["docs".into()],
            excluded_paths: vec!["docs/private".into(), "docs/no-companion.html".into()],
            additional_repositories: vec![],
            source_config: None,
            registered_guard: None,
            cache_path: root.path().join("unused.sqlite3"),
        };
        let text = |source: &str| serde_json::json!({"type":"file","encoding":"base64","content":base64::engine::general_purpose::STANDARD.encode(source)});
        let (github, requests) = crate::github::automation_test_support::fixture(vec![
            ("/repos/acme/docs/contents/docs/new.md",text("# New remote document")),
            ("/repos/acme/docs/contents/docs/new.html",text("<html><head><link rel=\"stylesheet\" href=\"private/secret.css\"><link rel=\"stylesheet\" href=\"public.css\"></head><body><h1>New</h1></body></html>")),
            ("/repos/acme/docs/contents/docs/public.css",text("h1 { color: red; }")),
            ("/repos/acme/docs/contents/docs/no-companion.md",text("# No companion")),
        ]);
        let files = ["docs/new.md", "docs/no-companion.md"].map(|path| PullRequestChangedFile {
            filename: path.into(),
            status: "added".into(),
            previous_filename: None,
        });
        let documents =
            super::read_planning_pr_documents(&github, "acme/docs", &scope, "base", "head", &files)
                .await
                .unwrap();
        assert_eq!(documents.len(), 2);
        let allowed = documents
            .iter()
            .find(|doc| doc.path == "docs/new.md")
            .unwrap();
        assert_eq!(
            allowed.head_markdown.as_deref(),
            Some("# New remote document")
        );
        let html = allowed.companion_html.as_deref().unwrap();
        assert!(html.contains("color: red"));
        assert!(!html.contains("secret.css"));
        assert!(documents
            .iter()
            .find(|doc| doc.path == "docs/no-companion.md")
            .unwrap()
            .companion_html
            .is_none());
        assert_eq!(requests.lock().unwrap().len(), 4);
    }

    #[test]
    fn groups_paired_markdown_and_html_files_in_planning_pull_requests() {
        use crate::github::model::PullRequestChangedFile;
        let files = vec![
            PullRequestChangedFile {
                filename: "docs/product/roadmap-v2.md".into(),
                status: "modified".into(),
                previous_filename: None,
            },
            PullRequestChangedFile {
                filename: "docs/product/roadmap-v2.html".into(),
                status: "modified".into(),
                previous_filename: None,
            },
            PullRequestChangedFile {
                filename: "docs/_assets/okf-doc.css".into(),
                status: "added".into(),
                previous_filename: None,
            },
            PullRequestChangedFile {
                filename: ".okf/templates/human-view.html".into(),
                status: "added".into(),
                previous_filename: None,
            },
        ];

        let grouped = super::group_planning_pr_document_targets(&files);
        assert_eq!(grouped.len(), 1);
        assert_eq!(grouped[0].md_path, "docs/product/roadmap-v2.md");
        assert_eq!(
            grouped[0].html_path.as_deref(),
            Some("docs/product/roadmap-v2.html")
        );
        assert_eq!(grouped[0].status, "modified");
    }

    #[test]
    fn prioritizes_spec_documents_with_html_before_auxiliary_index_and_log_files() {
        use crate::github::model::PullRequestChangedFile;
        let files = vec![
            PullRequestChangedFile {
                filename: "docs/index.md".into(),
                status: "modified".into(),
                previous_filename: None,
            },
            PullRequestChangedFile {
                filename: "docs/index.html".into(),
                status: "modified".into(),
                previous_filename: None,
            },
            PullRequestChangedFile {
                filename: "AGENTS.html".into(),
                status: "modified".into(),
                previous_filename: None,
            },
            PullRequestChangedFile {
                filename: ".OKF/templates/human-view.html".into(),
                status: "modified".into(),
                previous_filename: None,
            },
            PullRequestChangedFile {
                filename: "docs/product/zebra-spec.md".into(),
                status: "modified".into(),
                previous_filename: None,
            },
            PullRequestChangedFile {
                filename: "docs/log.md".into(),
                status: "modified".into(),
                previous_filename: None,
            },
            PullRequestChangedFile {
                filename: "docs/product/roadmap-v2.html".into(),
                status: "modified".into(),
                previous_filename: None,
            },
            PullRequestChangedFile {
                filename: "docs/product/roadmap-v2.md".into(),
                status: "modified".into(),
                previous_filename: None,
            },
        ];

        let grouped = super::group_planning_pr_document_targets(&files);
        assert_eq!(grouped.len(), 5);
        assert_eq!(grouped[0].md_path, "docs/product/roadmap-v2.md");
        assert_eq!(
            grouped[0].html_path.as_deref(),
            Some("docs/product/roadmap-v2.html")
        );
        assert_eq!(grouped[1].md_path, "docs/product/zebra-spec.md");
        assert_eq!(
            grouped[1].html_path.as_deref(),
            Some("docs/product/zebra-spec.html")
        );
        assert_eq!(grouped[2].md_path, "AGENTS.md");
        assert_eq!(grouped[2].html_path, None);
        assert_eq!(grouped[3].md_path, "docs/index.md");
        assert_eq!(grouped[3].html_path, None);
        assert_eq!(grouped[4].md_path, "docs/log.md");
        assert_eq!(grouped[4].html_path, None);
    }

    #[test]
    fn falls_back_to_md_without_html_for_standalone_auxiliary_html_and_ignores_okf_templates() {
        use crate::github::model::PullRequestChangedFile;

        let aux_only = vec![PullRequestChangedFile {
            filename: "docs/index.html".into(),
            status: "modified".into(),
            previous_filename: None,
        }];
        let aux_grouped = super::group_planning_pr_document_targets(&aux_only);
        assert_eq!(aux_grouped.len(), 1);
        assert_eq!(aux_grouped[0].md_path, "docs/index.md");
        assert_eq!(aux_grouped[0].html_path, None);
        assert_eq!(aux_grouped[0].status, "modified");

        let okf_only = vec![PullRequestChangedFile {
            filename: "./.OKF/templates/human-view.html".into(),
            status: "modified".into(),
            previous_filename: None,
        }];
        assert!(super::group_planning_pr_document_targets(&okf_only).is_empty());

        assert_eq!(
            crate::documents::reader::normalize_portable_doc_path(
                "docs//domains/./documents//prd.md"
            ),
            "docs/domains/documents/prd.md"
        );
        assert_eq!(
            crate::documents::reader::normalize_portable_doc_path(
                "/./.OKF//./templates//human-view.html/"
            ),
            ".OKF/templates/human-view.html"
        );
        assert_eq!(
            crate::documents::reader::normalize_portable_doc_path("docs/../.okf/x.md"),
            ".okf/x.md"
        );
        assert!(crate::documents::reader::is_okf_path("docs/../.okf/x.md"));
        assert_eq!(
            crate::documents::reader::normalize_portable_doc_path("../../../outside.md"),
            ""
        );
        assert_eq!(
            crate::documents::reader::normalize_portable_doc_path("docs/../../outside.md"),
            ""
        );
    }

    #[tokio::test]
    async fn standalone_read_and_assets_enforce_shared_folder_exclusions() {
        let fixture = DocumentServicesFixture::new();
        let root = fixture._repository.path();
        let source = fs::read_to_string(root.join(".okf/workspace.yml")).unwrap();
        fs::write(
            root.join(".okf/workspace.yml"),
            source.replace(
                "- path: docs",
                "- path: docs\n      exclude: [docs/private]",
            ),
        )
        .unwrap();
        fs::create_dir_all(root.join("docs/private")).unwrap();
        fs::write(root.join("docs/private/secret.md"), "# Hidden").unwrap();
        fs::write(root.join("docs/private/image.svg"), "<svg></svg>").unwrap();
        assert!(super::read_standalone_document_inner(
            &fixture.services,
            fixture._cache.path(),
            Some(fixture.workspace_id),
            "docs/private/secret.md".into(),
        )
        .await
        .is_err());
        assert!(super::read_standalone_document_asset_inner(
            &fixture.services,
            fixture._cache.path(),
            Some(fixture.workspace_id),
            "docs/guide.md".into(),
            "private/image.svg".into(),
        )
        .await
        .is_err());
    }

    #[tokio::test]
    async fn standalone_document_read_stays_isolated_from_active_session_and_rejects_unknown_workspace(
    ) {
        let temp = TempDir::new().unwrap();
        let repo_root = temp.path().join("repo");
        let ws_id = Uuid::new_v4();
        write_workspace(&repo_root, ws_id);
        fs::create_dir_all(repo_root.join("docs/domains/dashboard")).unwrap();
        fs::write(
            repo_root.join("docs/domains/dashboard/prd.md"),
            "---\ntitle: 대시보드 PRD\ndomain: dashboard\n---\n\n# 대시보드 PRD\n\n본문입니다.\n",
        )
        .unwrap();
        fs::write(
            repo_root.join("docs/domains/dashboard/prd.html"),
            "<html><body><h1>대시보드 PRD</h1></body></html>",
        )
        .unwrap();
        initialize_repository(&repo_root);

        let settings = LocalSettingsService::new(MemorySettings::default());
        settings
            .set_current_for_repository(
                &repo_root,
                KnowledgeRepository {
                    id: "repo-1".into(),
                    full_name: REPOSITORY_FULL_NAME.into(),
                },
            )
            .unwrap();
        let services = AppServices::new(settings)
            .with_documents(DocumentRuntime::new(), temp.path().join("cache"));

        let session = start_document_session_inner(&services, Uuid::new_v4())
            .await
            .unwrap();
        let _active_doc = read_document_inner(
            &services,
            session.session_id,
            Uuid::new_v4().to_string(),
            "docs/other.md".into(),
        )
        .await
        .unwrap();

        let app_data = temp.path().join("app-data");
        fs::create_dir_all(&app_data).unwrap();
        let standalone = super::read_standalone_document_inner(
            &services,
            &app_data,
            Some(ws_id),
            "docs/domains/dashboard/prd.html".into(),
        )
        .await
        .unwrap();
        assert_eq!(standalone.workspace_id, ws_id);
        assert_eq!(
            standalone.document.summary.path,
            "docs/domains/dashboard/prd.md"
        );
        assert!(standalone.document.companion_html.is_some());

        // Reading in a standalone window must NOT overwrite last_opened_path of the active main session.
        let snapshot = services
            .document_runtime
            .snapshot(session.session_id)
            .unwrap();
        assert_eq!(snapshot.last_opened_path.as_deref(), Some("docs/other.md"));

        let unknown_ws = Uuid::new_v4();
        let err = super::read_standalone_document_inner(
            &services,
            &app_data,
            Some(unknown_ws),
            "docs/domains/dashboard/prd.md".into(),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, ErrorCode::WorkspaceMissing);

        let escape_err = super::read_standalone_document_inner(
            &services,
            &app_data,
            Some(ws_id),
            "../../../etc/passwd.md".into(),
        )
        .await
        .unwrap_err();
        assert_eq!(escape_err.code, ErrorCode::DocumentPathInvalid);
    }

    #[test]
    fn doc_viewer_window_label_is_deterministic_across_calls() {
        let ws_a = Uuid::parse_str("11111111-1111-4111-8111-111111111111").unwrap();
        let ws_b = Uuid::parse_str("22222222-2222-4222-8222-222222222222").unwrap();
        let first = super::doc_viewer_window_label(ws_a, "docs/domains/documents/screen-spec.md");
        let second = super::doc_viewer_window_label(ws_a, "docs/domains/documents/SCREEN-SPEC.md");
        let different_ws =
            super::doc_viewer_window_label(ws_b, "docs/domains/documents/screen-spec.md");
        let different_doc = super::doc_viewer_window_label(ws_a, "docs/domains/documents/prd.md");

        assert!(first.starts_with("doc-viewer-"));
        assert_eq!(first.len(), "doc-viewer-".len() + 32);
        assert_eq!(first, second);
        assert_ne!(first, different_ws);
        assert_ne!(first, different_doc);
    }

    #[test]
    fn doc_viewer_navigate_script_dispatches_json_encoded_detail() {
        let script = super::doc_viewer_navigate_script("docs/a\"b'</script>.md", Some("markdown"));
        assert!(script.contains("okhub:doc-window-navigate"));
        let start = script.find("detail:").unwrap() + "detail:".len();
        let end = script.rfind(" }))").unwrap();
        let detail: serde_json::Value = serde_json::from_str(script[start..end].trim()).unwrap();
        assert_eq!(detail["path"], "docs/a\"b'</script>.md");
        assert_eq!(detail["view"], "markdown");
        assert!(!script.contains("</script>"));

        let without_view = super::doc_viewer_navigate_script("docs/prd.md", None);
        let start = without_view.find("detail:").unwrap() + "detail:".len();
        let end = without_view.rfind(" }))").unwrap();
        let detail: serde_json::Value =
            serde_json::from_str(without_view[start..end].trim()).unwrap();
        assert!(detail["view"].is_null());
    }
}
