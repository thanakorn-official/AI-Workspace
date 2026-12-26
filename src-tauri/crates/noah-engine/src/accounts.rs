//! Which account does which call, in a run whose accounts the user chose.
//!
//! The manager's account plans and checks the whole. The helpers do the tasks: an agent works
//! through an account of its own CLI when one was chosen, the least busy one first, and otherwise
//! through another chosen account. An account that cannot be used (out of quota, signed out) gets no
//! more work in this run, and its work moves to the next one. No other account is ever used.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use noah_core::agents::{AUTO_MODEL, AgentDefinition, ProviderId};
use noah_providers::ProviderError;
use noah_providers::fallback::PriorityEntry;

use crate::Login;
use crate::on_backup;

/// An account a run may use.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunAccount {
    pub provider_id: ProviderId,
    /// The account's id in Settings.
    pub id: String,
    /// What the user knows it by.
    pub name: String,
    pub login: Login,
}

impl RunAccount {
    fn key(&self) -> Key {
        (self.provider_id, self.id.clone())
    }
}

type Key = (ProviderId, String);

/// The accounts of one run.
#[derive(Debug, Clone)]
pub struct RunAccounts {
    /// Plans, signs off and checks the whole.
    pub manager: RunAccount,
    /// Do the tasks and the reviews. Empty: the manager's account does.
    pub helpers: Vec<RunAccount>,
}

/// How busy the accounts of a run are, and which cannot be used any more.
#[derive(Default)]
pub(crate) struct Usage {
    busy: Arc<Mutex<HashMap<Key, usize>>>,
    spent: Mutex<HashSet<Key>>,
}

/// An account while it is at work; dropped when the work ends.
pub(crate) struct Seat {
    pub(crate) account: RunAccount,
    busy: Arc<Mutex<HashMap<Key, usize>>>,
}

impl Drop for Seat {
    fn drop(&mut self) {
        if let Ok(mut busy) = self.busy.lock()
            && let Some(count) = busy.get_mut(&self.account.key())
        {
            *count = count.saturating_sub(1);
        }
    }
}

/// The accounts one piece of work was tried on.
#[derive(Default)]
pub(crate) struct Tried(HashSet<Key>);

impl Usage {
    /// Notes that `account` could not do the work. When the account itself is the reason, it is left
    /// out for the rest of the run; a model it lacks is only a reason for this piece of work.
    pub(crate) fn failed(&self, account: &RunAccount, error: &ProviderError, tried: &mut Tried) {
        tried.0.insert(account.key());
        if !matches!(error, ProviderError::ModelUnavailable(_))
            && let Ok(mut spent) = self.spent.lock()
        {
            spent.insert(account.key());
        }
    }

    fn sit(&self, account: &RunAccount) -> Seat {
        if let Ok(mut busy) = self.busy.lock() {
            *busy.entry(account.key()).or_default() += 1;
        }
        Seat {
            account: account.clone(),
            busy: self.busy.clone(),
        }
    }

    fn load(&self, account: &RunAccount) -> usize {
        self.busy
            .lock()
            .ok()
            .and_then(|busy| busy.get(&account.key()).copied())
            .unwrap_or(0)
    }

    fn usable(&self, account: &RunAccount, tried: &Tried) -> bool {
        let key = account.key();
        !tried.0.contains(&key) && !self.spent.lock().is_ok_and(|spent| spent.contains(&key))
    }

