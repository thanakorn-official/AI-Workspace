//! Agents and teams from a CSV file with the columns `role`, `team` and `skills`. Each row is one
//! agent; the `team` column names the team it belongs to; the `skills` column is the agent's prompt.
//! The file is data from outside: it is parsed and validated here before anything is stored.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::agents::{AUTO_MODEL, AgentDefinition, AgentGroup, GroupPolicy, OutputKind, ProviderId};
use crate::teams::{Team, TeamLevel};

pub const MAX_ROWS: usize = 500;
const MAX_PROMPT: usize = 20_000;

/// What an import produced: the agents and teams now in NOAH.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct AgentPack {
    pub agents: Vec<AgentDefinition>,
    pub teams: Vec<Team>,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum PackError {
    #[error("the file must start with the columns role, team and skills")]
    BadHeader,
    #[error("line {0}: the row needs a role, a team and skills")]
    BadRow(usize),
    #[error("line {0}: a text is too long")]
    TooLong(usize),
    #[error("the file has no agents")]
    Empty,
    #[error("the file has more than {MAX_ROWS} agents")]
    TooMany,
    #[error("a quoted text is not closed")]
    OpenQuote,
    #[error("an agent is not valid: {0}")]
    Invalid(String),
}

/// Splits CSV text into rows of fields: quoted fields may hold commas, line breaks and doubled
/// quotes. A byte order mark at the start is ignored.
pub fn parse_csv(text: &str) -> Result<Vec<Vec<String>>, PackError> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut quoted = false;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if quoted {
            match c {
                '"' if chars.peek() == Some(&'"') => {
                    chars.next();
                    field.push('"');
                }
                '"' => quoted = false,
                _ => field.push(c),
            }
            continue;
        }
        match c {
            '"' if field.is_empty() => quoted = true,
            ',' => row.push(std::mem::take(&mut field)),
            '\r' => {}
            '\n' => {
                row.push(std::mem::take(&mut field));
                rows.push(std::mem::take(&mut row));
            }
            _ => field.push(c),
        }
    }
    if quoted {
        return Err(PackError::OpenQuote);
    }
    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        rows.push(row);
    }
    rows.retain(|row| !(row.len() == 1 && row[0].trim().is_empty()));
    Ok(rows)
}

/// An id from a name: lower case a-z and 0-9, other runs become one dash.
pub fn slug(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let mut out: String = out.chars().take(64).collect();
    while out.ends_with('-') {
        out.pop();
    }
    out
}

/// "Your specialist knowledge and working skills include: A, B, C. Stay within ..." gives
/// "A, B, C"; a text without that shape gives its first part.
fn short_skill(prompt: &str) -> String {
    let marker = "skills include:";
    let cut = |text: &str| -> String {
        let text = text.trim();
        if text.chars().count() <= 500 {
            return text.to_string();
        }
        let head: String = text.chars().take(497).collect();
        let head = head.rsplit_once(", ").map_or(head.as_str(), |(h, _)| h);
        format!("{}…", head.trim_end_matches([',', ' ']))
    };
    if let Some(at) = prompt.find(marker) {
        let after = &prompt[at + marker.len()..];
        let end = after.find(". Stay within").unwrap_or(after.len());
        let skills = after[..end].trim();
        if !skills.is_empty() {
            return cut(skills);
        }
    }
    cut(prompt)
}

/// Roles that check the work of others, and roles that answer in writing instead of editing.
fn output_kind(role: &str, team: &str) -> OutputKind {
    let role = role.to_lowercase();
    let reviews = [
        "qa engineering",
        "manual testing",
        "application security",
        "it audit",
        "accessibility",
    ];
    let reports = [
        "product management",
        "ux research",
        "penetration testing",
        "digital forensics",
        "incident response",
        "security operations",
        "governance",
        "business continuity",
    ];
    if reviews.iter().any(|name| role.contains(name)) {
        OutputKind::Review
    } else if reports.iter().any(|name| role.contains(name))
        || team.to_lowercase().contains("business & management")
    {
        OutputKind::Report
    } else {
        OutputKind::Edit
    }
}

