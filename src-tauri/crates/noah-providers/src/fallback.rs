//! The user's backup order: when a call to one CLI fails (not signed in, out of quota, CLI error),
//! the same call can go to the next CLI in the list.

use noah_core::agents::ProviderId;
use noah_core::results::InvocationKind;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::adapter::ProviderError;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct PriorityEntry {
    pub provider_id: ProviderId,
    /// A model id, or "auto" to pick from what that CLI offers.
    pub model_id: String,
}

/// The CLIs to try after `failed`, in the user's order. Entries for the CLI that failed are skipped.
pub fn after(chain: &[PriorityEntry], failed: ProviderId) -> Vec<PriorityEntry> {
    let start = chain
        .iter()
        .position(|entry| entry.provider_id == failed)
        .map_or(0, |index| index + 1);
    chain[start..]
        .iter()
        .filter(|entry| entry.provider_id != failed)
        .cloned()
        .collect()
}

/// Whether a failed call may move to a backup CLI. An editing call may only move once the engine
/// has put the project back to its checkpoint, because the failed CLI may have changed files.
pub fn may_fall_back(kind: InvocationKind, error: &ProviderError, project_restored: bool) -> bool {
    error.allows_fallback() && (!kind.edits_files() || project_restored)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(provider_id: ProviderId) -> PriorityEntry {
        PriorityEntry {
            provider_id,
            model_id: "auto".into(),
        }
    }

    #[test]
    fn order_after_the_failed_cli() {
        let chain = [
            entry(ProviderId::CodexCli),
            entry(ProviderId::ClaudeCode),
            entry(ProviderId::Antigravity),
        ];
        let next: Vec<ProviderId> = after(&chain, ProviderId::ClaudeCode)
            .into_iter()
            .map(|e| e.provider_id)
            .collect();
        assert_eq!(next, vec![ProviderId::Antigravity]);
        let next: Vec<ProviderId> = after(&chain[1..], ProviderId::CodexCli)
            .into_iter()
            .map(|e| e.provider_id)
            .collect();
        assert_eq!(next, vec![ProviderId::ClaudeCode, ProviderId::Antigravity]);
    }

    #[test]
    fn editing_calls_wait_for_a_restored_project() {
        let quota = ProviderError::QuotaReached(ProviderId::ClaudeCode);
        assert!(may_fall_back(InvocationKind::Review, &quota, false));
        assert!(!may_fall_back(InvocationKind::Execute, &quota, false));
        assert!(may_fall_back(InvocationKind::Execute, &quota, true));
        assert!(!may_fall_back(
            InvocationKind::Chat,
            &ProviderError::Cancelled,
            true
        ));
    }
}
