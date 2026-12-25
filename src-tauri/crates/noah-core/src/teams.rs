//! Teams: agents grouped by the user. The Orchestrator names a team for each task, and the team's
//! rules pick the agent (see `routing`). A team has a name, an icon and a list of agents.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::agents::AgentGroup;

pub const MAX_MEMBERS: usize = 100;
pub const MAX_LEVELS: usize = 20;
/// The team every NOAH has. It cannot be deleted or renamed, and work no team claims falls back to
/// all enabled agents.
pub const DEFAULT_TEAM_ID: &str = "noah-team";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct Team {
    pub id: String,
    pub name: String,
    /// What the team is for. The Orchestrator reads it when it picks a team for a task.
    pub description: String,
    /// A key of the icon set in the window, such as `users`.
    pub icon: String,
    pub enabled: bool,
    /// The team's own levels, in order, each with the agents on it. An agent is on one level.
    pub levels: Vec<TeamLevel>,
    /// Shipped with NOAH: it cannot be deleted or renamed.
    #[serde(default)]
    pub built_in: bool,
}

/// A level the user names inside a team, such as "Drafting" or "Review".
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct TeamLevel {
    pub name: String,
    pub agent_ids: Vec<String>,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum TeamError {
    #[error("{0} must be 1-64 characters of a-z, 0-9 and '-'")]
    BadId(&'static str),
    #[error("{0} must not be empty")]
    Empty(&'static str),
    #[error("{0} is too long")]
    TooLong(&'static str),
    #[error("a team has at most {MAX_MEMBERS} agents")]
    TooMany,
    #[error("a team has at most {MAX_LEVELS} levels")]
    TooManyLevels,
    #[error("an agent is listed twice: {0}")]
    Duplicate(String),
}

fn ok_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

impl Team {
    pub fn validate(&self) -> Result<(), TeamError> {
        if !ok_id(&self.id) {
            return Err(TeamError::BadId("team id"));
        }
        if self.name.trim().is_empty() {
            return Err(TeamError::Empty("team name"));
        }
        if self.name.chars().count() > 80 {
            return Err(TeamError::TooLong("team name"));
        }
        if self.description.chars().count() > 500 {
            return Err(TeamError::TooLong("team description"));
        }
        if !ok_id(&self.icon) {
            return Err(TeamError::BadId("icon"));
        }
        if self.levels.len() > MAX_LEVELS {
            return Err(TeamError::TooManyLevels);
        }
        if self.agent_ids().count() > MAX_MEMBERS {
            return Err(TeamError::TooMany);
        }
        let mut seen: Vec<&str> = Vec::new();
        for level in &self.levels {
            if level.name.trim().is_empty() {
                return Err(TeamError::Empty("level name"));
            }
            if level.name.chars().count() > 60 {
                return Err(TeamError::TooLong("level name"));
            }
            for id in &level.agent_ids {
                if !ok_id(id) {
                    return Err(TeamError::BadId("agent id"));
                }
                if seen.contains(&id.as_str()) {
                    return Err(TeamError::Duplicate(id.clone()));
                }
                seen.push(id);
            }
        }
        Ok(())
    }

    /// Every agent on the team, level by level.
    pub fn agent_ids(&self) -> impl Iterator<Item = &String> {
        self.levels.iter().flat_map(|level| level.agent_ids.iter())
    }

    pub fn holds(&self, agent_id: &str) -> bool {
        self.agent_ids().any(|id| id == agent_id)
    }

    /// A team with one level holding `ids`.
    pub fn single_level(mut self, ids: Vec<String>) -> Self {
        self.levels = vec![TeamLevel {
            name: "Level 1".into(),
            agent_ids: ids,
        }];
        self
    }

    /// A save of the built-in team may change its description, icon and agents; the id, the name
    /// and the switch stay as shipped.
    pub fn keep_built_in(&mut self) {
        self.id = DEFAULT_TEAM_ID.into();
        self.name = "Noah Team".into();
        self.enabled = true;
        self.built_in = true;
    }
}

/// The level of work each agent does, taken from where it sits in its teams. A team with two or
/// more levels puts its first levels at easy and its last at hard; a team with one level says
/// nothing. The teams the user made come before the built-in one, and the first to name an agent
/// wins.
pub fn derived_groups(teams: &[Team]) -> HashMap<String, AgentGroup> {
    use AgentGroup::*;
    let mut found = HashMap::new();
    let ordered = teams
        .iter()
        .filter(|team| !team.built_in)
        .chain(teams.iter().filter(|team| team.built_in));
    for team in ordered {
        let count = team.levels.len();
        if count < 2 {
            continue;
        }
        for (index, level) in team.levels.iter().enumerate() {
            let place = index as f32 / (count - 1) as f32;
            let group = if place < 0.34 {
                Easy
            } else if place > 0.66 {
                Hard
            } else {
                Medium
            };
            for id in level.agent_ids.iter() {
                found.entry(id.clone()).or_insert(group);
            }
        }
    }
    found
}

/// The built-in team, holding the agents that ship with NOAH.
pub fn default_team() -> Team {
    Team {
        id: DEFAULT_TEAM_ID.into(),
        name: "Noah Team".into(),
        description: "Every agent that comes with AI Workspace. Work no other team fits goes here."
            .into(),
        icon: "users".into(),
        enabled: true,
        levels: [
            (crate::agents::AgentGroup::Easy, "Easy"),
            (crate::agents::AgentGroup::Medium, "Medium"),
            (crate::agents::AgentGroup::Hard, "Hard"),
        ]
        .into_iter()
        .map(|(group, name)| TeamLevel {
            name: name.into(),
            agent_ids: crate::agents::default_agents()
                .into_iter()
                .filter(|agent| agent.group == group)
                .map(|agent| agent.id)
                .collect(),
        })
        .collect(),
        built_in: true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn team() -> Team {
        Team {
            id: "web".into(),
            name: "Web".into(),
            description: "Pages and styles.".into(),
            icon: "globe".into(),
            enabled: true,
            levels: vec![],
            built_in: false,
        }
        .single_level(vec!["development".into(), "content-design".into()])
    }

    #[test]
    fn a_good_team_is_valid_and_the_default_team_holds_every_shipped_agent() {
        team().validate().unwrap();
        let shipped = default_team();
        shipped.validate().unwrap();
        assert_eq!(shipped.agent_ids().count(), 15);
    }

    #[test]
    fn bad_teams_are_refused() {
        let mut bad = team();
        bad.id = "Bad Id".into();
        assert_eq!(bad.validate(), Err(TeamError::BadId("team id")));
        let mut bad = team();
        bad.name = " ".into();
        assert_eq!(bad.validate(), Err(TeamError::Empty("team name")));
        let mut bad = team();
        bad.levels.push(TeamLevel {
            name: "Two".into(),
            agent_ids: vec!["development".into()],
        });
        assert_eq!(
            bad.validate(),
            Err(TeamError::Duplicate("development".into()))
        );
        let mut bad = team();
        bad.icon = "../x".into();
        assert_eq!(bad.validate(), Err(TeamError::BadId("icon")));
    }

    #[test]
    fn the_level_of_an_agent_follows_its_place_in_a_team() {
        let make = |id: &str, levels: &[&[&str]], built_in: bool| Team {
            id: id.into(),
            name: id.into(),
            description: String::new(),
            icon: "users".into(),
            enabled: true,
            levels: levels
                .iter()
                .enumerate()
                .map(|(at, ids)| TeamLevel {
                    name: format!("L{at}"),
                    agent_ids: ids.iter().map(|id| id.to_string()).collect(),
                })
                .collect(),
            built_in,
        };
        let built_in = make("noah-team", &[&["a"], &["b"], &["c"]], true);
        let two = make("two", &[&["a", "x"], &["y"]], false);
        let five = make("five", &[&["p"], &["q"], &["r"], &["s"], &["t"]], false);
        let one = make("one", &[&["z"]], false);
        let found = derived_groups(&[built_in, two, five, one]);
        assert_eq!(found["a"], AgentGroup::Easy);
        assert_eq!(found["x"], AgentGroup::Easy);
        assert_eq!(found["y"], AgentGroup::Hard);
        assert_eq!(found["b"], AgentGroup::Medium);
        assert_eq!(found["c"], AgentGroup::Hard);
        assert_eq!(
            ["p", "q", "r", "s", "t"].map(|id| found[id]),
            [
                AgentGroup::Easy,
                AgentGroup::Easy,
                AgentGroup::Medium,
                AgentGroup::Hard,
                AgentGroup::Hard
            ]
        );
        assert!(!found.contains_key("z"));
    }

    #[test]
    fn the_built_in_team_keeps_its_name_and_switch() {
        let mut edited = default_team();
        edited.name = "Mine".into();
        edited.enabled = false;
        edited.levels.clear();
        edited.keep_built_in();
        assert_eq!(edited.name, "Noah Team");
        assert!(edited.enabled && edited.built_in);
        edited.validate().unwrap();
    }
}
