//! The Group Managers: plain rules that pick an agent for each task, with no model call.

use crate::agents::{AgentDefinition, AgentGroup, OutputKind};
use crate::results::{InvocationKind, PlannedTask};
use crate::teams::{DEFAULT_TEAM_ID, Team};

fn group_order(group: AgentGroup) -> [AgentGroup; 3] {
    // Same group first, then the next harder one, then the rest.
    match group {
        AgentGroup::Easy => [AgentGroup::Easy, AgentGroup::Medium, AgentGroup::Hard],
        AgentGroup::Medium => [AgentGroup::Medium, AgentGroup::Hard, AgentGroup::Easy],
        AgentGroup::Hard => [AgentGroup::Hard, AgentGroup::Medium, AgentGroup::Easy],
    }
}

fn named_team<'a>(teams: &'a [Team], id: Option<&str>) -> Option<&'a Team> {
    let id = id?;
    teams.iter().find(|team| team.enabled && team.id == id)
}

fn members<'a>(agents: &'a [AgentDefinition], team: &Team) -> Vec<&'a AgentDefinition> {
    agents
        .iter()
        .filter(|agent| team.holds(&agent.id))
        .collect()
}

/// The worker among `agents`: an enabled agent with the task's specialty in its group; otherwise an
/// enabled agent of the same output kind in the same group; otherwise the same search in the other
/// groups, harder first. Reviewers are never picked for work.
fn pick_among<'a>(
    agents: &[&'a AgentDefinition],
    task: &PlannedTask,
) -> Option<&'a AgentDefinition> {
    let workers = || {
        agents
            .iter()
            .copied()
            .filter(|agent| agent.enabled && agent.output_kind != OutputKind::Review)
    };
    let same_specialty =
        |agent: &&AgentDefinition| agent.specialty.eq_ignore_ascii_case(task.specialty.trim());
    if let Some(agent) = workers()
        .filter(|agent| agent.group == task.complexity)
        .find(same_specialty)
    {
        return Some(agent);
    }
    let wanted_kind = workers()
        .find(same_specialty)
        .map(|agent| agent.output_kind)
        .unwrap_or(OutputKind::Edit);
    for group in group_order(task.complexity) {
        if let Some(agent) =
            workers().find(|agent| agent.group == group && agent.output_kind == wanted_kind)
        {
            return Some(agent);
        }
    }
    None
}

/// Whether an agent may be given commands at all: only one that edits files and has the `shell`
/// tool. The run must also let agents run commands.
pub fn can_run_commands(agent: &AgentDefinition) -> bool {
    agent.output_kind == OutputKind::Edit && agent.tools.iter().any(|tool| tool == "shell")
}

/// The agent for a task. The task's team picks first, among its own agents; when it has none to
/// offer, or the task names no team, any enabled agent can take the task. A task that needs
/// commands goes to an agent that can run them, wherever there is one. `None` when nobody is
/// enabled.
pub fn pick_worker<'a>(
    agents: &'a [AgentDefinition],
    teams: &[Team],
    task: &PlannedTask,
) -> Option<&'a AgentDefinition> {
    let everyone: Vec<&AgentDefinition> = agents.iter().collect();
    let team =
        named_team(teams, task.team.as_deref()).map_or_else(Vec::new, |team| members(agents, team));
    if task.needs_commands {
        let able = |list: &[&'a AgentDefinition]| -> Vec<&'a AgentDefinition> {
            list.iter()
                .copied()
                .filter(|agent| can_run_commands(agent))
                .collect()
        };
        if let Some(agent) =
            pick_among(&able(&team), task).or_else(|| pick_among(&able(&everyone), task))
        {
            return Some(agent);
        }
    }
    pick_among(&team, task).or_else(|| pick_among(&everyone, task))
}

/// The team to show for a task: the one the Orchestrator named when it holds the agent, else the
/// first enabled team that holds the agent, one the user made before the built-in one. `None` when
/// no team holds the agent.
pub fn team_for(teams: &[Team], named: Option<&str>, agent_id: &str) -> Option<String> {
    let holds = |team: &&Team| team.enabled && team.holds(agent_id);
    if let Some(team) = named_team(teams, named).filter(|team| holds(team)) {
        return Some(team.id.clone());
    }
    teams
        .iter()
        .filter(|team| team.id != DEFAULT_TEAM_ID)
        .find(holds)
        .or_else(|| teams.iter().find(holds))
        .map(|team| team.id.clone())
}

