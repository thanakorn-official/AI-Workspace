//! Agent definitions, the three work groups and their rules. Group Managers are these rules, not
//! extra model calls, so routing work costs no quota.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AgentGroup {
    Easy,
    Medium,
    Hard,
}

impl AgentGroup {
    pub const ALL: [AgentGroup; 3] = [Self::Easy, Self::Medium, Self::Hard];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Easy => "easy",
            Self::Medium => "medium",
            Self::Hard => "hard",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|group| group.as_str() == value)
    }
}

/// What an agent hands back, which decides how the engine checks it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum OutputKind {
    /// Edits files in the project; checked with Git afterwards.
    Edit,
    /// Reads the work of another agent and returns a verdict.
    Review,
    /// Returns a written answer; changes no files.
    Report,
}

impl OutputKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Edit => "edit",
            Self::Review => "review",
            Self::Report => "report",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        [Self::Edit, Self::Review, Self::Report]
            .into_iter()
            .find(|kind| kind.as_str() == value)
    }
}

/// Official CLIs NOAH can drive. There is no API-key provider.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ProviderId {
    ClaudeCode,
    CodexCli,
    Antigravity,
}

impl ProviderId {
    pub const ALL: [ProviderId; 3] = [Self::ClaudeCode, Self::CodexCli, Self::Antigravity];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::ClaudeCode => "claude_code",
            Self::CodexCli => "codex_cli",
            Self::Antigravity => "antigravity",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|provider| provider.as_str() == value)
    }
}

