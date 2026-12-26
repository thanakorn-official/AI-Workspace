//! What the PCs ask each other. Everything is JSON on the encrypted link; files follow as Git packs.

use std::collections::BTreeMap;

use noah_gitops::PartState;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub enum Question {
    /// Which projects are shared there.
    List,
    /// How one project stands.
    Look { project: String },
    /// One project, without what this PC has already. The answer is followed by one pack for each
    /// part in the offer, in the same order; an empty one when there is nothing to send.
    Get {
        project: String,
        haves: BTreeMap<String, Vec<String>>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub enum Answer {
    Refused(String),
    List(Vec<FarProject>),
    Look(Look),
    Offer(Box<Offer>),
}

/// A project another PC shares.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FarProject {
    /// The same on every PC that has the project.
    pub id: String,
    pub name: String,
}

/// What the agents on a PC are doing in a project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Doing {
    pub request: String,
    pub done: u32,
    pub tasks: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Look {
    pub parts: Vec<PartState>,
    /// `None` when no run is working there.
    pub doing: Option<Doing>,
}

/// A note the agents on another PC left about the project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FarNote {
    pub source: String,
    pub text: String,
    /// The files it is about, and what they held.
    pub files: Vec<(String, String)>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Offer {
    pub name: String,
    pub parts: Vec<PartState>,
    /// What the user wrote for the agents to remember.
    pub memory: String,
    pub notes: Vec<FarNote>,
    /// The project's setup, in the form this version stores it; accounts are each PC's own.
    pub setup: Option<serde_json::Value>,
}
