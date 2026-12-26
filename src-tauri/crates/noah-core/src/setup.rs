//! What the user settles for a project before work starts: what it is, when it is done, which parts
//! may change, and which accounts plan and do the work. Asked once, or before every run.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::agents::{ProviderId, is_safe_scope};

/// One of the accounts a CLI is signed in with.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct AccountRef {
    pub provider_id: ProviderId,
    pub account_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct ProjectSetup {
    /// What the project is, in the user's words.
    pub about: String,
    /// What has to be true for the work to count as finished.
    pub done_when: String,
    /// The projects in the folder that may change, by path ("" for the folder's own files). Empty:
    /// everything in the folder.
    pub projects: Vec<String>,
    /// Paths nobody may change, as globs.
    pub keep_out: Vec<String>,
    /// The account that plans, divides the work and checks the whole.
    pub manager: AccountRef,
    /// The manager's model, or "auto".
    pub model_id: String,
    /// The accounts that do the tasks. Empty: the manager's.
    pub helpers: Vec<AccountRef>,
    /// The manager checks the finished work against the request, and has what is missing done.
    pub until_done: bool,
    /// Ask before every run, not only the first.
    pub ask_every_time: bool,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum SetupError {
    #[error("Describe the project in up to 4,000 characters.")]
    TooLong,
    #[error("The path '{0}' must stay inside the project.")]
    BadPath(String),
    #[error("Choose a model, or auto, for the account that manages the work.")]
    BadModel,
    #[error("The project setup lists too many items.")]
    TooMany,
}

impl ProjectSetup {
    pub fn validate(&self) -> Result<(), SetupError> {
        if [&self.about, &self.done_when]
            .iter()
            .any(|text| text.chars().count() > 4_000)
        {
            return Err(SetupError::TooLong);
        }
        if self.projects.len() > 100 || self.keep_out.len() > 100 || self.helpers.len() > 50 {
            return Err(SetupError::TooMany);
        }
        let paths = self.projects.iter().filter(|path| !path.is_empty());
        if let Some(bad) = paths
            .chain(&self.keep_out)
            .find(|path| !is_safe_scope(path))
        {
            return Err(SetupError::BadPath(bad.clone()));
        }
        let model = self.model_id.trim();
        if model.is_empty()
            || model.chars().count() > 120
            || model.chars().any(|c| c.is_control() || c.is_whitespace())
        {
            return Err(SetupError::BadModel);
        }
        Ok(())
    }

    /// The accounts that do the tasks, each once.
    pub fn workers(&self) -> Vec<AccountRef> {
        let mut workers: Vec<AccountRef> = Vec::new();
        for account in &self.helpers {
            if !workers.contains(account) {
                workers.push(account.clone());
            }
        }
        if workers.is_empty() {
            workers.push(self.manager.clone());
        }
        workers
    }
}

/// A project in the folder, as a run knows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunProject {
    /// Relative to the folder; "" for the folder's own files.
    pub path: String,
    pub name: String,
    /// Whether it is a Git repository of its own.
    pub own_git: bool,
    pub may_change: bool,
}

/// The part of the setup a run keeps as it was when the run began.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunSetup {
    pub about: String,
    pub done_when: String,
    pub projects: Vec<RunProject>,
    pub keep_out: Vec<String>,
    pub until_done: bool,
}

impl RunSetup {
    /// Whether the run may change files of the project that holds `path`: the innermost one counts.
    /// `keep_out` is checked apart, with the other path scopes.
    pub fn may_change(&self, path: &str) -> bool {
        let fold = |text: &str| crate::project_key(text);
        let path = fold(path);
        self.projects
            .iter()
            .filter(|project| {
                let own = fold(&project.path);
                own.is_empty()
                    || path
                        .strip_prefix(own.as_str())
                        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
            })
            .max_by_key(|project| project.path.len())
            .is_none_or(|project| project.may_change)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account(provider_id: ProviderId, id: &str) -> AccountRef {
        AccountRef {
            provider_id,
            account_id: id.into(),
        }
    }

    fn setup() -> ProjectSetup {
        ProjectSetup {
            about: "A shop".into(),
            done_when: String::new(),
            projects: vec!["".into(), "apps/api".into()],
            keep_out: vec!["docs/**".into()],
            manager: account(ProviderId::ClaudeCode, "default"),
            model_id: "auto".into(),
            helpers: Vec::new(),
            until_done: true,
            ask_every_time: false,
        }
    }

    #[test]
    fn a_setup_is_checked() {
        assert_eq!(setup().validate(), Ok(()));
        let bad = |change: fn(&mut ProjectSetup)| {
            let mut setup = setup();
            change(&mut setup);
            setup.validate().unwrap_err()
        };
        assert_eq!(
            bad(|setup| setup.about = "x".repeat(4_001)),
            SetupError::TooLong
        );
        assert_eq!(
            bad(|setup| setup.projects.push("../other".into())),
            SetupError::BadPath("../other".into())
        );
        assert_eq!(
            bad(|setup| setup.keep_out.push("C:/x".into())),
            SetupError::BadPath("C:/x".into())
        );
        assert_eq!(
            bad(|setup| setup.model_id = " ".into()),
            SetupError::BadModel
        );
    }

    #[test]
    fn the_manager_does_the_work_when_nobody_helps() {
        let mut setup = setup();
        assert_eq!(setup.workers(), vec![setup.manager.clone()]);
        let codex = account(ProviderId::CodexCli, "a1");
        setup.helpers = vec![codex.clone(), codex.clone()];
        assert_eq!(setup.workers(), vec![codex]);
    }

    #[test]
    fn the_innermost_project_decides_what_may_change() {
        let project = |path: &str, may_change| RunProject {
            path: path.into(),
            name: path.into(),
            own_git: true,
            may_change,
        };
        let run = RunSetup {
            projects: vec![
                project("", false),
                project("shop", true),
                project("shop/plugins/pay", false),
            ],
            ..RunSetup::default()
        };
        assert!(run.may_change("shop/src/a.ts"));
        assert!(!run.may_change("shop/plugins/pay/a.ts"));
        assert!(!run.may_change("shopping/a.ts"));
        assert!(!run.may_change("README.md"));
        assert!(RunSetup::default().may_change("anything"));
    }
}