/// Model id meaning "let NOAH pick from what the CLI offers".
pub const AUTO_MODEL: &str = "auto";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct AgentDefinition {
    pub id: String,
    pub name: String,
    pub group: AgentGroup,
    /// Matches the `specialty` the Orchestrator writes on each task.
    pub specialty: String,
    pub description: String,
    pub goal: String,
    pub system_prompt: String,
    /// A key of the icon set in the window; empty means the CLI's own logo.
    #[serde(default)]
    pub icon: String,
    /// Use the Orchestrator's CLI, model and effort instead of the ones below, which are kept for
    /// when this is turned off again.
    #[serde(default)]
    pub follow_orchestrator: bool,
    pub provider_id: ProviderId,
    pub model_id: String,
    /// Reasoning effort, or `None` for the model's default.
    pub effort: Option<String>,
    /// Tools the CLI may use, such as `read`, `edit` and `shell`. `shell` also needs the run option.
    pub tools: Vec<String>,
    /// Path scopes (globs relative to the project) the agent may change.
    pub path_permissions: Vec<String>,
    /// Whether project memory is included in this agent's prompt.
    pub use_project_memory: bool,
    pub output_kind: OutputKind,
    /// JSON carries it as a plain number (at most 4 hours in milliseconds).
    #[ts(type = "number")]
    pub timeout_ms: u64,
    pub max_attempts: u32,
    pub enabled: bool,
    /// Shipped with NOAH. Built-in agents can be edited or disabled but are restored on reset.
    pub built_in: bool,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum AgentError {
    #[error("agent id must be 1-64 characters of a-z, 0-9 and '-'")]
    BadId,
    #[error("agent {0} must not be empty")]
    Empty(&'static str),
    #[error("agent {0} is too long")]
    TooLong(&'static str),
    #[error("icon must be at most 40 characters of a-z, 0-9 and '-'")]
    BadIcon,
    #[error("timeout must be between 1 minute and 4 hours")]
    BadTimeout,
    #[error("attempts must be between 1 and 10")]
    BadAttempts,
    #[error("path permission '{0}' must stay inside the project")]
    BadPath(String),
    #[error("unknown tool '{0}'")]
    BadTool(String),
}

pub const TOOLS: [&str; 3] = ["read", "edit", "shell"];

impl AgentDefinition {
    /// The agent as it works in a run: with the Orchestrator's CLI, model and effort when it is set
    /// to follow it.
    pub fn following(self, orchestrator: &AgentDefinition) -> Self {
        if !self.follow_orchestrator {
            return self;
        }
        Self {
            provider_id: orchestrator.provider_id,
            model_id: orchestrator.model_id.clone(),
            effort: orchestrator.effort.clone(),
            ..self
        }
    }

    /// The reasoning effort a call uses: the one set on the agent, otherwise one that follows its
    /// level (easy: low, medium: medium, hard: high). The Orchestrator keeps the model's default.
    pub fn effective_effort(&self) -> Option<String> {
        if let Some(effort) = &self.effort {
            return Some(effort.clone());
        }
        if self.id == ORCHESTRATOR_ID {
            return None;
        }
        Some(
            match self.group {
                AgentGroup::Easy => "low",
                AgentGroup::Medium => "medium",
                AgentGroup::Hard => "high",
            }
            .into(),
        )
    }

    /// Rejects definitions the engine could not run safely. Called on every save and every load.
    pub fn validate(&self) -> Result<(), AgentError> {
        let id_ok = !self.id.is_empty()
            && self.id.len() <= 64
            && self
                .id
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
        if !id_ok {
            return Err(AgentError::BadId);
        }
        for (field, value, max) in [
            ("name", &self.name, 80),
            ("specialty", &self.specialty, 64),
            ("model", &self.model_id, 120),
        ] {
            if value.trim().is_empty() {
                return Err(AgentError::Empty(field));
            }
            if value.chars().count() > max {
                return Err(AgentError::TooLong(field));
            }
        }
        let icon_ok = self.icon.len() <= 40
            && self
                .icon
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
        if !icon_ok {
            return Err(AgentError::BadIcon);
        }
        for (field, value, max) in [
            ("description", &self.description, 1_000),
            ("goal", &self.goal, 1_000),
            ("system prompt", &self.system_prompt, 20_000),
        ] {
            if value.chars().count() > max {
                return Err(AgentError::TooLong(field));
            }
        }
        if !(60_000..=4 * 60 * 60_000).contains(&self.timeout_ms) {
            return Err(AgentError::BadTimeout);
        }
        if !(1..=10).contains(&self.max_attempts) {
            return Err(AgentError::BadAttempts);
        }
        for tool in &self.tools {
            if !TOOLS.contains(&tool.as_str()) {
                return Err(AgentError::BadTool(tool.clone()));
            }
        }
        for scope in &self.path_permissions {
            if !is_safe_scope(scope) {
                return Err(AgentError::BadPath(scope.clone()));
            }
        }
        Ok(())
    }
}

/// A scope is a relative glob that cannot climb out of the project or name a drive.
pub fn is_safe_scope(scope: &str) -> bool {
    let scope = scope.trim();
    !scope.is_empty()
        && scope.len() <= 1_024
        && !scope.starts_with('/')
        && !scope.starts_with('\\')
        && !scope.contains(':')
        && !scope.contains('\0')
        && scope.split(['/', '\\']).all(|part| part != "..")
}

/// How a group runs the work routed to it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct GroupPolicy {
    pub group: AgentGroup,
    /// Tasks of this group that may run at the same time.
    pub concurrency: u32,
    /// Attempts per task, the first one included: 2 means one retry.
    pub max_attempts: u32,
    /// A reviewer agent checks the work after the file checks pass.
    pub review: bool,
    /// The Orchestrator signs off on the combined result.
    pub orchestrator_signoff: bool,
}

impl GroupPolicy {
    pub fn default_for(group: AgentGroup) -> Self {
        match group {
            AgentGroup::Easy => Self {
                group,
                concurrency: 4,
                max_attempts: 2,
                review: false,
                orchestrator_signoff: false,
            },
            AgentGroup::Medium => Self {
                group,
                concurrency: 4,
                max_attempts: 3,
                review: true,
                orchestrator_signoff: false,
            },
            AgentGroup::Hard => Self {
                group,
                concurrency: 2,
                max_attempts: 4,
                review: true,
                orchestrator_signoff: true,
            },
        }
    }

    pub fn validate(&self) -> Result<(), AgentError> {
        if !(1..=8).contains(&self.concurrency) || !(1..=10).contains(&self.max_attempts) {
            return Err(AgentError::BadAttempts);
        }
        Ok(())
    }
}

/// The icon a shipped agent wears until the user picks another.
pub fn default_icon(id: &str) -> &'static str {
    match id {
        "text-processing" => "file-text",
        "information-retrieval" => "search",
        "basic-data" => "database",
        "simple-tasks" => "list-checks",
        "content-design" => "palette",
        "development" => "code",
        "planning" => "map",
        "quality-control" => "circle-check",
        "research-analysis" => "microscope",
        "advanced-development" => "terminal",
        "advanced-optimization" => "gauge",
        "multi-agent-management" => "network",
        "security-risk" => "shield",
        "strategic-intelligence" => "compass",
        "system-architecture" => "layers",
        _ => "",
    }
}

/// The specialists NOAH ships with: four easy, five medium and six hard roles.
pub fn default_agents() -> Vec<AgentDefinition> {
    use AgentGroup::*;
    use OutputKind::*;
    let specs: [(&str, &str, AgentGroup, OutputKind, &str); 15] = [
        (
            "text-processing",
            "Text Processing",
            Easy,
            Edit,
            "Rewrites, formats and fixes text and copy in project files.",
        ),
        (
            "information-retrieval",
            "Information Retrieval",
            Easy,
            Report,
            "Finds where something is in the project and reports it.",
        ),
        (
            "basic-data",
            "Basic Data",
            Easy,
            Edit,
            "Small edits to data and configuration files.",
        ),
        (
            "simple-tasks",
            "Simple Tasks",
            Easy,
            Edit,
            "Small, well-defined code changes in one or two files.",
        ),
        (
            "research-analysis",
            "Research & Analysis",
            Medium,
            Report,
            "Reads the code base and explains how something works or why it fails.",
        ),
        (
            "development",
            "Development",
            Medium,
            Edit,
            "Implements features and fixes across several files.",
        ),
        (
            "planning",
            "Planning",
            Medium,
            Report,
            "Breaks a larger goal into concrete, ordered steps.",
        ),
        (
            "content-design",
            "Content & Design",
            Medium,
            Edit,
            "Builds and refines UI, styles and written content.",
        ),
        (
            "quality-control",
            "Quality Control",
            Medium,
            Review,
            "Reviews changes against the acceptance criteria.",
        ),
        (
            "strategic-intelligence",
            "Strategic Intelligence",
            Hard,
            Report,
            "Weighs options and trade-offs for decisions with lasting impact.",
        ),
        (
            "system-architecture",
            "System Architecture",
            Hard,
            Edit,
            "Restructures modules, boundaries and data flow.",
        ),
        (
            "advanced-development",
            "Advanced Development",
            Hard,
            Edit,
            "Complex changes that touch many parts of the system.",
        ),
        (
            "security-risk",
            "Security & Risk",
            Hard,
            Review,
            "Reviews changes for security, privacy and data-loss risks.",
        ),
        (
            "advanced-optimization",
            "Advanced Optimization",
            Hard,
            Edit,
            "Finds and fixes performance problems with measurements.",
        ),
        (
            "multi-agent-management",
            "Multi-Agent Management",
            Hard,
            Report,
            "Coordinates work that spans several specialists.",
        ),
    ];
    specs
        .into_iter()
        .map(
            |(id, name, group, output_kind, description)| AgentDefinition {
                id: id.into(),
                name: name.into(),
                group,
                specialty: id.into(),
                description: description.into(),
                goal: description.into(),
                system_prompt: String::new(),
                icon: default_icon(id).into(),
                follow_orchestrator: false,
                provider_id: ProviderId::ClaudeCode,
                model_id: AUTO_MODEL.into(),
                effort: None,
                tools: match output_kind {
                    Edit => vec!["read".into(), "edit".into()],
                    Review | Report => vec!["read".into()],
                },
                path_permissions: vec!["**".into()],
                use_project_memory: true,
                output_kind,
                timeout_ms: 2 * 60 * 60_000,
                max_attempts: GroupPolicy::default_for(group).max_attempts,
                enabled: true,
                built_in: true,
            },
        )
        .collect()
}

/// The Orchestrator: plans each run and signs off hard work. It is not a specialist, so the router
/// never gives it tasks; the user can change its CLI, model and prompt in the Agents page.
pub fn default_orchestrator() -> AgentDefinition {
    AgentDefinition {
        id: ORCHESTRATOR_ID.into(),
        name: "Orchestrator".into(),
        group: AgentGroup::Hard,
        specialty: "orchestration".into(),
        description:
            "Splits the request into tasks, picks a group for each and signs off hard work.".into(),
        goal: "Deliver the request with the fewest, smallest tasks that can be checked.".into(),
        system_prompt: String::new(),
        icon: "crown".into(),
        follow_orchestrator: false,
        provider_id: ProviderId::ClaudeCode,
        model_id: AUTO_MODEL.into(),
        effort: None,
        tools: vec!["read".into()],
        path_permissions: vec!["**".into()],
        use_project_memory: true,
        output_kind: OutputKind::Review,
        timeout_ms: 60 * 60_000,
        max_attempts: 1,
        enabled: true,
        built_in: true,
    }
}

pub const ORCHESTRATOR_ID: &str = "orchestrator";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_orchestrator_is_valid_and_not_a_specialist() {
        let orchestrator = default_orchestrator();
        orchestrator.validate().unwrap();
        assert!(
            default_agents()
                .iter()
                .all(|agent| agent.id != orchestrator.id)
        );
    }

    #[test]
    fn default_agents_are_valid_and_cover_every_group() {
        let agents = default_agents();
        assert_eq!(agents.len(), 15);
        for agent in &agents {
            agent.validate().unwrap();
        }
        let count = |group| agents.iter().filter(|agent| agent.group == group).count();
        assert_eq!(
            (
                count(AgentGroup::Easy),
                count(AgentGroup::Medium),
                count(AgentGroup::Hard)
            ),
            (4, 5, 6)
        );
        // Only agents that edit files get the edit tool by default.
        assert!(
            agents
                .iter()
                .all(|agent| agent.tools.contains(&"edit".to_string())
                    == (agent.output_kind == OutputKind::Edit))
        );
    }

    #[test]
    fn scopes_cannot_leave_the_project() {
        for bad in [
            "../x",
            "a/../../b",
            "/etc",
            "C:/Windows",
            "\\\\server\\share",
            "",
        ] {
            assert!(!is_safe_scope(bad), "{bad}");
        }
        for good in ["**", "src/**", "docs/readme.md"] {
            assert!(is_safe_scope(good), "{good}");
        }
    }

    #[test]
    fn validation_rejects_unsafe_definitions() {
        let mut agent = default_agents().remove(0);
        agent.id = "Bad Id".into();
        assert_eq!(agent.validate(), Err(AgentError::BadId));
        let mut agent = default_agents().remove(0);
        agent.tools.push("network".into());
        assert_eq!(agent.validate(), Err(AgentError::BadTool("network".into())));
        let mut agent = default_agents().remove(0);
        agent.timeout_ms = 1_000;
        assert_eq!(agent.validate(), Err(AgentError::BadTimeout));
    }

    #[test]
    fn unknown_fields_are_rejected() {
        let mut value = serde_json::to_value(default_agents().remove(0)).unwrap();
        value["apiKey"] = "x".into();
        assert!(serde_json::from_value::<AgentDefinition>(value).is_err());
    }

    #[test]
    fn effort_follows_the_level_unless_one_is_set() {
        let mut agent = default_agents().remove(0);
        agent.group = AgentGroup::Easy;
        assert_eq!(agent.effective_effort().as_deref(), Some("low"));
        agent.group = AgentGroup::Hard;
        assert_eq!(agent.effective_effort().as_deref(), Some("high"));
        agent.effort = Some("minimal".into());
        assert_eq!(agent.effective_effort().as_deref(), Some("minimal"));
        assert_eq!(default_orchestrator().effective_effort(), None);
    }

    #[test]
    fn every_shipped_agent_has_an_icon_and_bad_icons_are_refused() {
        for agent in default_agents() {
            assert!(!agent.icon.is_empty(), "{} has no icon", agent.id);
            agent.validate().unwrap();
        }
        let mut agent = default_agents().remove(0);
        agent.icon = "../x".into();
        assert_eq!(agent.validate(), Err(AgentError::BadIcon));
        agent.icon = String::new();
        agent.validate().unwrap();
    }
}
