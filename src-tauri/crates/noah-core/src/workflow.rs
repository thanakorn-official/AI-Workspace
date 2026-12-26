//! Workflows: a fixed graph of steps the user draws instead of letting the Orchestrator plan.
//! Start → Agent steps (implement or review) → Decision (approved / needs changes) → End.
//! The JSON matches NOAH 1, so imported workflows open as they were.

use crate::agents::{AUTO_MODEL, AgentDefinition, AgentGroup, OutputKind, ProviderId};
use crate::results::{PlanResult, PlannedTask, Priority, validate_plan};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct Position {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum StepMode {
    #[default]
    Implement,
    Review,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Outcome {
    Approved,
    NeedsChanges,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct RouteLabels {
    pub approved: String,
    pub needs_changes: String,
}

impl Default for RouteLabels {
    fn default() -> Self {
        Self {
            approved: "approved".into(),
            needs_changes: "needs changes".into(),
        }
    }
}

fn auto_model() -> String {
    AUTO_MODEL.into()
}

fn yes() -> bool {
    true
}

fn finished() -> String {
    "Workflow completed.".into()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
// Unknown fields are tolerated on steps, so workflows saved by other NOAH versions still open.
#[serde(tag = "type", rename_all = "snake_case")]
#[ts(export)]
pub enum WorkflowNode {
    Start {
        id: String,
        name: String,
        position: Position,
    },
    Agent {
        id: String,
        name: String,
        position: Position,
        #[serde(default)]
        mode: StepMode,
        #[serde(rename = "providerId")]
        #[ts(rename = "providerId")]
        provider_id: ProviderId,
        #[serde(rename = "modelId", default = "auto_model")]
        #[ts(rename = "modelId")]
        model_id: String,
        instruction: String,
        #[serde(rename = "includePreviousOutput", default = "yes")]
        #[ts(rename = "includePreviousOutput")]
        include_previous_output: bool,
    },
    Decision {
        id: String,
        name: String,
        position: Position,
        #[serde(rename = "routeLabels", default)]
        #[ts(rename = "routeLabels")]
        route_labels: RouteLabels,
    },
    End {
        id: String,
        name: String,
        position: Position,
        #[serde(default = "finished")]
        summary: String,
    },
}

impl WorkflowNode {
    pub fn id(&self) -> &str {
        match self {
            Self::Start { id, .. }
            | Self::Agent { id, .. }
            | Self::Decision { id, .. }
            | Self::End { id, .. } => id,
        }
    }

    pub fn name(&self) -> &str {
        match self {
            Self::Start { name, .. }
            | Self::Agent { name, .. }
            | Self::Decision { name, .. }
            | Self::End { name, .. } => name,
        }
    }

    fn position(&self) -> Position {
        match self {
            Self::Start { position, .. }
            | Self::Agent { position, .. }
            | Self::Decision { position, .. }
            | Self::End { position, .. } => *position,
        }
    }

    fn is_review(&self) -> bool {
        matches!(
            self,
            Self::Agent {
                mode: StepMode::Review,
                ..
            }
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct WorkflowEdge {
    pub id: String,
    pub source: String,
    pub target: String,
    /// Set on the two connections that leave a Decision; `None` elsewhere.
    #[serde(default)]
    pub outcome: Option<Outcome>,
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct Viewport {
    pub x: f64,
    pub y: f64,
    pub zoom: f64,
}

impl Default for Viewport {
    fn default() -> Self {
        Self {
            x: 0.0,
            y: 0.0,
            zoom: 1.0,
        }
    }
}

fn version_one() -> u32 {
    1
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct WorkflowDefinition {
    pub id: String,
    pub name: String,
    #[serde(default = "version_one")]
    pub version: u32,
    pub nodes: Vec<WorkflowNode>,
    pub edges: Vec<WorkflowEdge>,
    #[serde(default)]
    pub viewport: Viewport,
}

fn id_ok(id: &str) -> bool {
    (1..=60).contains(&id.len())
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn length_ok(text: &str, min: usize, max: usize) -> bool {
    let count = text.trim().chars().count();
    count >= min && count <= max
}

struct Graph<'a> {
    nodes: HashMap<&'a str, &'a WorkflowNode>,
    outgoing: HashMap<&'a str, Vec<&'a WorkflowEdge>>,
    incoming: HashMap<&'a str, Vec<&'a WorkflowEdge>>,
}

impl<'a> Graph<'a> {
    fn new(workflow: &'a WorkflowDefinition) -> Self {
        let mut outgoing: HashMap<&str, Vec<&WorkflowEdge>> = HashMap::new();
        let mut incoming: HashMap<&str, Vec<&WorkflowEdge>> = HashMap::new();
        for edge in &workflow.edges {
            outgoing.entry(edge.source.as_str()).or_default().push(edge);
            incoming.entry(edge.target.as_str()).or_default().push(edge);
        }
        Self {
            nodes: workflow
                .nodes
                .iter()
                .map(|node| (node.id(), node))
                .collect(),
            outgoing,
            incoming,
        }
    }

    fn outs(&self, id: &str) -> &[&'a WorkflowEdge] {
        self.outgoing.get(id).map(Vec::as_slice).unwrap_or(&[])
    }

    fn ins(&self, id: &str) -> &[&'a WorkflowEdge] {
        self.incoming.get(id).map(Vec::as_slice).unwrap_or(&[])
    }

    /// `from` and every node reachable from it.
    fn reachable(&self, from: &str) -> HashSet<&'a str> {
        let mut found = HashSet::new();
        let mut queue = VecDeque::from([from]);
        while let Some(id) = queue.pop_front() {
            let Some((&key, _)) = self.nodes.get_key_value(id) else {
                continue;
            };
            if !found.insert(key) {
                continue;
            }
            for edge in self.outs(id) {
                queue.push_back(edge.target.as_str());
            }
        }
        found
    }

    /// Nodes that can reach `to`, `to` included.
    fn reaching(&self, to: &str) -> HashSet<&'a str> {
        let mut found = HashSet::new();
        let mut queue = VecDeque::from([to]);
        while let Some(id) = queue.pop_front() {
            let Some((&key, _)) = self.nodes.get_key_value(id) else {
                continue;
            };
            if !found.insert(key) {
                continue;
            }
            for edge in self.ins(id) {
                queue.push_back(edge.source.as_str());
            }
        }
        found
    }

    fn route(&self, decision: &str, outcome: Outcome) -> Option<&'a WorkflowEdge> {
        self.outs(decision)
            .iter()
            .find(|edge| edge.outcome == Some(outcome))
            .copied()
    }

    /// The nearest Agent steps before `id`, looking through Decisions.
    fn previous_agents(&self, id: &str) -> Vec<String> {
        let mut found = Vec::new();
        let mut seen = HashSet::new();
        let mut queue: VecDeque<&str> = self.ins(id).iter().map(|e| e.source.as_str()).collect();
        while let Some(current) = queue.pop_front() {
            if !seen.insert(current) {
                continue;
            }
            match self.nodes.get(current) {
                Some(WorkflowNode::Agent { id, .. }) => found.push(id.clone()),
                Some(_) => queue.extend(self.ins(current).iter().map(|e| e.source.as_str())),
                None => {}
            }
        }
        found.sort();
        found
    }
}

/// One thing wrong with a workflow. The editor shows it in the user's language; its English words
/// come from `Display`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, thiserror::Error)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub enum WorkflowIssue {
    #[error("The workflow id must be lower-case letters, digits and dashes.")]
    WorkflowId,
    #[error("Give the workflow a name of up to 120 characters.")]
    WorkflowName,
    #[error("A workflow has 1 to 100 steps and at most 200 connections.")]
    Size,
    #[error("Every step needs its own id.")]
    DuplicateStepId,
    #[error("A workflow has exactly one Start.")]
    StartCount,
    #[error("A workflow needs at least one End.")]
    NoEnd,
    #[error("A workflow needs at least one Agent step.")]
    NoAgentStep,
    #[error("'{step}' has an id that is not lower-case letters, digits and dashes.")]
    StepId { step: String },
    #[error("Every step needs a name of up to 120 characters.")]
    StepName,
    #[error("'{step}' has no valid position.")]
    Position { step: String },
    #[error("Nothing can connect into Start.")]
    IntoStart,
    #[error("'{step}' needs a connection coming in.")]
    NoConnectionIn { step: String },
    #[error("End '{step}' cannot connect onward.")]
    EndConnectsOn { step: String },
    #[error("The summary of '{step}' is too long.")]
    SummaryTooLong { step: String },
    #[error("'{step}' needs a connection going out.")]
    NoConnectionOut { step: String },
    #[error("'{step}' needs instructions of up to 20,000 characters.")]
    Instructions { step: String },
    #[error("'{step}' needs a model, or \"auto\".")]
    Model { step: String },
    #[error("Each connection out of Decision '{step}' must be one of its two routes.")]
    UnroutedConnection { step: String },
    #[error("Decision '{step}' needs one '{approved}' route and one '{needs_changes}' route.")]
    RouteCount {
        step: String,
        approved: String,
        #[serde(rename = "needsChanges")]
        #[ts(rename = "needsChanges")]
        needs_changes: String,
    },
    #[error("Decision '{step}' needs two different route names.")]
    RouteNames { step: String },
    #[error("The two routes of Decision '{step}' cannot meet again.")]
    RoutesMeet { step: String },
    #[error("Decision '{step}' must come right after one Review step.")]
    DecisionAfterReview { step: String },
    #[error("Only a Decision has named routes ('{step}').")]
    RouteOutsideDecision { step: String },
    #[error("A connection points to a step that does not exist.")]
    MissingStep,
    #[error("A step cannot connect to itself.")]
    SelfConnection,
    #[error("Two connections join the same steps.")]
    DuplicateConnection,
    #[error("A route name has 1 to 60 characters.")]
    RouteNameLength,
    #[error("The connections go round in a loop. Workflows run forward only.")]
    Loop,
    #[error("'{step}' cannot be reached from Start.")]
    Unreachable { step: String },
    #[error("'{step}' does not lead to an End.")]
    NoWayToEnd { step: String },
}

/// Everything wrong with a workflow, in English. Empty means it can run.
pub fn validate(workflow: &WorkflowDefinition) -> Vec<String> {
    issues(workflow).iter().map(ToString::to_string).collect()
}

/// Everything wrong with a workflow, for the editor. Empty means it can run.
pub fn issues(workflow: &WorkflowDefinition) -> Vec<WorkflowIssue> {
    use WorkflowIssue as I;
    let mut issues: Vec<WorkflowIssue> = Vec::new();
    let mut issue = |found: WorkflowIssue| {
        if !issues.contains(&found) {
            issues.push(found);
        }
    };
    if !id_ok(&workflow.id) {
        issue(I::WorkflowId);
    }
    if !length_ok(&workflow.name, 1, 120) {
        issue(I::WorkflowName);
    }
    if workflow.nodes.is_empty() || workflow.nodes.len() > 100 || workflow.edges.len() > 200 {
        issue(I::Size);
    }
    let graph = Graph::new(workflow);
    if graph.nodes.len() != workflow.nodes.len() {
        issue(I::DuplicateStepId);
    }
    let count = |test: fn(&WorkflowNode) -> bool| workflow.nodes.iter().filter(|n| test(n)).count();
    if count(|n| matches!(n, WorkflowNode::Start { .. })) != 1 {
        issue(I::StartCount);
    }
    if count(|n| matches!(n, WorkflowNode::End { .. })) == 0 {
        issue(I::NoEnd);
    }
    if count(|n| matches!(n, WorkflowNode::Agent { .. })) == 0 {
        issue(I::NoAgentStep);
    }

    for node in &workflow.nodes {
        let name = node.name();
        let step = || name.to_string();
        if !id_ok(node.id()) {
            issue(I::StepId { step: step() });
        }
        if !length_ok(name, 1, 120) {
            issue(I::StepName);
        }
        let position = node.position();
        if !position.x.is_finite() || !position.y.is_finite() {
            issue(I::Position { step: step() });
        }
        let ins = graph.ins(node.id());
        let outs = graph.outs(node.id());
        match node {
            WorkflowNode::Start { .. } => {
                if !ins.is_empty() {
                    issue(I::IntoStart);
                }
            }
            _ if ins.is_empty() => issue(I::NoConnectionIn { step: step() }),
            _ => {}
        }
        match node {
            WorkflowNode::End { summary, .. } => {
                if !outs.is_empty() {
                    issue(I::EndConnectsOn { step: step() });
                }
                if summary.chars().count() > 1_000 {
                    issue(I::SummaryTooLong { step: step() });
                }
            }
            _ if outs.is_empty() => issue(I::NoConnectionOut { step: step() }),
            _ => {}
        }
        if let WorkflowNode::Agent {
            instruction,
            model_id,
            ..
        } = node
        {
            if !length_ok(instruction, 1, 20_000) {
                issue(I::Instructions { step: step() });
            }
            if !length_ok(model_id, 1, 120) {
                issue(I::Model { step: step() });
            }
        }
        if let WorkflowNode::Decision { route_labels, .. } = node {
            let approved: Vec<_> = outs
                .iter()
                .filter(|e| e.outcome == Some(Outcome::Approved))
                .collect();
            let changes: Vec<_> = outs
                .iter()
                .filter(|e| e.outcome == Some(Outcome::NeedsChanges))
                .collect();
            if outs.iter().any(|edge| edge.outcome.is_none()) {
                issue(I::UnroutedConnection { step: step() });
            }
            if approved.len() != 1 || changes.len() != 1 {
                issue(I::RouteCount {
                    step: step(),
                    approved: route_labels.approved.clone(),
                    needs_changes: route_labels.needs_changes.clone(),
                });
            }
            if !length_ok(&route_labels.approved, 1, 60)
                || !length_ok(&route_labels.needs_changes, 1, 60)
                || route_labels.approved == route_labels.needs_changes
            {
                issue(I::RouteNames { step: step() });
            }
            if let (Some(a), Some(c)) = (approved.first(), changes.first()) {
                let left = graph.reachable(&a.target);
                if graph
                    .reachable(&c.target)
                    .iter()
                    .any(|id| left.contains(id))
                {
                    issue(I::RoutesMeet { step: step() });
                }
            }
            let from_review = ins.len() == 1
                && graph
                    .nodes
                    .get(ins[0].source.as_str())
                    .is_some_and(|source| source.is_review());
            if !from_review {
                issue(I::DecisionAfterReview { step: step() });
            }
        } else if outs.iter().any(|edge| edge.outcome.is_some()) {
            issue(I::RouteOutsideDecision { step: step() });
        }
    }

    let mut seen_edges = HashSet::new();
    for edge in &workflow.edges {
        if !graph.nodes.contains_key(edge.source.as_str())
            || !graph.nodes.contains_key(edge.target.as_str())
        {
            issue(I::MissingStep);
        }
        if edge.source == edge.target {
            issue(I::SelfConnection);
        }
        if !seen_edges.insert((edge.source.as_str(), edge.target.as_str(), edge.outcome)) {
            issue(I::DuplicateConnection);
        }
        if edge
            .label
            .as_deref()
            .is_some_and(|label| !length_ok(label, 1, 60))
        {
            issue(I::RouteNameLength);
        }
    }

    // No loops: every step must come out of a topological order.
    let mut indegree: HashMap<&str, usize> = graph
        .nodes
        .keys()
        .map(|id| (*id, graph.ins(id).len()))
        .collect();
    let mut ready: VecDeque<&str> = indegree
        .iter()
        .filter(|(_, degree)| **degree == 0)
        .map(|(id, _)| *id)
        .collect();
    let mut ordered = 0;
    while let Some(id) = ready.pop_front() {
        ordered += 1;
        for edge in graph.outs(id) {
            if let Some(degree) = indegree.get_mut(edge.target.as_str()) {
                *degree -= 1;
                if *degree == 0 {
                    ready.push_back(edge.target.as_str());
                }
            }
        }
    }
    if ordered != graph.nodes.len() {
        issue(I::Loop);
    }

    if let Some(start) = workflow
        .nodes
        .iter()
        .find(|node| matches!(node, WorkflowNode::Start { .. }))
    {
        let from_start = graph.reachable(start.id());
        let mut to_end = HashSet::new();
        for end in workflow
            .nodes
            .iter()
            .filter(|node| matches!(node, WorkflowNode::End { .. }))
        {
            to_end.extend(graph.reaching(end.id()));
        }
        for node in &workflow.nodes {
            if !from_start.contains(node.id()) {
                issue(I::Unreachable {
                    step: node.name().to_string(),
                });
            }
            if !to_end.contains(node.id()) {
                issue(I::NoWayToEnd {
                    step: node.name().to_string(),
                });
            }
        }
    }
    issues
}

/// How the engine runs one Agent step.
#[derive(Debug, Clone, PartialEq)]
pub struct Step {
    pub agent: AgentDefinition,
    pub review: bool,
    pub include_previous_output: bool,
    /// The Agent steps whose output this step reads.
    pub previous: Vec<String>,
}

/// The agent id a workflow step runs as. Steps are not in the agent list.
pub fn step_agent_id(node_id: &str) -> String {
    format!("wf-{node_id}")
}

/// The steps of a valid workflow, by node id.
pub fn steps(workflow: &WorkflowDefinition) -> HashMap<String, Step> {
    let graph = Graph::new(workflow);
    workflow
        .nodes
        .iter()
        .filter_map(|node| {
            let WorkflowNode::Agent {
                id,
                name,
                mode,
                provider_id,
                model_id,
                instruction,
                include_previous_output,
                ..
            } = node
            else {
                return None;
            };
            let review = *mode == StepMode::Review;
            let agent = AgentDefinition {
                id: step_agent_id(id),
                name: name.chars().take(80).collect(),
                group: AgentGroup::Medium,
                specialty: "workflow".into(),
                description: instruction.chars().take(500).collect(),
                goal: String::new(),
                // The step's instructions are the user's own words, not data from the project.
                system_prompt: instruction.clone(),
                icon: String::new(),
                follow_orchestrator: false,
                provider_id: *provider_id,
                model_id: model_id.clone(),
                effort: None,
                tools: if review {
                    vec!["read".into()]
                } else {
                    vec!["read".into(), "edit".into()]
                },
                path_permissions: vec!["**".into()],
                use_project_memory: true,
                output_kind: if review {
                    OutputKind::Review
                } else {
                    OutputKind::Edit
                },
                timeout_ms: 2 * 60 * 60_000,
                max_attempts: 2,
                enabled: true,
                built_in: false,
            };
            Some((
                id.clone(),
                Step {
                    agent,
                    review,
                    include_previous_output: *include_previous_output,
                    previous: graph.previous_agents(id),
                },
            ))
        })
        .collect()
}

/// The run plan of a valid workflow: one task per Agent step, waiting for the steps before it.
pub fn plan(workflow: &WorkflowDefinition, requirement: &str) -> Result<PlanResult, String> {
    let issues = validate(workflow);
    if !issues.is_empty() {
        return Err(issues.join(" "));
    }
    let graph = Graph::new(workflow);
    let tasks = workflow
        .nodes
        .iter()
        .filter_map(|node| match node {
            WorkflowNode::Agent {
                id,
                name,
                mode,
                instruction,
                ..
            } => Some(PlannedTask {
                id: id.clone(),
                title: name.clone(),
                description: instruction.clone(),
                specialty: "workflow".into(),
                complexity: AgentGroup::Medium,
                team: None,
                needs_commands: false,
                priority: Priority::Normal,
                dependencies: graph.previous_agents(id),
                allowed_paths: vec!["**".into()],
                acceptance_criteria: vec![match mode {
                    StepMode::Implement => "The step's instructions are done.".into(),
                    StepMode::Review => "The work so far is checked and given a verdict.".into(),
                }],
                verification: Vec::new(),
            }),
            _ => None,
        })
        .collect();
    let plan = PlanResult {
        notes: Vec::new(),
        goal: requirement.trim().chars().take(4_000).collect(),
        tasks,
    };
    validate_plan(&plan).map_err(|error| error.to_string())?;
    Ok(plan)
}

/// After a Review step decides: the Agent steps that only the route not taken leads to. Their
/// tasks are skipped.
pub fn skipped_by(
    workflow: &WorkflowDefinition,
    review_step: &str,
    outcome: Outcome,
) -> Vec<String> {
    let graph = Graph::new(workflow);
    let other = match outcome {
        Outcome::Approved => Outcome::NeedsChanges,
        Outcome::NeedsChanges => Outcome::Approved,
    };
    let mut skipped: Vec<String> = Vec::new();
    for edge in graph.outs(review_step) {
        if !matches!(
            graph.nodes.get(edge.target.as_str()),
            Some(WorkflowNode::Decision { .. })
        ) {
            continue;
        }
        let (Some(taken), Some(not_taken)) = (
            graph.route(&edge.target, outcome),
            graph.route(&edge.target, other),
        ) else {
            continue;
        };
        let keep = graph.reachable(&taken.target);
        for id in graph.reachable(&not_taken.target) {
            if !keep.contains(id) && matches!(graph.nodes.get(id), Some(WorkflowNode::Agent { .. }))
            {
                skipped.push(id.to_string());
            }
        }
    }
    skipped.sort();
    skipped.dedup();
    skipped
}

/// Whether a Review step's verdict picks a route (it is followed by a Decision). A Review step
/// without one fails its task when the verdict is FAIL.
pub fn decides(workflow: &WorkflowDefinition, review_step: &str) -> bool {
    let graph = Graph::new(workflow);
    graph.outs(review_step).iter().any(|edge| {
        matches!(
            graph.nodes.get(edge.target.as_str()),
            Some(WorkflowNode::Decision { .. })
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at() -> Position {
        Position { x: 0.0, y: 0.0 }
    }

    fn agent(id: &str, mode: StepMode) -> WorkflowNode {
        WorkflowNode::Agent {
            id: id.into(),
            name: id.into(),
            position: at(),
            mode,
            provider_id: ProviderId::ClaudeCode,
            model_id: "auto".into(),
            instruction: format!("do {id}"),
            include_previous_output: true,
        }
    }

    fn edge(source: &str, target: &str, outcome: Option<Outcome>) -> WorkflowEdge {
        WorkflowEdge {
            id: format!("{source}-{target}"),
            source: source.into(),
            target: target.into(),
            outcome,
            label: outcome.map(|outcome| match outcome {
                Outcome::Approved => "approved".into(),
                Outcome::NeedsChanges => "needs changes".into(),
            }),
        }
    }

    /// start → build → check → decide → (approved) done / (needs changes) fix → fixed
    fn review_loop() -> WorkflowDefinition {
        WorkflowDefinition {
            id: "wf-1".into(),
            name: "Build and check".into(),
            version: 1,
            nodes: vec![
                WorkflowNode::Start {
                    id: "start".into(),
                    name: "Start".into(),
                    position: at(),
                },
                agent("build", StepMode::Implement),
                agent("check", StepMode::Review),
                WorkflowNode::Decision {
                    id: "decide".into(),
                    name: "Decide".into(),
                    position: at(),
                    route_labels: RouteLabels::default(),
                },
                WorkflowNode::End {
                    id: "done".into(),
                    name: "Done".into(),
                    position: at(),
                    summary: finished(),
                },
                agent("fix", StepMode::Implement),
                WorkflowNode::End {
                    id: "fixed".into(),
                    name: "Fixed".into(),
                    position: at(),
                    summary: finished(),
                },
            ],
            edges: vec![
                edge("start", "build", None),
                edge("build", "check", None),
                edge("check", "decide", None),
                edge("decide", "done", Some(Outcome::Approved)),
                edge("decide", "fix", Some(Outcome::NeedsChanges)),
                edge("fix", "fixed", None),
            ],
            viewport: Viewport::default(),
        }
    }

    #[test]
    fn a_review_loop_is_valid_and_becomes_a_plan() {
        let workflow = review_loop();
        assert_eq!(validate(&workflow), Vec::<String>::new());
        let plan = plan(&workflow, "Add a page").unwrap();
        let ids: Vec<&str> = plan.tasks.iter().map(|task| task.id.as_str()).collect();
        assert_eq!(ids, vec!["build", "check", "fix"]);
        // "fix" comes after the review, looking through the Decision.
        assert_eq!(plan.tasks[2].dependencies, vec!["check".to_string()]);
        let steps = steps(&workflow);
        assert!(steps["check"].review);
        assert_eq!(steps["check"].agent.output_kind, OutputKind::Review);
        assert_eq!(steps["fix"].previous, vec!["check".to_string()]);
        steps["build"].agent.validate().unwrap();
    }

    #[test]
    fn the_verdict_skips_the_route_not_taken() {
        let workflow = review_loop();
        assert!(decides(&workflow, "check"));
        assert!(!decides(&workflow, "build"));
        assert_eq!(
            skipped_by(&workflow, "check", Outcome::Approved),
            vec!["fix".to_string()]
        );
        assert!(skipped_by(&workflow, "check", Outcome::NeedsChanges).is_empty());
    }

    #[test]
    fn broken_graphs_are_explained() {
        let mut workflow = review_loop();
        workflow.edges.retain(|edge| edge.target != "fix");
        let issues = validate(&workflow).join(" | ");
        assert!(
            issues.contains("needs one 'approved' route and one 'needs changes' route"),
            "{issues}"
        );
        assert!(
            issues.contains("'fix' needs a connection coming in"),
            "{issues}"
        );

        let mut looped = review_loop();
        looped.edges.push(edge("fix", "build", None));
        assert!(validate(&looped).iter().any(|issue| issue.contains("loop")));

        let mut no_review = review_loop();
        no_review.edges.retain(|edge| edge.source != "check");
        no_review.edges.push(edge("build", "decide", None));
        assert!(
            validate(&no_review)
                .iter()
                .any(|issue| issue.contains("must come right after one Review step"))
        );
    }

    #[test]
    fn noah_1_workflows_load_unchanged() {
        let json = r#"{"id":"2e6b2dca-1048-40d1-a604-b7b495930cf8","name":"Codex + Claude review","version":1,
          "nodes":[{"id":"aaaaaaaa-0000-4000-8000-000000000001","type":"start","name":"Start","position":{"x":0,"y":0}},
                   {"id":"aaaaaaaa-0000-4000-8000-000000000002","type":"agent","name":"Codex","position":{"x":1,"y":0},"mode":"implement","providerId":"codex_cli","modelId":"auto","instruction":"Build it","includePreviousOutput":true},
                   {"id":"aaaaaaaa-0000-4000-8000-000000000003","type":"agent","name":"Claude","position":{"x":2,"y":0},"mode":"review","providerId":"claude_code","modelId":"auto","instruction":"Review it","includePreviousOutput":true},
                   {"id":"aaaaaaaa-0000-4000-8000-000000000004","type":"decision","name":"Decide","position":{"x":3,"y":0},"routeLabels":{"approved":"approved","needs_changes":"needs changes"}},
                   {"id":"aaaaaaaa-0000-4000-8000-000000000005","type":"end","name":"Done","position":{"x":4,"y":0},"summary":"ok"},
                   {"id":"aaaaaaaa-0000-4000-8000-000000000006","type":"end","name":"Stop","position":{"x":4,"y":1},"summary":"no"}],
          "edges":[{"id":"e1","source":"aaaaaaaa-0000-4000-8000-000000000001","target":"aaaaaaaa-0000-4000-8000-000000000002","outcome":null,"label":null},
                   {"id":"e2","source":"aaaaaaaa-0000-4000-8000-000000000002","target":"aaaaaaaa-0000-4000-8000-000000000003","outcome":null,"label":null},
                   {"id":"e3","source":"aaaaaaaa-0000-4000-8000-000000000003","target":"aaaaaaaa-0000-4000-8000-000000000004","outcome":null,"label":null},
                   {"id":"e4","source":"aaaaaaaa-0000-4000-8000-000000000004","target":"aaaaaaaa-0000-4000-8000-000000000005","outcome":"approved","label":"approved"},
                   {"id":"e5","source":"aaaaaaaa-0000-4000-8000-000000000004","target":"aaaaaaaa-0000-4000-8000-000000000006","outcome":"needs_changes","label":"needs changes"}],
          "viewport":{"x":0,"y":0,"zoom":1}}"#;
        let workflow: WorkflowDefinition = serde_json::from_str(json).unwrap();
        assert_eq!(validate(&workflow), Vec::<String>::new());
        assert_eq!(plan(&workflow, "x").unwrap().tasks.len(), 2);
        // Saved back, it reads the same.
        let again: WorkflowDefinition =
            serde_json::from_str(&serde_json::to_string(&workflow).unwrap()).unwrap();
        assert_eq!(again, workflow);
    }

    fn end(id: &str) -> WorkflowNode {
        WorkflowNode::End {
            id: id.into(),
            name: id.into(),
            position: at(),
            summary: finished(),
        }
    }

    fn decision(id: &str) -> WorkflowNode {
        WorkflowNode::Decision {
            id: id.into(),
            name: id.into(),
            position: at(),
            route_labels: RouteLabels::default(),
        }
    }

    /// The review loop with a second review on its approved route:
    /// check → decide → (approved) polish → recheck → decide-2 → done / redo → redone.
    fn two_reviews() -> WorkflowDefinition {
        let mut workflow = review_loop();
        workflow.edges.retain(|edge| edge.target != "done");
        workflow.nodes.retain(|node| node.id() != "done");
        workflow.nodes.extend([
            agent("polish", StepMode::Implement),
            agent("recheck", StepMode::Review),
            decision("decide-2"),
            end("done"),
            agent("redo", StepMode::Implement),
            end("redone"),
        ]);
        workflow.edges.extend([
            edge("decide", "polish", Some(Outcome::Approved)),
            edge("polish", "recheck", None),
            edge("recheck", "decide-2", None),
            edge("decide-2", "done", Some(Outcome::Approved)),
            edge("decide-2", "redo", Some(Outcome::NeedsChanges)),
            edge("redo", "redone", None),
        ]);
        workflow
    }

    #[test]
    fn a_second_review_on_a_route_is_planned_and_skipped_as_a_whole() {
        let workflow = two_reviews();
        assert_eq!(validate(&workflow), Vec::<String>::new());
        let plan = plan(&workflow, "x").unwrap();
        let after = |id: &str| {
            plan.tasks
                .iter()
                .find(|task| task.id == id)
                .unwrap()
                .dependencies
                .clone()
        };
        assert_eq!(after("polish"), vec!["check".to_string()]);
        assert_eq!(after("recheck"), vec!["polish".to_string()]);
        assert_eq!(after("redo"), vec!["recheck".to_string()]);
        // FAIL at the first review drops the whole approved route, second review included.
        assert_eq!(
            skipped_by(&workflow, "check", Outcome::NeedsChanges),
            vec!["polish", "recheck", "redo"]
        );
        assert_eq!(
            skipped_by(&workflow, "check", Outcome::Approved),
            vec!["fix"]
        );
        assert_eq!(
            skipped_by(&workflow, "recheck", Outcome::Approved),
            vec!["redo"]
        );
        assert!(decides(&workflow, "recheck"));
    }

    #[test]
    fn routes_that_meet_again_are_refused() {
        let mut workflow = review_loop();
        // The fix route ends at the approved route's End.
        workflow.edges.retain(|edge| edge.source != "fix");
        workflow.edges.push(edge("fix", "done", None));
        assert!(
            validate(&workflow)
                .iter()
                .any(|issue| issue.contains("cannot meet again")),
            "{:?}",
            validate(&workflow)
        );
    }

    #[test]
    fn steps_side_by_side_both_come_before_the_step_that_joins_them() {
        let workflow = WorkflowDefinition {
            id: "wf-2".into(),
            name: "Side by side".into(),
            version: 1,
            nodes: vec![
                WorkflowNode::Start {
                    id: "start".into(),
                    name: "Start".into(),
                    position: at(),
                },
                agent("left", StepMode::Implement),
                agent("right", StepMode::Implement),
                agent("join", StepMode::Review),
                end("done"),
            ],
            edges: vec![
                edge("start", "left", None),
                edge("start", "right", None),
                edge("left", "join", None),
                edge("right", "join", None),
                edge("join", "done", None),
            ],
            viewport: Viewport::default(),
        };
        assert_eq!(validate(&workflow), Vec::<String>::new());
        let plan = plan(&workflow, "x").unwrap();
        let join = plan.tasks.iter().find(|task| task.id == "join").unwrap();
        let mut dependencies = join.dependencies.clone();
        dependencies.sort();
        assert_eq!(dependencies, vec!["left", "right"]);
        // A review with no Decision after it does not pick a route; a FAIL fails its task.
        assert!(!decides(&workflow, "join"));
        assert!(skipped_by(&workflow, "join", Outcome::NeedsChanges).is_empty());
    }

    #[test]
    fn a_step_can_leave_out_what_came_before() {
        let mut workflow = review_loop();
        for node in &mut workflow.nodes {
            if let WorkflowNode::Agent {
                id,
                include_previous_output,
                ..
            } = node
                && id == "fix"
            {
                *include_previous_output = false;
            }
        }
        let steps = steps(&workflow);
        assert!(!steps["fix"].include_previous_output);
        assert!(steps["check"].include_previous_output);
        assert_eq!(steps["fix"].agent.id, step_agent_id("fix"));
        // The step's instruction is what its agent is told to do.
        assert!(steps["fix"].agent.system_prompt.contains("do fix"));
    }

    #[test]
    fn more_broken_workflows_are_explained() {
        let issues = |workflow: &WorkflowDefinition| validate(workflow).join(" | ");

        let mut no_end = review_loop();
        no_end
            .nodes
            .retain(|node| !matches!(node, WorkflowNode::End { .. }));
        no_end
            .edges
            .retain(|edge| edge.target != "done" && edge.target != "fixed");
        assert!(
            issues(&no_end).contains("at least one End"),
            "{}",
            issues(&no_end)
        );

        let mut two_starts = review_loop();
        two_starts.nodes.push(WorkflowNode::Start {
            id: "start-2".into(),
            name: "Start 2".into(),
            position: at(),
        });
        assert!(issues(&two_starts).contains("exactly one Start"));

        let mut bad_id = review_loop();
        bad_id.id = "Has Spaces".into();
        assert!(issues(&bad_id).contains("workflow id must be lower-case"));

        let mut dangling = review_loop();
        dangling.edges.push(edge("fix", "missing", None));
        assert!(issues(&dangling).contains("does not exist"));

        let mut to_itself = review_loop();
        to_itself.edges.push(edge("build", "build", None));
        assert!(issues(&to_itself).contains("cannot connect to itself"));

        let mut twice = review_loop();
        twice.edges.push(edge("build", "check", None));
        assert!(issues(&twice).contains("Two connections join the same steps"));

        let mut named = review_loop();
        named.edges[1].outcome = Some(Outcome::Approved);
        assert!(issues(&named).contains("Only a Decision has named routes"));

        let mut same_names = review_loop();
        for node in &mut same_names.nodes {
            if let WorkflowNode::Decision { route_labels, .. } = node {
                route_labels.needs_changes = route_labels.approved.clone();
            }
        }
        assert!(issues(&same_names).contains("two different route names"));

        let mut unreachable = review_loop();
        unreachable.nodes.push(agent("lost", StepMode::Implement));
        unreachable.edges.push(edge("lost", "fixed", None));
        assert!(issues(&unreachable).contains("needs a connection coming in"));

        // A broken workflow never becomes a plan.
        assert!(plan(&dangling, "x").is_err());
    }
}
