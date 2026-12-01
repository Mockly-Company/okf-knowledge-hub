use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};

use tokio::sync::{OwnedRwLockReadGuard, OwnedRwLockWriteGuard, RwLock};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use uuid::{Uuid, Variant, Version};

use crate::auth::service::AuthService;
use crate::documents::drafts::DraftManager;
use crate::documents::runtime::{DocumentRuntime, DocumentRuntimeGeneration};
use crate::github::GithubService;
use crate::repository::git2_adapter::Git2RepositoryAdapter;
use crate::repository::service::GitRepositoryPort;
use crate::settings::model::PendingInitializationContext;
use crate::settings::service::LocalSettingsService;
use crate::workspace::service::PreviewRegistry;

pub struct AppServices {
    /// Populated by the desktop app. Settings-only tests deliberately leave it
    /// empty so they never initialize the developer's real credential store.
    pub auth: Option<Arc<AuthService>>,
    pub github: Option<Arc<GithubService>>,
    pub realtime: Arc<crate::realtime::service::RealtimeHubService>,
    pub(crate) repository_git: Arc<dyn GitRepositoryPort>,
    pub initialization_previews: Arc<PreviewRegistry>,
    pub(crate) workspace_management: Arc<crate::workspace::management::WorkspaceManagementService>,
    pub(crate) workspace_edits: crate::workspace::definition_edit::WorkspaceEditSessions,
    pub(crate) workspace_repository_catalog:
        crate::workspace::repository_catalog::RepositoryCatalog,
    pub(crate) workspace_save_journal_path: Option<PathBuf>,
    pub local_settings: LocalSettingsService,
    pub(crate) document_runtime: DocumentRuntime,
    pub(crate) document_cache_root: PathBuf,
    pub(crate) document_drafts: DraftManager,
    pub(crate) document_sessions: DocumentCommandSessionRegistry,
    pub(crate) auth_jobs: JobRegistry,
    pub(crate) clone_jobs: JobRegistry,
    pub(crate) initialization_contexts: InitializationContextRegistry,
    pub(crate) authenticated_commands: AuthenticatedCommandGate,
    #[cfg(test)]
    pub(crate) initialization_test_boundaries: Option<InitializationTestBoundaries>,
}

#[derive(Clone, Default)]
pub(crate) struct AuthenticatedCommandGate {
    lock: Arc<RwLock<()>>,
}

impl AuthenticatedCommandGate {
    pub(crate) async fn read(&self) -> OwnedRwLockReadGuard<()> {
        self.lock.clone().read_owned().await
    }

    pub(crate) async fn write(&self) -> OwnedRwLockWriteGuard<()> {
        self.lock.clone().write_owned().await
    }
}

pub(crate) struct DocumentCommandSessionContext {
    pub(crate) session_id: Uuid,
    workspace: OnceLock<DocumentCommandWorkspaceContext>,
    issued_versions: std::sync::Mutex<HashSet<(String, String)>>,
    read_ownership: std::sync::Mutex<DocumentReadOwnership>,
    next_revision: AtomicU64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DocumentReadOwner {
    request_id: String,
    sequence: u64,
}

#[derive(Default)]
struct DocumentReadOwnership {
    next_sequence: u64,
    latest: Option<DocumentReadOwner>,
}

pub(crate) struct DocumentCommandWorkspaceContext {
    pub(crate) document_scope: crate::documents::runtime::DocumentWorkspace,
    pub(crate) workspace_id: Uuid,
    pub(crate) repository_root: PathBuf,
    pub(crate) document_roots: Vec<String>,
    pub(crate) repository_full_name: String,
    pub(crate) branch: String,
}

impl DocumentCommandSessionContext {
    pub(crate) fn pending(session_id: Uuid) -> Self {
        Self {
            session_id,
            workspace: OnceLock::new(),
            issued_versions: std::sync::Mutex::new(HashSet::new()),
            read_ownership: std::sync::Mutex::new(DocumentReadOwnership::default()),
            next_revision: AtomicU64::new(1),
        }
    }

    pub(crate) fn initialize(
        &self,
        workspace: DocumentCommandWorkspaceContext,
    ) -> Result<(), Box<DocumentCommandWorkspaceContext>> {
        self.workspace.set(workspace).map_err(Box::new)
    }

    pub(crate) fn workspace(&self) -> &DocumentCommandWorkspaceContext {
        self.workspace
            .get()
            .expect("active document session context is initialized")
    }

    pub(crate) fn next_revision(&self) -> u64 {
        self.next_revision.fetch_add(1, Ordering::Relaxed)
    }

    pub(crate) fn issue_versions<'a>(
        &self,
        versions: impl IntoIterator<Item = (&'a str, &'a str)>,
    ) {
        let mut issued = self
            .issued_versions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        issued.extend(
            versions
                .into_iter()
                .map(|(commit_oid, path)| (commit_oid.to_owned(), path.to_owned())),
        );
    }