    /// The account for `agent`'s next call, and the agent as it works there: with a model of that
    /// account's CLI. `None` when no chosen account is left to try.
    pub(crate) fn pick(
        &self,
        accounts: &RunAccounts,
        agent: &AgentDefinition,
        manages: bool,
        backup_order: &[PriorityEntry],
        tried: &Tried,
    ) -> Option<(AgentDefinition, Seat)> {
        let place = |account: &RunAccount| {
            backup_order
                .iter()
                .position(|entry| entry.provider_id == account.provider_id)
                .unwrap_or(backup_order.len())
        };
        let mut pool: Vec<&RunAccount> = Vec::new();
        if manages || accounts.helpers.is_empty() {
            pool.push(&accounts.manager);
        }
        for helper in &accounts.helpers {
            if !pool.iter().any(|account| account.key() == helper.key()) {
                pool.push(helper);
            }
        }
        // The sort keeps the user's order among equals.
        let account = pool
            .into_iter()
            .filter(|account| self.usable(account, tried))
            .min_by_key(|account| {
                (
                    manages && account.key() != accounts.manager.key(),
                    account.provider_id != agent.provider_id,
                    place(account),
                    self.load(account),
                )
            })?;
        let agent = if account.provider_id == agent.provider_id {
            agent.clone()
        } else {
            let model = backup_order
                .iter()
                .find(|entry| entry.provider_id == account.provider_id)
                .map_or(AUTO_MODEL, |entry| entry.model_id.as_str());
            on_backup(
                agent,
                &PriorityEntry {
                    provider_id: account.provider_id,
                    model_id: model.into(),
                },
            )
        };
        Some((agent, self.sit(account)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use noah_core::agents::default_agents;

    fn account(provider_id: ProviderId, id: &str) -> RunAccount {
        RunAccount {
            provider_id,
            id: id.into(),
            name: id.into(),
            login: Login::Normal,
        }
    }

    fn agent(provider_id: ProviderId) -> AgentDefinition {
        AgentDefinition {
            provider_id,
            model_id: "own-model".into(),
            ..default_agents().remove(0)
        }
    }

    #[test]
    fn work_goes_to_the_least_busy_account_of_the_agents_cli() {
        let accounts = RunAccounts {
            manager: account(ProviderId::ClaudeCode, "lead"),
            helpers: vec![
                account(ProviderId::CodexCli, "c"),
                account(ProviderId::ClaudeCode, "a"),
                account(ProviderId::ClaudeCode, "b"),
            ],
        };
        let usage = Usage::default();
        let claude = agent(ProviderId::ClaudeCode);
        let pick = |tried: &Tried| usage.pick(&accounts, &claude, false, &[], tried).unwrap();
        let (_, first) = pick(&Tried::default());
        let (same, second) = pick(&Tried::default());
        assert_eq!((&*first.account.id, &*second.account.id), ("a", "b"));
        assert_eq!(same.model_id, "own-model");
        drop(first);
        assert_eq!(pick(&Tried::default()).1.account.id, "a");

        // Out of quota: never again in this run. A missing model: only for this work.
        let mut tried = Tried::default();
        let quota = ProviderError::QuotaReached(ProviderId::ClaudeCode);
        let model = ProviderError::ModelUnavailable(ProviderId::ClaudeCode);
        usage.failed(&accounts.helpers[1], &quota, &mut Tried::default());
        usage.failed(&accounts.helpers[2], &model, &mut tried);
        let (moved, seat) = pick(&tried);
        assert_eq!(
            (&*seat.account.id, moved.provider_id, &*moved.model_id),
            ("c", ProviderId::CodexCli, AUTO_MODEL)
        );
        assert_eq!(pick(&Tried::default()).1.account.id, "b");
    }

    #[test]
    fn the_manager_plans_with_its_own_account_while_it_can() {
        let accounts = RunAccounts {
            manager: account(ProviderId::CodexCli, "lead"),
            helpers: vec![account(ProviderId::ClaudeCode, "a")],
        };
        let usage = Usage::default();
        let lead = agent(ProviderId::CodexCli);
        let mut tried = Tried::default();
        let picked = |tried: &Tried| {
            usage
                .pick(&accounts, &lead, true, &[], tried)
                .map(|(_, seat)| seat.account.id.clone())
        };
        assert_eq!(picked(&tried).as_deref(), Some("lead"));
        let quota = ProviderError::QuotaReached(ProviderId::CodexCli);
        usage.failed(&accounts.manager, &quota, &mut tried);
        assert_eq!(picked(&tried).as_deref(), Some("a"));
        usage.failed(&accounts.helpers[0], &quota, &mut tried);
        assert_eq!(picked(&tried), None);
    }

    #[test]
    fn the_manager_does_tasks_only_when_it_helps_or_nobody_does() {
        let mut accounts = RunAccounts {
            manager: account(ProviderId::ClaudeCode, "lead"),
            helpers: vec![account(ProviderId::CodexCli, "c")],
        };
        let usage = Usage::default();
        let claude = agent(ProviderId::ClaudeCode);
        let picked = |accounts: &RunAccounts| {
            usage
                .pick(accounts, &claude, false, &[], &Tried::default())
                .map(|(_, seat)| seat.account.id.clone())
        };
        assert_eq!(picked(&accounts).as_deref(), Some("c"));
        accounts.helpers.clear();
        assert_eq!(picked(&accounts).as_deref(), Some("lead"));
    }
}