/// A key of the icon set in the window, from words in the role. The more specific words come first.
fn role_icon(role: &str) -> &'static str {
    const ICONS: &[(&str, &str)] = &[
        ("frontend", "layout"),
        ("backend", "server"),
        ("full-stack", "layers"),
        ("mobile", "phone"),
        ("desktop", "monitor"),
        ("game", "gamepad-2"),
        ("api", "webhook"),
        ("architecture", "blocks"),
        ("ai agent", "bot"),
        ("llm", "sparkles"),
        ("deep learning", "network"),
        ("mlops", "workflow"),
        ("machine learning", "brain"),
        ("ai engineering", "cpu"),
        ("data engineering", "database"),
        ("data science", "line-chart"),
        ("business intelligence", "bar-chart-3"),
        ("cloud security", "shield-check"),
        ("cloud", "cloud"),
        ("devops", "infinity"),
        ("site reliability", "activity"),
        ("system admin", "terminal-square"),
        ("network security", "shield-alert"),
        ("network", "wifi"),
        ("database", "database"),
        ("platform", "boxes"),
        ("virtualization", "box"),
        ("storage", "hard-drive"),
        ("security operations", "radar"),
        ("penetration", "bug"),
        ("application security", "file-lock"),
        ("incident", "siren"),
        ("forensics", "fingerprint"),
        ("governance", "scale"),
        ("identity", "key"),
        ("security", "shield"),
        ("pcb", "cable"),
        ("embedded", "cpu"),
        ("iot", "wifi"),
        ("robot", "bot"),
        ("electronics", "plug"),
        ("fpga", "binary"),
        ("mechanical", "cog"),
        ("cad", "cuboid"),
        ("manufacturing", "factory"),
        ("hardware testing", "thermometer"),
        ("hardware", "cpu"),
        ("product", "target"),
        ("ui design", "palette"),
        ("ux research", "search"),
        ("ux design", "compass"),
        ("design system", "shapes"),
        ("interaction", "mouse"),
        ("technical writing", "book-open"),
        ("accessibility", "eye"),
        ("qa", "clipboard-check"),
        ("manual", "clipboard-list"),
        ("automation", "wand-2"),
        ("performance", "gauge"),
        ("compatibility", "laptop"),
        ("reliability", "recycle"),
        ("release", "rocket"),
        ("helpdesk", "headphones"),
        ("support", "life-buoy"),
        ("asset", "package"),
        ("service management", "ticket"),
        ("endpoint", "laptop"),
        ("continuity", "umbrella"),
        ("disaster", "flame"),
        ("r&d", "beaker"),
        ("applied research", "microscope"),
        ("quantum", "atom"),
        ("blockchain", "link"),
        ("ar/vr", "glasses"),
        ("vision", "eye"),
        ("nlp", "languages"),
        ("edge", "satellite"),
        ("strategy", "telescope"),
        ("program", "kanban"),
        ("project", "calendar"),
        ("engineering management", "users"),
        ("procurement", "shopping-cart"),
        ("vendor", "handshake"),
        ("finops", "banknote"),
        ("consulting", "briefcase"),
        ("audit", "file-check"),
        ("transformation", "orbit"),
    ];
    let role = role.to_lowercase();
    ICONS
        .iter()
        .find(|(word, _)| role.contains(word))
        .map_or("bot", |(_, icon)| icon)
}

fn team_icon(team: &str) -> &'static str {
    const ICONS: &[(&str, &str)] = &[
        ("software", "code"),
        ("data", "brain"),
        ("cloud", "cloud"),
        ("infrastructure", "cloud"),
        ("security", "shield"),
        ("hardware", "cpu"),
        ("design", "palette"),
        ("quality", "circle-check"),
        ("support", "headphones"),
        ("research", "microscope"),
        ("business", "briefcase"),
    ];
    let team = team.to_lowercase();
    ICONS
        .iter()
        .find(|(word, _)| team.contains(word))
        .map_or("users", |(_, icon)| icon)
}