    pub(crate) fn version_was_issued(&self, commit_oid: &str, path: &str) -> bool {
        self.issued_versions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains(&(commit_oid.to_owned(), path.to_owned()))
    }

    pub(crate) fn register_document_read(&self, request_id: String) -> DocumentReadOwner {
        let mut ownership = self
            .read_ownership
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let owner = DocumentReadOwner {
            request_id,
            sequence: ownership.next_sequence,
        };
        ownership.next_sequence = ownership.next_sequence.wrapping_add(1);
        ownership.latest = Some(owner.clone());
        owner
    }

    pub(crate) fn document_read_is_latest(&self, owner: &DocumentReadOwner) -> bool {
        self.read_ownership
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .latest
            .as_ref()
            == Some(owner)
    }
}

pub(crate) struct DocumentSessionListener {
    cancellation: CancellationToken,
    task: JoinHandle<()>,
}

impl DocumentSessionListener {
    pub(crate) fn new(cancellation: CancellationToken, task: JoinHandle<()>) -> Self {
        Self { cancellation, task }
    }

    pub(crate) fn cancel(&self) {
        self.cancellation.cancel();
    }

    pub(crate) async fn wait(self) {
        let _ = self.task.await;
    }
}

pub(crate) struct ActiveDocumentCommandSession {
    pub(crate) context: Arc<DocumentCommandSessionContext>,
    pub(crate) listener: DocumentSessionListener,
    pub(crate) runtime_generation: DocumentRuntimeGeneration,
}

#[derive(Default)]
struct DocumentCommandSessionState {
    pending: Option<Arc<DocumentCommandSessionContext>>,
    active: Option<ActiveDocumentCommandSession>,
}

struct DocumentCommandSessionRegistryInner {
    state: std::sync::Mutex<DocumentCommandSessionState>,
}

impl Drop for DocumentCommandSessionRegistryInner {
    fn drop(&mut self) {
        let state = self
            .state
            .get_mut()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(active) = state.active.as_ref() {
            active.listener.cancel();
        }
    }
}

#[derive(Clone)]
pub(crate) struct DocumentCommandSessionRegistry {
    inner: Arc<DocumentCommandSessionRegistryInner>,
    mutation: Arc<tokio::sync::Mutex<()>>,
}

impl Default for DocumentCommandSessionRegistry {
    fn default() -> Self {
        Self {
            inner: Arc::new(DocumentCommandSessionRegistryInner {
                state: std::sync::Mutex::new(DocumentCommandSessionState::default()),
            }),
            mutation: Arc::new(tokio::sync::Mutex::new(())),
        }
    }
}

impl DocumentCommandSessionRegistry {
    pub(crate) async fn lock_mutation(&self) -> tokio::sync::OwnedMutexGuard<()> {
        self.mutation.clone().lock_owned().await
    }

    pub(crate) fn active_context(
        &self,
        session_id: Uuid,
    ) -> Option<Arc<DocumentCommandSessionContext>> {
        self.inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .active
            .as_ref()
            .filter(|active| active.context.session_id == session_id)
            .map(|active| active.context.clone())
    }

    pub(crate) fn reserve_pending(
        &self,
        session_id: Uuid,
    ) -> Result<Arc<DocumentCommandSessionContext>, ()> {
        let mut state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.pending.is_some()
            || state
                .active
                .as_ref()
                .is_some_and(|active| active.context.session_id == session_id)
        {
            return Err(());
        }
        let context = Arc::new(DocumentCommandSessionContext::pending(session_id));
        state.pending = Some(context.clone());
        Ok(context)
    }

    pub(crate) fn is_pending(&self, context: &Arc<DocumentCommandSessionContext>) -> bool {
        self.inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .pending
            .as_ref()
            .is_some_and(|pending| Arc::ptr_eq(pending, context))
    }

    pub(crate) fn is_active(&self, context: &Arc<DocumentCommandSessionContext>) -> bool {
        self.inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .active
            .as_ref()
            .is_some_and(|active| Arc::ptr_eq(&active.context, context))
    }

    #[cfg(test)]
    pub(crate) fn active_generation(
        &self,
        context: &Arc<DocumentCommandSessionContext>,
    ) -> Option<DocumentRuntimeGeneration> {
        self.inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .active
            .as_ref()
            .filter(|active| Arc::ptr_eq(&active.context, context))
            .map(|active| active.runtime_generation)
    }

    pub(crate) fn take_active_for_pending(
        &self,
        context: &Arc<DocumentCommandSessionContext>,
    ) -> Result<Option<ActiveDocumentCommandSession>, ()> {
        let mut state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !state
            .pending
            .as_ref()
            .is_some_and(|pending| Arc::ptr_eq(pending, context))
        {
            return Err(());
        }
        Ok(state.active.take())
    }

