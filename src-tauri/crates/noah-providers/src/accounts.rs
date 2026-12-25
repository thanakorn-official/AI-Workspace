//! More than one login per CLI. Each added account is its own folder that the CLI signs in to; the
//! active account is chosen by pointing the CLI's login-folder variable at it. The first account is
//! the user's normal login and has no folder of its own. NOAH never reads the credentials inside.

use std::path::{Path, PathBuf};

use noah_core::agents::ProviderId;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub const MAX_ACCOUNTS: usize = 8;
pub const DEFAULT_ID: &str = "default";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct Account {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct AccountList {
    pub active_id: String,
    pub accounts: Vec<Account>,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum AccountError {
    #[error("up to {MAX_ACCOUNTS} accounts per CLI")]
    TooMany,
    #[error("that account no longer exists")]
    Unknown,
    #[error("the first account is the CLI's normal login and cannot be removed")]
    Default,
    #[error("the saved account list is damaged")]
    Damaged,
}

impl Default for AccountList {
    fn default() -> Self {
        Self {
            active_id: DEFAULT_ID.into(),
            accounts: vec![Account {
                id: DEFAULT_ID.into(),
                name: "Account 1".into(),
            }],
        }
    }
}

fn valid_id(id: &str) -> bool {
    (1..=64).contains(&id.len()) && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

impl AccountList {
    /// Reads a saved list; NOAH 1 saved the same shape. A damaged list is an error, not a reset.
    pub fn from_json(text: &str) -> Result<Self, AccountError> {
        let list: Self = serde_json::from_str(text).map_err(|_| AccountError::Damaged)?;
        let ids_ok = list.accounts.iter().all(|account| valid_id(&account.id));
        let has_default = list
            .accounts
            .first()
            .is_some_and(|account| account.id == DEFAULT_ID);
        let active_known = list
            .accounts
            .iter()
            .any(|account| account.id == list.active_id);
        if !ids_ok || !has_default || !active_known || list.accounts.len() > MAX_ACCOUNTS {
            return Err(AccountError::Damaged);
        }
        Ok(list)
    }

    pub fn to_json(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }

    /// The login folder for an account under `root`, or `None` for the normal login.
    pub fn folder(root: &Path, provider: ProviderId, id: &str) -> Option<PathBuf> {
        (id != DEFAULT_ID && valid_id(id)).then(|| root.join(provider.as_str()).join(id))
    }

    pub fn active_folder(&self, root: &Path, provider: ProviderId) -> Option<PathBuf> {
        Self::folder(root, provider, &self.active_id)
    }

    /// Adds an account with a new id and makes it active. The caller creates its folder.
    pub fn add(&mut self, new_id: &str) -> Result<&Account, AccountError> {
        if self.accounts.len() >= MAX_ACCOUNTS {
            return Err(AccountError::TooMany);
        }
        if !valid_id(new_id) || self.accounts.iter().any(|account| account.id == new_id) {
            return Err(AccountError::Unknown);
        }
        let highest = self
            .accounts
            .iter()
            .filter_map(|account| account.name.strip_prefix("Account ")?.parse::<usize>().ok())
            .max()
            .unwrap_or(1)
            .max(self.accounts.len());
        self.accounts.push(Account {
            id: new_id.into(),
            name: format!("Account {}", highest + 1),
        });
        self.active_id = new_id.into();
        Ok(self.accounts.last().unwrap_or_else(|| unreachable!()))
    }

    pub fn select(&mut self, id: &str) -> Result<(), AccountError> {
        if !self.accounts.iter().any(|account| account.id == id) {
            return Err(AccountError::Unknown);
        }
        self.active_id = id.into();
        Ok(())
    }

    /// Names an account after the login the CLI reports, such as its email.
    pub fn rename(&mut self, id: &str, name: &str) -> Result<(), AccountError> {
        let name: String = name.trim().chars().take(120).collect();
        let account = self
            .accounts
            .iter_mut()
            .find(|account| account.id == id)
            .ok_or(AccountError::Unknown)?;
        if !name.is_empty() {
            account.name = name;
        }
        Ok(())
    }

    /// Removes an account from the list. The caller deletes its folder after the user confirmed.
    pub fn remove(&mut self, id: &str) -> Result<(), AccountError> {
        if id == DEFAULT_ID {
            return Err(AccountError::Default);
        }
        let before = self.accounts.len();
        self.accounts.retain(|account| account.id != id);
        if self.accounts.len() == before {
            return Err(AccountError::Unknown);
        }
        if self.active_id == id {
            self.active_id = DEFAULT_ID.into();
        }
        Ok(())
    }
}

/// A new account id from the clock; unique enough for at most eight accounts per CLI.
pub fn new_account_id() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|time| time.as_nanos())
        .unwrap_or_default();
    format!("a{nanos:x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn add_select_rename_remove() {
        let mut list = AccountList::default();
        list.add("a1").unwrap();
        assert_eq!(list.active_id, "a1");
        assert_eq!(list.accounts[1].name, "Account 2");
        list.rename("a1", "  work@example.com ").unwrap();
        assert_eq!(list.accounts[1].name, "work@example.com");
        list.select(DEFAULT_ID).unwrap();
        list.select("a1").unwrap();
        list.remove("a1").unwrap();
        assert_eq!(list.active_id, DEFAULT_ID);
        assert_eq!(list.remove(DEFAULT_ID), Err(AccountError::Default));
        assert_eq!(list.select("gone"), Err(AccountError::Unknown));
    }

    #[test]
    fn limits_and_folders() {
        let mut list = AccountList::default();
        for index in 0..7 {
            list.add(&format!("a{index}")).unwrap();
        }
        assert_eq!(list.add("a9"), Err(AccountError::TooMany));
        let root = Path::new("C:/NOAH/accounts");
        assert_eq!(
            list.active_folder(root, ProviderId::CodexCli),
            Some(root.join("codex_cli").join("a6"))
        );
        assert_eq!(
            AccountList::folder(root, ProviderId::CodexCli, DEFAULT_ID),
            None
        );
        assert_eq!(
            AccountList::folder(root, ProviderId::CodexCli, "../x"),
            None
        );
    }

    #[test]
    fn reads_noah1_lists_and_rejects_damaged_ones() {
        let saved = r#"{"activeId":"5f0c","accounts":[{"id":"default","name":"Account 1"},{"id":"5f0c","name":"me@x.com"}]}"#;
        assert_eq!(AccountList::from_json(saved).unwrap().active_id, "5f0c");
        assert!(AccountList::from_json(r#"{"activeId":"x","accounts":[]}"#).is_err());
        assert!(AccountList::from_json(r#"{"activeId":"default","accounts":[{"id":"default","name":"A"},{"id":"../../etc","name":"B"}]}"#).is_err());
    }
}
