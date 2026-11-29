//! Registration changes invalidate only this app's affected document session.
use crate::{settings::workspace_registry::WorkspaceRegistrySnapshot, state::AppServices};
pub(crate) async fn invalidate_changed_registration(
    services: &AppServices,
    before: &WorkspaceRegistrySnapshot,
) {
    let Some(id) = before.active_workspace_id else {
        return;
    };
    let after = services.local_settings.workspace_registry().snapshot().ok();
    if after.as_ref().is_some_and(|after| {
        after.active_workspace_id == Some(id)
            && before
                .registrations
                .iter()
                .find(|entry| entry.workspace_id == id)
                == after
                    .registrations
                    .iter()
                    .find(|entry| entry.workspace_id == id)
    }) {
        return;
    }
    services
        .local_settings
        .invalidate_registered_activation_for(id);
    let _mutation = services.document_sessions.lock_mutation().await;
    if let Some(active) = services.document_sessions.clear_for_logout() {
        active.listener.cancel();
        let _ = services
            .document_runtime
            .stop_generation(active.runtime_generation);
        active.listener.wait().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::{
        documents::start_document_session_inner,
        workspace_activation::{
            activate_operational_workspace_inner,
            tests::{services, ID},
        },
    };
    #[tokio::test]
    async fn changed_registration_releases_old_session_without_switching_workspace() {
        let temp = tempfile::tempdir().unwrap();
        let (s, _) = services(temp.path(), 3).await;
        activate_operational_workspace_inner(&s, temp.path(), ID)
            .await
            .unwrap();
        let id = uuid::Uuid::new_v4();
        start_document_session_inner(&s, id).await.unwrap();
        let before = s.local_settings.workspace_registry().snapshot().unwrap();
        invalidate_changed_registration(&s, &before).await;
        assert!(s.document_sessions.active_context(id).is_some());
        let mut changed = before.registrations[0].clone();
        changed.accepted_config_fingerprint = "f".repeat(64);
        s.local_settings
            .workspace_registry()
            .confirm_registration(changed)
            .unwrap();
        assert!(s.document_sessions.active_context(id).is_some());
        invalidate_changed_registration(&s, &before).await;
        assert!(s.document_sessions.active_context(id).is_none());
        assert_eq!(
            s.local_settings
                .workspace_registry()
                .snapshot()
                .unwrap()
                .active_workspace_id,
            before.active_workspace_id
        );
    }
}