    pub(crate) fn activate_pending(
        &self,
        context: Arc<DocumentCommandSessionContext>,
        listener: DocumentSessionListener,
        runtime_generation: DocumentRuntimeGeneration,
    ) -> Result<(), (DocumentSessionListener, DocumentRuntimeGeneration)> {
        let mut state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.active.is_some()
            || !state
                .pending
                .as_ref()
                .is_some_and(|pending| Arc::ptr_eq(pending, &context))
        {
            return Err((listener, runtime_generation));
        }
        state.pending = None;
        state.active = Some(ActiveDocumentCommandSession {
            context,
            listener,
            runtime_generation,
        });
        Ok(())
    }

    pub(crate) fn take_if(
        &self,
        context: &Arc<DocumentCommandSessionContext>,
    ) -> Option<ActiveDocumentCommandSession> {
        let mut active = self
            .inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if active
            .active
            .as_ref()
            .is_some_and(|active| Arc::ptr_eq(&active.context, context))
        {
            active.active.take()
        } else {
            None
        }
    }

    pub(crate) fn remove_exact(
        &self,
        context: &Arc<DocumentCommandSessionContext>,
    ) -> Option<ActiveDocumentCommandSession> {
        let mut state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state
            .pending
            .as_ref()
            .is_some_and(|pending| Arc::ptr_eq(pending, context))
        {
            state.pending = None;
        }
        if state
            .active
            .as_ref()
            .is_some_and(|active| Arc::ptr_eq(&active.context, context))
        {
            state.active.take()
        } else {
            None
        }
    }

    pub(crate) fn clear_for_logout(&self) -> Option<ActiveDocumentCommandSession> {
        let mut state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.pending = None;
        state.active.take()
    }
}

#[cfg(test)]
#[derive(Clone)]
pub(crate) struct InitializationTestBoundaries {
    pub(crate) git: Arc<dyn crate::repository::service::GitRepositoryPort>,
    pub(crate) remote: Arc<dyn crate::repository::service::RepositoryRemotePort>,
    pub(crate) credentials: Arc<dyn crate::repository::service::RepositoryCredentialPort>,
    pub(crate) user: crate::auth::model::GithubUserSummary,
    pub(crate) repository: crate::github::model::GithubRepositoryDetail,
}

#[derive(Clone, Default)]
pub(crate) struct JobRegistry {
    jobs: Arc<std::sync::Mutex<HashMap<Uuid, JobEntry>>>,
}

struct JobEntry {
    cancellation: CancellationToken,
    phase: JobPhase,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum JobPhase {
    Running,
    Cancelling,
    Completing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum JobTerminal {
    Completed,
    Cancelled,
    AlreadyTerminal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum JobRegistrationError {
    RequestIdNotV4,
    AlreadyActive,
}

impl JobRegistry {
    pub(crate) fn try_insert(
        &self,
        request_id: Uuid,
        cancellation: CancellationToken,
    ) -> Result<(), JobRegistrationError> {
        if request_id.get_version() != Some(Version::Random)
            || request_id.get_variant() != Variant::RFC4122
        {
            return Err(JobRegistrationError::RequestIdNotV4);
        }
        let mut jobs = self
            .jobs
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if jobs.contains_key(&request_id) {
            return Err(JobRegistrationError::AlreadyActive);
        }
        jobs.insert(
            request_id,
            JobEntry {
                cancellation,
                phase: JobPhase::Running,
            },
        );
        Ok(())
    }

    pub(crate) fn begin_completion(&self, request_id: Uuid) -> bool {
        let mut jobs = self
            .jobs
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match jobs.get_mut(&request_id) {
            Some(job) if job.phase == JobPhase::Running => {
                job.phase = JobPhase::Completing;
                true
            }
            Some(job) if job.phase == JobPhase::Completing => true,
            _ => false,
        }
    }

    pub(crate) fn cancel(&self, request_id: Uuid) -> bool {
        let mut jobs = self
            .jobs
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match jobs.get_mut(&request_id) {
            Some(job) if job.phase == JobPhase::Running => {
                job.phase = JobPhase::Cancelling;
                job.cancellation.cancel();
                true
            }
            _ => false,
        }
    }

    pub(crate) fn cancel_all(&self) -> Vec<Uuid> {
        let mut jobs = self
            .jobs
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut won = Vec::new();
        for (request_id, job) in jobs.iter_mut() {
            if job.phase == JobPhase::Running {
                job.phase = JobPhase::Cancelling;
                job.cancellation.cancel();
                won.push(*request_id);
            }
        }
        won
    }

    pub(crate) fn finish(&self, request_id: Uuid) -> JobTerminal {
        let entry = self
            .jobs
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&request_id);
        match entry.map(|entry| entry.phase) {
            Some(JobPhase::Cancelling) => JobTerminal::Cancelled,
            Some(JobPhase::Running | JobPhase::Completing) => JobTerminal::Completed,
            None => JobTerminal::AlreadyTerminal,
        }
    }

    #[cfg(test)]
    pub(crate) fn contains(&self, request_id: Uuid) -> bool {
        self.jobs
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains_key(&request_id)
    }
}

#[derive(Debug, Default)]
struct InitializationContextState {
    context: Option<PendingInitializationContext>,
    active: Option<Uuid>,
    replacing: bool,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct InitializationContextRegistry {
    state: Arc<std::sync::Mutex<InitializationContextState>>,
    mutation: Arc<tokio::sync::Mutex<()>>,
}

impl InitializationContextRegistry {
    pub(crate) async fn lock_mutation(&self) -> tokio::sync::OwnedMutexGuard<()> {
        self.mutation.clone().lock_owned().await
    }

    pub(crate) fn begin_replace(
        &self,
        context: PendingInitializationContext,
    ) -> Result<InitializationContextReplacement, crate::error::AppError> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.active.is_some() || state.replacing {
            return Err(initialization_in_progress_error());
        }
        state.replacing = true;
        Ok(InitializationContextReplacement {
            registry: self.clone(),
            context: Some(context),
        })
    }

    pub(crate) fn begin_clear(&self) -> Result<InitializationContextClear, crate::error::AppError> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.active.is_some() || state.replacing {
            return Err(initialization_in_progress_error());
        }
        state.replacing = true;
        Ok(InitializationContextClear {
            registry: self.clone(),
            committed: false,
        })
    }

    pub(crate) fn insert(
        &self,
        context: PendingInitializationContext,
    ) -> Result<Option<PendingInitializationContext>, crate::error::AppError> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.active.is_some() || state.replacing {
            return Err(initialization_in_progress_error());
        }
        Ok(state.context.replace(context))
    }