/// Builds the agents and teams a CSV file describes. Agents start in the Medium level, on Claude
/// Code with the model left automatic; the user changes any of that afterwards.
pub fn from_csv(text: &str) -> Result<AgentPack, PackError> {
    let rows = parse_csv(text)?;
    let mut rows = rows.into_iter();
    let header = rows.next().ok_or(PackError::Empty)?;
    let names: Vec<String> = header
        .iter()
        .map(|name| name.trim().to_lowercase())
        .collect();
    if names.len() < 3 || names[..3] != ["role", "team", "skills"] {
        return Err(PackError::BadHeader);
    }
    let rows: Vec<(usize, Vec<String>)> = rows.enumerate().map(|(at, row)| (at + 2, row)).collect();
    if rows.is_empty() {
        return Err(PackError::Empty);
    }
    if rows.len() > MAX_ROWS {
        return Err(PackError::TooMany);
    }
    let mut agents: Vec<AgentDefinition> = Vec::new();
    let mut teams: Vec<Team> = Vec::new();
    for (line, row) in rows {
        let field = |at: usize| row.get(at).map_or("", |text| text.trim());
        let (role, team_name, prompt) = (field(0), field(1), field(2));
        if role.is_empty() || team_name.is_empty() || prompt.is_empty() {
            return Err(PackError::BadRow(line));
        }
        if role.chars().count() > 80
            || team_name.chars().count() > 80
            || prompt.chars().count() > MAX_PROMPT
        {
            return Err(PackError::TooLong(line));
        }
        let base = match slug(role) {
            id if id.is_empty() => "agent".to_string(),
            id => id,
        };
        let mut id = base.clone();
        let mut number = 2;
        while agents.iter().any(|agent| agent.id == id) {
            let suffix = format!("-{number}");
            let keep: String = base.chars().take(64 - suffix.len()).collect();
            id = format!("{}{suffix}", keep.trim_end_matches('-'));
            number += 1;
        }
        let kind = output_kind(role, team_name);
        let skill = short_skill(prompt);
        let agent = AgentDefinition {
            id: id.clone(),
            name: role.into(),
            group: AgentGroup::Medium,
            specialty: id.clone(),
            description: skill.clone(),
            goal: skill,
            system_prompt: prompt.into(),
            icon: role_icon(role).into(),
            follow_orchestrator: false,
            provider_id: ProviderId::ClaudeCode,
            model_id: AUTO_MODEL.into(),
            effort: None,
            tools: match kind {
                // Commands still need "Let agents run commands" on for the run.
                OutputKind::Edit => vec!["read".into(), "edit".into(), "shell".into()],
                OutputKind::Review | OutputKind::Report => vec!["read".into()],
            },
            path_permissions: vec!["**".into()],
            use_project_memory: true,
            output_kind: kind,
            timeout_ms: 60 * 60_000,
            max_attempts: GroupPolicy::default_for(AgentGroup::Medium).max_attempts,
            enabled: true,
            built_in: false,
        };
        agent
            .validate()
            .map_err(|error| PackError::Invalid(format!("{role}: {error}")))?;
        let team_id = match slug(team_name) {
            id if id.is_empty() => "team".to_string(),
            id => id,
        };
        match teams.iter_mut().find(|team| team.id == team_id) {
            Some(team) => team.levels[0].agent_ids.push(id),
            None => teams.push(Team {
                id: team_id,
                name: team_name.into(),
                description: String::new(),
                icon: team_icon(team_name).into(),
                enabled: true,
                levels: vec![TeamLevel {
                    name: "Team".into(),
                    agent_ids: vec![id],
                }],
                built_in: false,
            }),
        }
        agents.push(agent);
    }
    for team in &mut teams {
        let names: Vec<&str> = team.levels[0]
            .agent_ids
            .iter()
            .filter_map(|id| agents.iter().find(|agent| &agent.id == id))
            .map(|agent| agent.name.as_str())
            .collect();
        let mut text = format!("{}.", names.join(", "));
        if text.chars().count() > 500 {
            text = format!("{}…", text.chars().take(497).collect::<String>());
        }
        team.description = text;
        team.validate()
            .map_err(|error| PackError::Invalid(format!("{}: {error}", team.name)))?;
    }
    Ok(AgentPack { agents, teams })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "\u{feff}role,team,skills\r\n\
        Frontend Development,Software Development,\"You are a Frontend Agent. Your specialist knowledge and working skills include: HTML, CSS, \"\"React\"\", a11y. Stay within your expertise.\"\r\n\
        Backend Development,Software Development,\"Line one,\nline two. Your specialist knowledge and working skills include: Go, REST. Stay within your expertise.\"\r\n\
        QA Engineering,\"Quality Assurance & Testing\",Checks the work\r\n\
        Frontend Development,Software Development,Duplicate role\r\n";

    #[test]
    fn quotes_commas_and_line_breaks_stay_inside_their_field() {
        let rows = parse_csv(SAMPLE).unwrap();
        assert_eq!(rows.len(), 5);
        assert!(rows[1][2].contains("\"React\""));
        assert!(rows[2][2].starts_with("Line one,\nline two"));
        assert_eq!(rows[3][1], "Quality Assurance & Testing");
        assert_eq!(parse_csv("a,\"b").unwrap_err(), PackError::OpenQuote);
    }

    #[test]
    fn rows_become_agents_and_teams() {
        let pack = from_csv(SAMPLE).unwrap();
        assert_eq!(pack.agents.len(), 4);
        let ids: Vec<&str> = pack.agents.iter().map(|a| a.id.as_str()).collect();
        assert_eq!(
            ids,
            [
                "frontend-development",
                "backend-development",
                "qa-engineering",
                "frontend-development-2"
            ]
        );
        let front = &pack.agents[0];
        assert_eq!(front.description, "HTML, CSS, \"React\", a11y");
        assert!(front.system_prompt.starts_with("You are a Frontend Agent."));
        assert_eq!(
            (front.icon.as_str(), front.output_kind),
            ("layout", OutputKind::Edit)
        );
        assert_eq!(pack.agents[2].output_kind, OutputKind::Review);
        assert_eq!(pack.agents[1].tools, ["read", "edit", "shell"]);
        assert_eq!(pack.teams.len(), 2);
        assert_eq!(pack.teams[0].id, "software-development");
        assert_eq!(pack.teams[0].levels[0].agent_ids.len(), 3);
        assert_eq!(pack.teams[1].id, "quality-assurance-testing");
        assert_eq!(pack.teams[1].icon, "circle-check");
        assert!(
            pack.teams[0]
                .description
                .starts_with("Frontend Development, Backend Development")
        );
    }

    #[test]
    fn bad_files_are_refused_with_the_line() {
        assert_eq!(
            from_csv("name,team\nx,y").unwrap_err(),
            PackError::BadHeader
        );
        assert_eq!(
            from_csv("role,team,skills\n").unwrap_err(),
            PackError::Empty
        );
        assert_eq!(
            from_csv("role,team,skills\nA,,text").unwrap_err(),
            PackError::BadRow(2)
        );
        assert_eq!(
            from_csv("role,team,skills\nA,B,ok\nC,D,").unwrap_err(),
            PackError::BadRow(3)
        );
        let long = format!("role,team,skills\nA,B,{}", "x".repeat(MAX_PROMPT + 1));
        assert_eq!(from_csv(&long).unwrap_err(), PackError::TooLong(2));
    }

    #[test]
    fn a_long_skill_list_is_cut_at_a_comma() {
        let skills = (0..200)
            .map(|n| format!("skill{n}"))
            .collect::<Vec<_>>()
            .join(", ");
        let prompt = format!(
            "Intro. Your specialist knowledge and working skills include: {skills}. Stay within your expertise."
        );
        let text = short_skill(&prompt);
        assert!(text.chars().count() <= 500 && text.ends_with('…') && !text.contains(", …"));
    }

    /// Runs on a real file when `NOAH_TEST_PACK_CSV` names one; otherwise there is nothing to read.
    #[test]
    fn a_real_pack_file_loads_when_one_is_given() {
        let Ok(path) = std::env::var("NOAH_TEST_PACK_CSV") else {
            return;
        };
        let pack = from_csv(&std::fs::read_to_string(path).unwrap()).unwrap();
        println!("{} agents, {} teams", pack.agents.len(), pack.teams.len());
        for team in &pack.teams {
            println!("{}: {}", team.name, team.levels[0].agent_ids.len());
        }
        assert!(pack.agents.len() >= 80 && pack.teams.len() >= 8);
    }
}