/// The reviewer for a task: an enabled review agent of its team, in its group, else in the other
/// groups, harder first; when the team has none, the same search over all agents.
pub fn pick_reviewer<'a>(
    agents: &'a [AgentDefinition],
    teams: &[Team],
    team: Option<&str>,
    group: AgentGroup,
) -> Option<&'a AgentDefinition> {
    let among = |list: &[&'a AgentDefinition]| {
        group_order(group).into_iter().find_map(|group| {
            list.iter().copied().find(|agent| {
                agent.enabled && agent.output_kind == OutputKind::Review && agent.group == group
            })
        })
    };
    if let Some(team) = named_team(teams, team)
        && let Some(agent) = among(&members(agents, team))
    {
        return Some(agent);
    }
    among(&agents.iter().collect::<Vec<_>>())
}

/// How an agent is called for a task: editors edit, everyone else answers in writing.
pub fn call_kind(agent: &AgentDefinition) -> InvocationKind {
    match agent.output_kind {
        OutputKind::Edit => InvocationKind::Execute,
        OutputKind::Review | OutputKind::Report => InvocationKind::Report,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::default_agents;
    use crate::results::{Priority, Verification};

    fn task(specialty: &str, complexity: AgentGroup) -> PlannedTask {
        PlannedTask {
            id: "t".into(),
            title: "t".into(),
            description: "d".into(),
            specialty: specialty.into(),
            complexity,
            team: None,
            needs_commands: false,
            priority: Priority::Normal,
            dependencies: vec![],
            allowed_paths: vec!["**".into()],
            acceptance_criteria: vec!["a".into()],
            verification: vec![Verification::GitDiffNonempty],
        }
    }

    #[test]
    fn routes_by_group_and_specialty() {
        let agents = default_agents();
        assert_eq!(
            pick_worker(&agents, &[], &task("development", AgentGroup::Medium))
                .unwrap()
                .id,
            "development"
        );
        assert_eq!(
            pick_worker(&agents, &[], &task("Text-Processing", AgentGroup::Easy))
                .unwrap()
                .id,
            "text-processing"
        );
        // Unknown specialty: the first editor of the group.
        assert_eq!(
            pick_worker(&agents, &[], &task("cooking", AgentGroup::Hard))
                .unwrap()
                .id,
            "system-architecture"
        );
        // A research task keeps a writer that does not edit files.
        assert_eq!(
            pick_worker(&agents, &[], &task("research-analysis", AgentGroup::Medium))
                .unwrap()
                .output_kind,
            OutputKind::Report
        );
    }

    #[test]
    fn skips_disabled_agents_and_never_picks_reviewers_for_work() {
        let mut agents = default_agents();
        for agent in agents
            .iter_mut()
            .filter(|agent| agent.group == AgentGroup::Easy)
        {
            agent.enabled = false;
        }
        let picked = pick_worker(&agents, &[], &task("text-processing", AgentGroup::Easy)).unwrap();
        assert_eq!(picked.group, AgentGroup::Medium);
        assert!(picked.enabled && picked.output_kind == OutputKind::Edit);
        assert_ne!(
            pick_worker(&agents, &[], &task("quality-control", AgentGroup::Medium))
                .unwrap()
                .output_kind,
            OutputKind::Review
        );
        for agent in &mut agents {
            agent.enabled = false;
        }
        assert!(pick_worker(&agents, &[], &task("development", AgentGroup::Medium)).is_none());
    }

    #[test]
    fn reviewers() {
        let mut agents = default_agents();
        assert_eq!(
            pick_reviewer(&agents, &[], None, AgentGroup::Medium)
                .unwrap()
                .id,
            "quality-control"
        );
        assert_eq!(
            pick_reviewer(&agents, &[], None, AgentGroup::Hard)
                .unwrap()
                .id,
            "security-risk"
        );
        assert_eq!(
            pick_reviewer(&agents, &[], None, AgentGroup::Easy)
                .unwrap()
                .id,
            "quality-control"
        );
        agents
            .iter_mut()
            .find(|agent| agent.id == "quality-control")
            .unwrap()
            .enabled = false;
        assert_eq!(
            pick_reviewer(&agents, &[], None, AgentGroup::Medium)
                .unwrap()
                .id,
            "security-risk"
        );
    }

    fn team(id: &str, agents: &[&str]) -> Team {
        Team {
            id: id.into(),
            name: id.into(),
            description: String::new(),
            icon: "users".into(),
            enabled: true,
            levels: vec![],
            built_in: false,
        }
        .single_level(agents.iter().map(|agent| agent.to_string()).collect())
    }

    #[test]
    fn a_named_team_picks_among_its_own_agents_first() {
        let agents = default_agents();
        let teams = [team("docs", &["text-processing", "quality-control"])];
        let mut named = task("development", AgentGroup::Medium);
        named.team = Some("docs".into());
        // `development` is not in the team, so the team offers its closest editor instead.
        assert_eq!(
            pick_worker(&agents, &teams, &named).unwrap().id,
            "text-processing"
        );
        // Without a team the specialty wins as before.
        assert_eq!(
            pick_worker(&agents, &teams, &task("development", AgentGroup::Medium))
                .unwrap()
                .id,
            "development"
        );
        // A team that is off, or unknown, is ignored.
        let mut off = teams.clone();
        off[0].enabled = false;
        assert_eq!(
            pick_worker(&agents, &off, &named).unwrap().id,
            "development"
        );
        named.team = Some("nope".into());
        assert_eq!(
            pick_worker(&agents, &teams, &named).unwrap().id,
            "development"
        );
    }

    #[test]
    fn a_task_that_needs_commands_goes_to_an_agent_that_can_run_them() {
        let mut agents = default_agents();
        let teams = [team("docs", &["text-processing", "development"])];
        let mut named = task("text-processing", AgentGroup::Easy);
        named.team = Some("docs".into());
        named.needs_commands = true;
        let mut allow = |id: &str| {
            let agent = agents.iter_mut().find(|agent| agent.id == id).unwrap();
            agent.tools.push("shell".into());
            agents.clone()
        };
        // An agent outside the team, when the team has none.
        let agents = allow("advanced-development");
        assert_eq!(
            pick_worker(&agents, &teams, &named).unwrap().id,
            "advanced-development"
        );
        // The team's own comes first, even with another specialty.
        let agents = allow("development");
        assert_eq!(
            pick_worker(&agents, &teams, &named).unwrap().id,
            "development"
        );
        // Other tasks are picked as before.
        named.needs_commands = false;
        assert_eq!(
            pick_worker(&agents, &teams, &named).unwrap().id,
            "text-processing"
        );
    }

    #[test]
    fn only_an_agent_that_edits_and_has_the_tool_can_run_commands() {
        let mut agent = default_agents()
            .into_iter()
            .find(|agent| agent.id == "development")
            .unwrap();
        assert!(!can_run_commands(&agent));
        agent.tools.push("shell".into());
        assert!(can_run_commands(&agent));
        agent.output_kind = OutputKind::Report;
        assert!(!can_run_commands(&agent));
    }

    #[test]
    fn a_team_with_no_enabled_worker_falls_back_to_everyone() {
        let mut agents = default_agents();
        let teams = [team("docs", &["text-processing"])];
        agents
            .iter_mut()
            .find(|agent| agent.id == "text-processing")
            .unwrap()
            .enabled = false;
        let mut named = task("text-processing", AgentGroup::Easy);
        named.team = Some("docs".into());
        assert!(pick_worker(&agents, &teams, &named).is_some());
    }

    #[test]
    fn the_team_shown_for_a_task_holds_the_agent() {
        let teams = [
            team(DEFAULT_TEAM_ID, &["development", "planning"]),
            team("web", &["development"]),
        ];
        assert_eq!(
            team_for(&teams, Some("web"), "development").as_deref(),
            Some("web")
        );
        // A team the agent is not in is not used; a user team comes before the built-in one.
        assert_eq!(
            team_for(&teams, Some("web"), "planning").as_deref(),
            Some(DEFAULT_TEAM_ID)
        );
        assert_eq!(
            team_for(&teams, None, "development").as_deref(),
            Some("web")
        );
        assert_eq!(team_for(&teams, None, "stranger"), None);
    }

    #[test]
    fn a_team_picks_its_own_reviewer() {
        let agents = default_agents();
        let teams = [team("sec", &["security-risk", "development"])];
        assert_eq!(
            pick_reviewer(&agents, &teams, Some("sec"), AgentGroup::Medium)
                .unwrap()
                .id,
            "security-risk"
        );
        assert_eq!(
            pick_reviewer(&agents, &teams, None, AgentGroup::Medium)
                .unwrap()
                .id,
            "quality-control"
        );
    }
}