    pub(crate) fn claim(
        &self,
        preview_id: Uuid,
    ) -> Result<InitializationContextClaim, crate::error::AppError> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.active.is_some() || state.replacing {
            return Err(initialization_in_progress_error());
        }
        let context = state
            .context
            .as_ref()
            .filter(|context| context.preview_id == preview_id)
            .cloned()
            .ok_or_else(initialization_context_missing_error)?;
        state.active = Some(preview_id);
        Ok(InitializationContextClaim {
            registry: self.clone(),
            context,
            completed: false,
        })
    }

    pub(crate) fn claim_if_present(
        &self,
        preview_id: Uuid,
    ) -> Result<Option<InitializationContextClaim>, crate::error::AppError> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.active.is_some() || state.replacing {
            return Err(initialization_in_progress_error());
        }
        let Some(context) = state
            .context
            .as_ref()
            .filter(|context| context.preview_id == preview_id)
            .cloned()
        else {
            return Ok(None);
        };
        state.active = Some(preview_id);
        Ok(Some(InitializationContextClaim {
            registry: self.clone(),
            context,
            completed: false,
        }))
    }

    pub(crate) fn clear(&self) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.context = None;
        state.replacing = false;
    }
}

pub(crate) struct InitializationContextClear {
    registry: InitializationContextRegistry,
    committed: bool,
}

impl InitializationContextClear {
    pub(crate) fn commit(mut self) {
        let mut state = self
            .registry
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.context = None;
        state.replacing = false;
        self.committed = true;
    }
}

impl Drop for InitializationContextClear {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        self.registry
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .replacing = false;
    }
}

pub(crate) struct InitializationContextReplacement {
    registry: InitializationContextRegistry,
    context: Option<PendingInitializationContext>,
}

impl InitializationContextReplacement {
    pub(crate) fn commit(mut self) -> Option<PendingInitializationContext> {
        let mut state = self
            .registry
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.replacing = false;
        state
            .context
            .replace(self.context.take().expect("replacement context is present"))
    }
}

impl Drop for InitializationContextReplacement {
    fn drop(&mut self) {
        if self.context.is_none() {
            return;
        }
        self.registry
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .replacing = false;
    }
}

#[derive(Debug)]
pub(crate) struct InitializationContextClaim {
    registry: InitializationContextRegistry,
    context: PendingInitializationContext,
    completed: bool,
}

impl InitializationContextClaim {
    pub(crate) fn context(&self) -> &PendingInitializationContext {
        &self.context
    }

    pub(crate) fn record_completion(
        &mut self,
        result: crate::repository::model::InitializationResult,
    ) {
        self.context.completed_result = Some(result);
        let mut state = self
            .registry
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.active == Some(self.context.preview_id) {
            state.context = Some(self.context.clone());
        }
    }

    pub(crate) fn complete(mut self) {
        let mut state = self
            .registry
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.active == Some(self.context.preview_id) {
            state.active = None;
            if state
                .context
                .as_ref()
                .is_some_and(|context| context.preview_id == self.context.preview_id)
            {
                state.context = None;
            }
        }
        self.completed = true;
    }
}

