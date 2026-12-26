//! What each kind of agent call must hand back. CLI output is untrusted: it is parsed into these
//! types with unknown fields rejected, then checked with `validate` before the engine acts on it.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use ts_rs::TS;

use crate::agents::{AgentGroup, is_safe_scope};
use crate::shared::NoteDraft;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum InvocationKind {
    /// Instant Chat and questions about a project. Read-only.
    Chat,
    /// The Orchestrator splits a request into tasks. Read-only.
    Plan,
    /// A specialist does one task and edits files in the project.
    Execute,
    /// A reviewer checks a finished task. Read-only.
    Review,
    /// A specialist answers a task in writing (research, planning). Read-only.
    Report,
}

impl InvocationKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Chat => "chat",
            Self::Plan => "plan",
            Self::Execute => "execute",
            Self::Review => "review",
            Self::Report => "report",
        }
    }

    /// Only execution may change files. Every other call runs with read-only tools.
    pub fn edits_files(self) -> bool {
        self == Self::Execute
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct ChatResult {
    pub reply: String,
    /// A task the user could run, when the question turned out to be a request for work.
    pub suggested_task: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Priority {
    Low,
    Normal,
    High,
    Urgent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
// ts-rs prints a notice that it ignores deny_unknown_fields here; serde still applies it.
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
#[ts(export)]
pub enum Verification {
    FileExists { path: String },
    FileContains { path: String, text: String },
    GitDiffNonempty,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct PlannedTask {
    pub id: String,
    pub title: String,
    pub description: String,
    /// Routed to an enabled agent with the same specialty in the task's group.
    pub specialty: String,
    pub complexity: AgentGroup,
    /// The team the Orchestrator chose, by id. The engine replaces an unknown one with the team
    /// that holds the agent it picked, or none.
    #[serde(default)]
    pub team: Option<String>,
    /// The task cannot be finished without running a command, such as a test whose result it must
    /// report. Only an agent that may run commands gets it. Absent in plans from before this field.
    #[serde(default)]
    pub needs_commands: bool,
    pub priority: Priority,
    pub dependencies: Vec<String>,
    pub allowed_paths: Vec<String>,
    pub acceptance_criteria: Vec<String>,
    pub verification: Vec<Verification>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct PlanResult {
    pub goal: String,
    pub tasks: Vec<PlannedTask>,
    /// What the Orchestrator learned about the project, for the agents. Absent in older plans.
    #[serde(default)]
    pub notes: Vec<NoteDraft>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct WorkerResult {
    /// What the agent did. The files it changed are read from Git, not from this text.
    pub summary: String,
    /// What it learned about the project, for the agents after it.
    #[serde(default)]
    pub notes: Vec<NoteDraft>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub enum Verdict {
    #[serde(rename = "PASS")]
    Pass,
    #[serde(rename = "FAIL")]
    Fail,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Severity {
    Low,
    Medium,
    High,
    Critical,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct Finding {
    pub severity: Severity,
    pub file: Option<String>,
    pub description: String,
    pub required_correction: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct CriterionResult {
    pub criterion: String,
    pub passed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct ReviewResult {
    pub verdict: Verdict,
    pub summary: String,
    pub findings: Vec<Finding>,
    pub acceptance_criteria: Vec<CriterionResult>,
}

/// A validated result of any kind.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentResult {
    Chat(ChatResult),
    Plan(PlanResult),
    Execute(WorkerResult),
    Review(ReviewResult),
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum ResultError {
    #[error("the agent's answer did not match the {kind} format: {detail}")]
    Shape { kind: &'static str, detail: String },
    #[error("the agent's answer is not usable: {0}")]
    Invalid(String),
}

const MAX_TEXT: usize = 20_000;
const MAX_TASKS: usize = 40;
const MAX_LIST: usize = 50;

impl AgentResult {
    /// Parses and checks one structured answer from a CLI.
    pub fn parse(kind: InvocationKind, value: Value) -> Result<Self, ResultError> {
        let shape = |error: serde_json::Error| ResultError::Shape {
            kind: kind.as_str(),
            detail: error.to_string().chars().take(300).collect(),
        };
        let result = match kind {
            InvocationKind::Chat => Self::Chat(serde_json::from_value(value).map_err(shape)?),
            InvocationKind::Plan => Self::Plan(serde_json::from_value(value).map_err(shape)?),
            InvocationKind::Execute | InvocationKind::Report => {
                Self::Execute(serde_json::from_value(value).map_err(shape)?)
            }
            InvocationKind::Review => Self::Review(serde_json::from_value(value).map_err(shape)?),
        };
        result.validate()?;
        Ok(result)
    }

    fn validate(&self) -> Result<(), ResultError> {
        let invalid = |message: String| Err(ResultError::Invalid(message));
        match self {
            Self::Chat(chat) => {
                text("reply", &chat.reply, MAX_TEXT, true)?;
                if let Some(task) = &chat.suggested_task {
                    text("suggested task", task, 4_000, false)?;
                }
            }
            Self::Execute(worker) => text("summary", &worker.summary, MAX_TEXT, false)?,
            Self::Review(review) => {
                text("summary", &review.summary, MAX_TEXT, false)?;
                if review.findings.len() > MAX_LIST || review.acceptance_criteria.len() > MAX_LIST {
                    return invalid("the review lists too many items".into());
                }
                for finding in &review.findings {
                    text("finding", &finding.description, 4_000, true)?;
                    text("correction", &finding.required_correction, 4_000, false)?;
                }
            }
            Self::Plan(plan) => {
                text("goal", &plan.goal, 4_000, true)?;
                if plan.tasks.is_empty() || plan.tasks.len() > MAX_TASKS {
                    return invalid(format!("a plan needs 1 to {MAX_TASKS} tasks"));
                }
                for task in &plan.tasks {
                    validate_task(task)?;
                }
                let graph: Vec<(&str, Vec<&str>)> = plan
                    .tasks
                    .iter()
                    .map(|task| {
                        let deps = task.dependencies.iter().map(String::as_str).collect();
                        (task.id.as_str(), deps)
                    })
                    .collect();
                crate::plan::waves(&graph)
                    .map_err(|error| ResultError::Invalid(error.to_string()))?;
            }
        }
        Ok(())
    }
}

/// Checks a plan NOAH built itself (from a workflow) by the same rules as one from the Orchestrator.
pub fn validate_plan(plan: &PlanResult) -> Result<(), ResultError> {
    AgentResult::Plan(plan.clone()).validate()
}

fn text(field: &str, value: &str, max: usize, required: bool) -> Result<(), ResultError> {
    if required && value.trim().is_empty() {
        return Err(ResultError::Invalid(format!("{field} is empty")));
    }
    if value.chars().count() > max {
        return Err(ResultError::Invalid(format!("{field} is too long")));
    }
    Ok(())
}

fn validate_task(task: &PlannedTask) -> Result<(), ResultError> {
    let id_ok = !task.id.is_empty()
        && task.id.len() <= 64
        && task
            .id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !id_ok {
        return Err(ResultError::Invalid(format!(
            "task id '{}' must be 1-64 letters, digits, '-' or '_'",
            task.id.chars().take(70).collect::<String>()
        )));
    }
    text("task title", &task.title, 200, true)?;
    text("task description", &task.description, 8_000, true)?;
    text("task specialty", &task.specialty, 64, true)?;
    if task.allowed_paths.is_empty() || task.acceptance_criteria.is_empty() {
        return Err(ResultError::Invalid(format!(
            "task '{}' needs allowed paths and acceptance criteria",
            task.id
        )));
    }
    for list in [
        &task.dependencies,
        &task.allowed_paths,
        &task.acceptance_criteria,
    ] {
        if list.len() > MAX_LIST {
            return Err(ResultError::Invalid(format!(
                "task '{}' lists too many items",
                task.id
            )));
        }
    }
    if task.verification.len() > MAX_LIST {
        return Err(ResultError::Invalid(format!(
            "task '{}' lists too many checks",
            task.id
        )));
    }
    for scope in &task.allowed_paths {
        if !is_safe_scope(scope) {
            return Err(ResultError::Invalid(format!(
                "task '{}' asks for a path outside the project",
                task.id
            )));
        }
    }
    for check in &task.verification {
        match check {
            Verification::FileExists { path } | Verification::FileContains { path, .. }
                if !is_safe_scope(path) =>
            {
                return Err(ResultError::Invalid(format!(
                    "task '{}' checks a path outside the project",
                    task.id
                )));
            }
            _ => {}
        }
    }
    Ok(())
}

fn strict(properties: Value) -> Value {
    let required: Vec<String> = properties
        .as_object()
        .map(|map| map.keys().cloned().collect())
        .unwrap_or_default();
    json!({ "type": "object", "properties": properties, "required": required, "additionalProperties": false })
}

/// The JSON Schema each CLI is told to follow. It matches the types above; a test keeps them in step.
pub fn output_schema(kind: InvocationKind) -> Value {
    let string = json!({ "type": "string" });
    let nullable = json!({ "anyOf": [{ "type": "string" }, { "type": "null" }] });
    let strings = json!({ "type": "array", "items": { "type": "string" } });
    let some_strings = json!({ "type": "array", "items": { "type": "string" }, "minItems": 1 });
    let notes =
        json!({ "type": "array", "items": strict(json!({ "text": string, "files": strings })) });
    match kind {
        InvocationKind::Chat => strict(json!({ "reply": string, "suggestedTask": nullable })),
        InvocationKind::Execute | InvocationKind::Report => {
            strict(json!({ "summary": string, "notes": notes }))
        }
        InvocationKind::Review => strict(json!({
            "verdict": { "type": "string", "enum": ["PASS", "FAIL"] },
            "summary": string,
            "findings": { "type": "array", "items": strict(json!({
                "severity": { "type": "string", "enum": ["low", "medium", "high", "critical"] },
                "file": nullable,
                "description": string,
                "requiredCorrection": string,
            })) },
            "acceptanceCriteria": { "type": "array", "items": strict(json!({
                "criterion": string,
                "passed": { "type": "boolean" },
            })) },
        })),
        InvocationKind::Plan => {
            let check = json!({ "anyOf": [
                strict(json!({ "type": { "type": "string", "enum": ["file_exists"] }, "path": string })),
                strict(json!({ "type": { "type": "string", "enum": ["file_contains"] }, "path": string, "text": string })),
                strict(json!({ "type": { "type": "string", "enum": ["git_diff_nonempty"] } })),
            ] });
            let task = strict(json!({
                "id": string,
                "title": string,
                "description": string,
                "specialty": string,
                "complexity": { "type": "string", "enum": ["easy", "medium", "hard"] },
                "team": nullable,
                "needsCommands": { "type": "boolean" },
                "priority": { "type": "string", "enum": ["low", "normal", "high", "urgent"] },
                "dependencies": strings,
                "allowedPaths": some_strings,
                "acceptanceCriteria": some_strings,
                "verification": { "type": "array", "items": check },
            }));
            strict(
                json!({ "goal": string, "tasks": { "type": "array", "items": task, "minItems": 1 }, "notes": notes }),
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan_value() -> Value {
        json!({
            "goal": "Add a footer",
            "notes": [{ "text": "Pages share site/base.html.", "files": ["site/base.html"] }],
            "tasks": [{
                "id": "t1", "title": "Footer", "description": "Add footer.html",
                "specialty": "frontend", "complexity": "easy", "team": null, "needsCommands": false, "priority": "normal",
                "dependencies": [], "allowedPaths": ["site/**"],
                "acceptanceCriteria": ["footer exists"],
                "verification": [{ "type": "file_exists", "path": "site/footer.html" }, { "type": "git_diff_nonempty" }]
            }]
        })
    }

    #[test]
    fn parses_each_kind() {
        let chat = AgentResult::parse(
            InvocationKind::Chat,
            json!({ "reply": "hi", "suggestedTask": null }),
        );
        assert!(matches!(chat, Ok(AgentResult::Chat(_))));
        assert!(AgentResult::parse(InvocationKind::Plan, plan_value()).is_ok());
        assert!(AgentResult::parse(InvocationKind::Execute, json!({ "summary": "done" })).is_ok());
        let review = json!({ "verdict": "FAIL", "summary": "x", "findings": [{ "severity": "high", "file": null, "description": "d", "requiredCorrection": "c" }], "acceptanceCriteria": [{ "criterion": "a", "passed": false }] });
        assert!(AgentResult::parse(InvocationKind::Review, review).is_ok());
    }

    #[test]
    fn rejects_unknown_fields_and_old_change_lists() {
        // NOAH 1 workers returned file contents; NOAH 2 reads edits from Git instead.
        let old = json!({ "summary": "done", "changes": [] });
        assert!(matches!(
            AgentResult::parse(InvocationKind::Execute, old),
            Err(ResultError::Shape { .. })
        ));
        let mut plan = plan_value();
        plan["tasks"][0]["verification"][0]["extra"] = json!(1);
        assert!(AgentResult::parse(InvocationKind::Plan, plan).is_err());
    }

    #[test]
    fn rejects_unsafe_plans() {
        let mut escape = plan_value();
        escape["tasks"][0]["allowedPaths"] = json!(["../outside/**"]);
        assert!(matches!(
            AgentResult::parse(InvocationKind::Plan, escape),
            Err(ResultError::Invalid(_))
        ));

        let mut cycle = plan_value();
        cycle["tasks"][0]["dependencies"] = json!(["t1"]);
        assert!(AgentResult::parse(InvocationKind::Plan, cycle).is_err());

        let mut bad_id = plan_value();
        bad_id["tasks"][0]["id"] = json!("t 1; rm");
        assert!(AgentResult::parse(InvocationKind::Plan, bad_id).is_err());

        let empty = json!({ "goal": "x", "tasks": [] });
        assert!(AgentResult::parse(InvocationKind::Plan, empty).is_err());
    }

    /// Every field the schema requires must be one the Rust type accepts, and the other way round.
    #[test]
    fn schema_matches_types() {
        fn required(schema: &Value) -> Vec<String> {
            let mut keys: Vec<String> = schema["required"]
                .as_array()
                .unwrap()
                .iter()
                .map(|key| key.as_str().unwrap().to_string())
                .collect();
            keys.sort();
            keys
        }
        let keys = |value: &Value| {
            let mut keys: Vec<String> = value.as_object().unwrap().keys().cloned().collect();
            keys.sort();
            keys
        };
        let plan = plan_value();
        let schema = output_schema(InvocationKind::Plan);
        assert_eq!(required(&schema), keys(&plan));
        assert_eq!(
            required(&schema["properties"]["tasks"]["items"]),
            keys(&plan["tasks"][0])
        );
        let chat = serde_json::to_value(ChatResult {
            reply: "a".into(),
            suggested_task: None,
        })
        .unwrap();
        assert_eq!(required(&output_schema(InvocationKind::Chat)), keys(&chat));
        let review = serde_json::to_value(ReviewResult {
            verdict: Verdict::Pass,
            summary: String::new(),
            findings: vec![],
            acceptance_criteria: vec![],
        })
        .unwrap();
        assert_eq!(
            required(&output_schema(InvocationKind::Review)),
            keys(&review)
        );
        assert_eq!(
            required(&output_schema(InvocationKind::Execute)),
            vec!["notes".to_string(), "summary".to_string()]
        );
        assert_eq!(
            required(&schema["properties"]["notes"]["items"]),
            keys(&plan["notes"][0])
        );
    }
}
