//! How the engine reaches an agent. Production uses the official CLIs; tests use a scripted caller,
//! so engine tests never reach a real account.

use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use noah_core::agents::{AgentDefinition, ProviderId};
use noah_core::results::InvocationKind;
use noah_providers::discovery::{self, CliInstall};
use noah_providers::env::cli_environment;
use noah_providers::runner::Cancel;
use noah_providers::{Invocation, Outcome, ProviderError, ProviderEvent, adapter, invoke, prompt};
use serde_json::Value;

/// Which login of a CLI a call uses.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum Login {
    /// The one that is active in Settings.
    #[default]
    Active,
    /// The user's normal login.
    Normal,
    /// The login folder of an added account.
    Folder(PathBuf),
}

pub struct CallRequest {
    pub agent: AgentDefinition,
    pub login: Login,
    pub kind: InvocationKind,
    /// The task, plan request or review evidence, sent to the agent as untrusted data.
    pub data: Value,
    pub workdir: PathBuf,
    pub allow_shell: bool,
    /// `None` lets the CLI choose its default model.
    pub model: Option<String>,
    pub cancel: Cancel,
}

pub trait AgentCaller: Send + Sync {
    fn call(
        &self,
        request: CallRequest,
        on_event: &(dyn Fn(ProviderEvent) + Send + Sync),
    ) -> impl Future<Output = Result<Outcome, ProviderError>> + Send;
}

/// The login folder of the active added account per CLI, shared by everything that starts a CLI.
/// A CLI with no entry uses the user's normal login.
pub type AccountHomes = std::sync::Arc<Mutex<HashMap<ProviderId, PathBuf>>>;

/// Calls the official CLI each agent is set to use.
pub struct CliCaller {
    /// The environment CLIs are built from (normally this process's).
    source_env: Vec<(String, String)>,
    /// The login folder of the active added account per CLI; absent means the normal login.
    account_homes: AccountHomes,
    installs: Mutex<HashMap<ProviderId, CliInstall>>,
}

impl CliCaller {
    pub fn new(source_env: Vec<(String, String)>) -> Self {
        Self::with_account_homes(source_env, AccountHomes::default())
    }

    /// A caller that follows `homes`, which the app shares with everything that starts a CLI.
    pub fn with_account_homes(source_env: Vec<(String, String)>, homes: AccountHomes) -> Self {
        Self {
            source_env,
            account_homes: homes,
            installs: Mutex::new(HashMap::new()),
        }
    }

    pub fn set_account_home(&self, provider: ProviderId, home: Option<PathBuf>) {
        if let Ok(mut homes) = self.account_homes.lock() {
            match home {
                Some(home) => homes.insert(provider, home),
                None => homes.remove(&provider),
            };
        }
    }

    fn env(&self, provider: ProviderId, login: &Login) -> Vec<(String, String)> {
        let home = match login {
            Login::Active => self
                .account_homes
                .lock()
                .ok()
                .and_then(|homes| homes.get(&provider).cloned()),
            Login::Normal => None,
            Login::Folder(folder) => Some(folder.clone()),
        };
        cli_environment(provider, self.source_env.clone(), home.as_deref())
    }

    async fn install(&self, provider: ProviderId, env: &[(String, String)]) -> Option<CliInstall> {
        if let Some(found) = self
            .installs
            .lock()
            .ok()
            .and_then(|installs| installs.get(&provider).cloned())
            && found.path.is_file()
        {
            return Some(found);
        }
        let found = discovery::find(provider, env).await?;
        if let Ok(mut installs) = self.installs.lock() {
            installs.insert(provider, found.clone());
        }
        Some(found)
    }
}

impl AgentCaller for CliCaller {
    async fn call(
        &self,
        request: CallRequest,
        on_event: &(dyn Fn(ProviderEvent) + Send + Sync),
    ) -> Result<Outcome, ProviderError> {
        let provider = request.agent.provider_id;
        let env = self.env(provider, &request.login);
        let install = self
            .install(provider, &env)
            .await
            .ok_or(ProviderError::NotInstalled(provider))?;
        let timeout = Duration::from_millis(request.agent.timeout_ms);
        let invocation = Invocation {
            kind: request.kind,
            agent_id: request.agent.id.clone(),
            model: request.model.clone(),
            effort: request.agent.effective_effort(),
            prompt: prompt::build(
                request.kind,
                &request.agent,
                request.allow_shell,
                &request.data,
            ),
            workdir: request.workdir,
            allow_shell: request.allow_shell,
            resume: None,
            timeout,
            // A CLI that prints nothing for 15 minutes is stuck, not thinking.
            idle_timeout: Some(timeout.min(Duration::from_secs(15 * 60))),
        };
        invoke(
            adapter(provider),
            &install.path,
            env,
            &invocation,
            &request.cancel,
            on_event,
        )
        .await
    }
}