impl Drop for InitializationContextClaim {
    fn drop(&mut self) {
        if self.completed {
            return;
        }
        let mut state = self
            .registry
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.active == Some(self.context.preview_id) {
            state.active = None;
        }
    }
}

fn initialization_context_missing_error() -> crate::error::AppError {
    crate::error::AppError::new(
        crate::error::ErrorCode::WorkspaceChangedSincePreview,
        "초기화 미리보기가 없거나 더 이상 유효하지 않습니다.",
    )
    .with_recovery(crate::error::RecoveryAction::Retry)
}

fn initialization_in_progress_error() -> crate::error::AppError {
    crate::error::AppError::new(
        crate::error::ErrorCode::WorkspaceChangedSincePreview,
        "같은 워크스페이스 초기화가 이미 진행 중입니다.",
    )
    .with_recovery(crate::error::RecoveryAction::Retry)
}

impl AppServices {
    pub(crate) async fn acquire_authenticated_command(
        &self,
    ) -> Result<OwnedRwLockReadGuard<()>, crate::error::AppError> {
        let (lease, auth) = self.acquire_stable_account_command().await?;
        auth.valid_access_token().await?;
        Ok(lease)
    }

    pub(crate) async fn acquire_local_document_command(
        &self,
    ) -> Result<OwnedRwLockReadGuard<()>, crate::error::AppError> {
        let (lease, auth) = self.acquire_stable_account_command().await?;
        // Only an account already verified in this app run can use local drafts.
        auth.authenticated_principal().await?;
        Ok(lease)
    }

    async fn acquire_stable_account_command(
        &self,
    ) -> Result<(OwnedRwLockReadGuard<()>, Arc<AuthService>), crate::error::AppError> {
        let lease = self.authenticated_commands.read().await;
        let auth = self.auth.clone().ok_or_else(authentication_required)?;
        // Login waits outside the command lock. Do not let protected work
        // use the previous account's cached token before the switch ends.
        if auth.lifecycle_generation().await.is_none() {
            return Err(authentication_required());
        }
        Ok((lease, auth))
    }

    pub fn new(local_settings: LocalSettingsService) -> Self {
        let realtime = Arc::new(crate::realtime::service::RealtimeHubService::without_auth(
            local_settings.clone(),
        ));
        Self {
            workspace_edits: Default::default(),
            workspace_repository_catalog: Default::default(),
            workspace_save_journal_path: None,
            auth: None,
            github: None,
            realtime,
            repository_git: Arc::new(Git2RepositoryAdapter),
            initialization_previews: Arc::new(PreviewRegistry::default()),
            workspace_management: Arc::new(
                crate::workspace::management::WorkspaceManagementService::default(),
            ),
            local_settings,
            document_runtime: DocumentRuntime::new(),
            document_cache_root: std::env::temp_dir().join("okhub-document-search"),
            document_drafts: DraftManager::new(std::env::temp_dir().join("okhub-document-drafts")),
            document_sessions: DocumentCommandSessionRegistry::default(),
            auth_jobs: JobRegistry::default(),
            clone_jobs: JobRegistry::default(),
            initialization_contexts: InitializationContextRegistry::default(),
            authenticated_commands: AuthenticatedCommandGate::default(),
            #[cfg(test)]
            initialization_test_boundaries: None,
        }
    }

    pub fn with_auth(local_settings: LocalSettingsService, auth: AuthService) -> Self {
        Self::with_auth_jobs(local_settings, auth, JobRegistry::default())
    }

    pub(crate) fn with_auth_jobs(
        local_settings: LocalSettingsService,
        auth: AuthService,
        auth_jobs: JobRegistry,
    ) -> Self {
        let auth = Arc::new(auth);
        let github = Arc::new(
            GithubService::production(auth.clone())
                .expect("the static GitHub API base URL must be valid"),
        );
        let realtime = Arc::new(crate::realtime::service::RealtimeHubService::new(
            local_settings.clone(),
            Some(auth.clone()),
            Some(github.clone()),
            Arc::new(crate::realtime::service::NoopRealtimeEventSink),
        ));
        Self {
            auth: Some(auth),
            workspace_edits: Default::default(),
            workspace_repository_catalog: Default::default(),
            workspace_save_journal_path: None,
            github: Some(github),
            realtime,
            repository_git: Arc::new(Git2RepositoryAdapter),
            initialization_previews: Arc::new(PreviewRegistry::default()),
            workspace_management: Arc::new(
                crate::workspace::management::WorkspaceManagementService::default(),
            ),
            local_settings,
            document_runtime: DocumentRuntime::new(),
            document_cache_root: std::env::temp_dir().join("okhub-document-search"),
            document_drafts: DraftManager::new(std::env::temp_dir().join("okhub-document-drafts")),
            document_sessions: DocumentCommandSessionRegistry::default(),
            auth_jobs,
            clone_jobs: JobRegistry::default(),
            initialization_contexts: InitializationContextRegistry::default(),
            authenticated_commands: AuthenticatedCommandGate::default(),
            #[cfg(test)]
            initialization_test_boundaries: None,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_documents(mut self, runtime: DocumentRuntime, cache_root: PathBuf) -> Self {
        self.document_runtime = runtime;
        self.document_drafts = DraftManager::new(cache_root.join("drafts"));
        self.document_cache_root = cache_root;
        self.document_sessions = DocumentCommandSessionRegistry::default();
        self
    }

    pub(crate) fn with_document_storage(
        mut self,
        runtime: DocumentRuntime,
        cache_root: PathBuf,
        draft_root: PathBuf,
    ) -> Self {
        self.document_runtime = runtime;
        self.workspace_save_journal_path = cache_root
            .parent()
            .map(|root| root.join("workspace-changes.sqlite3"));
        self.document_cache_root = cache_root;
        self.document_drafts = DraftManager::new(draft_root);
        self.document_sessions = DocumentCommandSessionRegistry::default();
        self
    }

    pub(crate) fn with_realtime_sink(
        mut self,
        sink: Arc<dyn crate::realtime::service::RealtimeEventSink>,
    ) -> Self {
        let cache_dir = self
            .workspace_save_journal_path
            .as_ref()
            .and_then(|path| path.parent())
            .map(|root| root.join("realtime-chat-cache"));
        self.realtime = Arc::new(
            crate::realtime::service::RealtimeHubService::new(
                self.local_settings.clone(),
                self.auth.clone(),
                self.github.clone(),
                sink,
            )
            .with_cache_dir(cache_dir),
        );
        self
    }

    #[cfg(test)]
    pub(crate) fn set_initialization_test_boundaries(
        &mut self,
        git: Arc<dyn crate::repository::service::GitRepositoryPort>,
        remote: Arc<dyn crate::repository::service::RepositoryRemotePort>,
        credentials: Arc<dyn crate::repository::service::RepositoryCredentialPort>,
        user: crate::auth::model::GithubUserSummary,
        repository: crate::github::model::GithubRepositoryDetail,
    ) {
        self.repository_git = git.clone();
        self.initialization_test_boundaries = Some(InitializationTestBoundaries {
            git,
            remote,
            credentials,
            user,
            repository,
        });
    }

    #[cfg(test)]
    pub(crate) fn for_command_tests(auth: AuthService) -> Self {
        Self::with_auth(LocalSettingsService::new(CommandTestSettings), auth)
    }

    #[cfg(test)]
    pub(crate) fn for_command_tests_without_auth() -> Self {
        Self::new(LocalSettingsService::new(CommandTestSettings))
    }
}

fn authentication_required() -> crate::error::AppError {
    crate::error::AppError::new(
        crate::error::ErrorCode::ReauthenticationRequired,
        "GitHub 로그인이 필요합니다.",
    )
    .with_recovery(crate::error::RecoveryAction::RestartLogin)
}

#[cfg(test)]
struct CommandTestSettings;

#[cfg(test)]
impl crate::settings::service::LocalSettingsStore for CommandTestSettings {
    fn read(&self, _key: &str) -> Result<Option<String>, crate::error::AppError> {
        Ok(None)
    }

    fn write(&self, _key: &str, _value: &str) -> Result<(), crate::error::AppError> {
        Ok(())
    }

    fn remove(&self, _key: &str) -> Result<(), crate::error::AppError> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use async_trait::async_trait;
    use secrecy::SecretString;
    use std::sync::Barrier;
    use std::thread;

    use super::*;
    use crate::auth::model::{
        AuthStatusEvent, DeviceCodeResponse, DeviceTokenPoll, GithubUserSummary, StoredTokens,
        TokenGrant,
    };
    use crate::auth::ports::{AuthEventSink, Clock, CredentialStore, Delay, DeviceFlowApi};
    use crate::error::{AppError, ErrorCode};
    use crate::settings::service::{LocalSettingsService, LocalSettingsStore};

    #[test]
    fn concurrent_duplicate_job_registration_keeps_exactly_one_active_worker() {
        let jobs = JobRegistry::default();
        let request_id = Uuid::parse_str("4ed4d4d3-c773-49d4-9c66-ae29c8d01c11").unwrap();
        let ready = Arc::new(Barrier::new(3));
        let mut workers = Vec::new();

        for _ in 0..2 {
            let jobs = jobs.clone();
            let ready = ready.clone();
            workers.push(thread::spawn(move || {
                let cancellation = CancellationToken::new();
                ready.wait();
                let accepted = jobs.try_insert(request_id, cancellation.clone()).is_ok();
                (accepted, cancellation)
            }));
        }

        ready.wait();
        let registrations = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect::<Vec<_>>();

        assert_eq!(
            registrations
                .iter()
                .filter(|(accepted, _)| *accepted)
                .count(),
            1
        );
        assert!(jobs.cancel(request_id));
        assert!(registrations
            .iter()
            .find(|(accepted, _)| *accepted)
            .unwrap()
            .1
            .is_cancelled());
        assert!(!registrations
            .iter()
            .find(|(accepted, _)| !*accepted)
            .unwrap()
            .1
            .is_cancelled());
    }

    #[test]
    fn completed_job_id_can_be_registered_again_without_replacing_an_active_job() {
        let jobs = JobRegistry::default();
        let request_id = Uuid::parse_str("18e27e3b-e035-4dc9-81b0-5407b13bc6e2").unwrap();
        let other_id = Uuid::parse_str("c5b124b7-2566-44ca-bd2b-35026e63f62d").unwrap();
        let first = CancellationToken::new();
        let second = CancellationToken::new();
        let other = CancellationToken::new();

        assert!(jobs.try_insert(request_id, first.clone()).is_ok());
        assert!(jobs.try_insert(other_id, other.clone()).is_ok());
        assert!(jobs.try_insert(request_id, second.clone()).is_err());
        assert_eq!(jobs.finish(request_id), JobTerminal::Completed);
        assert!(jobs.try_insert(request_id, second.clone()).is_ok());

        assert!(jobs.cancel(request_id));
        assert!(!first.is_cancelled());
        assert!(second.is_cancelled());
        assert!(!other.is_cancelled());
        assert!(jobs.contains(other_id));
    }

    #[test]
    fn job_registration_rejects_non_v4_request_ids() {
        let jobs = JobRegistry::default();
        let non_rfc_v4 = Uuid::parse_str("e415c1ec-8907-4c48-1c3a-b91cadcae326").unwrap();

        assert!(jobs
            .try_insert(Uuid::nil(), CancellationToken::new())
            .is_err());
        assert!(jobs
            .try_insert(non_rfc_v4, CancellationToken::new())
            .is_err());
        assert!(!jobs.contains(Uuid::nil()));
        assert!(!jobs.contains(non_rfc_v4));
    }

    #[test]
    fn completion_claim_wins_before_cancel_and_produces_one_completed_terminal() {
        let jobs = JobRegistry::default();
        let request_id = Uuid::new_v4();
        jobs.try_insert(request_id, CancellationToken::new())
            .unwrap();
        let claimed = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        let worker_jobs = jobs.clone();
        let worker_claimed = claimed.clone();
        let worker_release = release.clone();

        let worker = thread::spawn(move || {
            assert!(worker_jobs.begin_completion(request_id));
            worker_claimed.wait();
            worker_release.wait();
            worker_jobs.finish(request_id)
        });

        claimed.wait();
        assert!(!jobs.cancel(request_id));
        release.wait();
        assert_eq!(worker.join().unwrap(), JobTerminal::Completed);
        assert_eq!(jobs.finish(request_id), JobTerminal::AlreadyTerminal);
    }

    #[test]
    fn cancellation_claim_wins_before_worker_and_produces_one_cancelled_terminal() {
        let jobs = JobRegistry::default();
        let request_id = Uuid::new_v4();
        let cancellation = CancellationToken::new();
        jobs.try_insert(request_id, cancellation.clone()).unwrap();
        let cancelled = Arc::new(Barrier::new(2));
        let worker_jobs = jobs.clone();
        let worker_cancelled = cancelled.clone();

        assert!(jobs.cancel(request_id));
        let worker = thread::spawn(move || {
            worker_cancelled.wait();
            worker_jobs.finish(request_id)
        });
        cancelled.wait();

        assert!(cancellation.is_cancelled());
        assert_eq!(worker.join().unwrap(), JobTerminal::Cancelled);
        assert_eq!(jobs.finish(request_id), JobTerminal::AlreadyTerminal);
    }

    #[test]
    fn logout_cancellation_claims_only_running_jobs_and_workers_emit_cancelled_once() {
        let jobs = JobRegistry::default();
        let running = Uuid::new_v4();
        let completing = Uuid::new_v4();
        jobs.try_insert(running, CancellationToken::new()).unwrap();
        jobs.try_insert(completing, CancellationToken::new())
            .unwrap();
        assert!(jobs.begin_completion(completing));

        let won = jobs.cancel_all();

        assert_eq!(won, vec![running]);
        assert_eq!(jobs.finish(running), JobTerminal::Cancelled);
        assert_eq!(jobs.finish(completing), JobTerminal::Completed);
        assert_eq!(jobs.finish(running), JobTerminal::AlreadyTerminal);
    }

    #[tokio::test]
    async fn authenticated_command_gate_rejects_services_without_an_auth_session() {
        let services = AppServices::for_command_tests_without_auth();

        let error = services
            .acquire_authenticated_command()
            .await
            .expect_err("signed-out commands must be rejected by Rust");

        assert_eq!(
            error.code,
            crate::error::ErrorCode::ReauthenticationRequired
        );
    }

    #[tokio::test]
    async fn logout_write_lease_waits_for_an_in_flight_authenticated_command() {
        let gate = AuthenticatedCommandGate::default();
        let read = gate.read().await;
        let writer = tokio::spawn({
            let gate = gate.clone();
            async move { gate.write().await }
        });

        tokio::task::yield_now().await;
        assert!(!writer.is_finished());

        drop(read);
        let write = writer.await.unwrap();
        drop(write);
    }

    #[test]
    fn clearing_document_sessions_invalidates_pending_ownership() {
        let sessions = DocumentCommandSessionRegistry::default();
        let pending = sessions.reserve_pending(Uuid::new_v4()).unwrap();

        let active = sessions.clear_for_logout();

        assert!(active.is_none());
        assert!(!sessions.is_pending(&pending));
    }

    #[test]
    fn initialization_context_is_single_flight_and_retryable_until_success() {
        let registry = InitializationContextRegistry::default();
        let context = PendingInitializationContext {
            preview_id: Uuid::new_v4(),
            root: std::env::temp_dir().join("mockly-knowledge"),
            repository_id: "R_kgDOMockly".into(),
            repository_full_name: "Mockly-Company/mockly-knowledge".into(),
            author_id: 42,
            author_login: "hyeeun".into(),
            created_at_unix: 1_000,
            expires_at_unix: 1_900,
            completed_result: None,
        };
        registry.insert(context.clone()).unwrap();

        let claimed = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        let worker_registry = registry.clone();
        let worker_claimed = claimed.clone();
        let worker_release = release.clone();
        let preview_id = context.preview_id;
        let worker = thread::spawn(move || {
            let claim = worker_registry.claim(preview_id).unwrap();
            worker_claimed.wait();
            worker_release.wait();
            drop(claim);
        });

        claimed.wait();
        let duplicate = registry.claim(preview_id).unwrap_err();
        assert_eq!(duplicate.code, ErrorCode::WorkspaceChangedSincePreview);
        release.wait();
        worker.join().unwrap();

        let retry = registry.claim(preview_id).unwrap();
        assert_eq!(retry.context(), &context);
        retry.complete();
        assert!(registry.claim(preview_id).is_err());
    }

    struct UnusedDeviceFlow;

    #[async_trait]
    impl DeviceFlowApi for UnusedDeviceFlow {
        async fn request_device_code(
            &self,
            _client_id: &str,
        ) -> Result<DeviceCodeResponse, AppError> {
            unreachable!()
        }

        async fn poll_access_token(
            &self,
            _client_id: &str,
            _device_code: &SecretString,
        ) -> Result<DeviceTokenPoll, AppError> {
            unreachable!()
        }

        async fn refresh_access_token(
            &self,
            _client_id: &str,
            _refresh_token: &SecretString,
        ) -> Result<TokenGrant, AppError> {
            unreachable!()
        }

        async fn authenticated_user(
            &self,
            _access_token: &SecretString,
        ) -> Result<GithubUserSummary, AppError> {
            unreachable!()
        }
    }

    struct EmptyCredentials;

    #[async_trait]
    impl CredentialStore for EmptyCredentials {
        async fn load(&self) -> Result<Option<StoredTokens>, AppError> {
            Ok(None)
        }

        async fn save(&self, _tokens: &StoredTokens) -> Result<(), AppError> {
            Ok(())
        }

        async fn delete(&self) -> Result<(), AppError> {
            Ok(())
        }
    }

    struct FixedClock;
    impl Clock for FixedClock {
        fn now_unix(&self) -> i64 {
            0
        }
    }

    struct NoDelay;
    #[async_trait]
    impl Delay for NoDelay {
        async fn wait(&self, _seconds: u64) {}
    }

    struct NoEvents;
    impl AuthEventSink for NoEvents {
        fn emit(&self, _event: AuthStatusEvent) -> bool {
            true
        }
    }

    struct EmptySettings;

    impl LocalSettingsStore for EmptySettings {
        fn read(&self, _key: &str) -> Result<Option<String>, AppError> {
            Ok(None)
        }

        fn write(&self, _key: &str, _value: &str) -> Result<(), AppError> {
            Ok(())
        }

        fn remove(&self, _key: &str) -> Result<(), AppError> {
            Ok(())
        }
    }

    #[test]
    fn authenticated_services_include_the_github_repository_client() {
        let auth = AuthService::new(
            "client-id",
            UnusedDeviceFlow,
            EmptyCredentials,
            FixedClock,
            NoDelay,
            NoEvents,
        );

        let services = AppServices::with_auth(LocalSettingsService::new(EmptySettings), auth);

        assert!(services.auth.is_some());
        assert!(services.github.is_some());
    }
}
