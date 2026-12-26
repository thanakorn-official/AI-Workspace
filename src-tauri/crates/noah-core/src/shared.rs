//! Shared notes: short facts about a project that one agent learned and the next ones would
//! otherwise read the project for again. The Orchestrator leaves the first ones with its plan, and
//! every agent can add some with its answer.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::agents::is_safe_scope;

/// The most notes kept from one answer, and how long each may be.
const PER_ANSWER: usize = 12;
const MAX_CHARS: usize = 500;
const MAX_FILES: usize = 6;

/// A note as an agent wrote it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct NoteDraft {
    pub text: String,
    /// The files the note is about, relative to the project folder. The note is dropped once one of
    /// them changes.
    pub files: Vec<String>,
}

/// The notes of one answer that are worth keeping. A bad note is left out or cut, never a reason to
/// refuse the work it came with.
pub fn tidy(drafts: &[NoteDraft]) -> Vec<NoteDraft> {
    let mut kept: Vec<NoteDraft> = Vec::new();
    for draft in drafts {
        let words: Vec<&str> = draft.text.split_whitespace().collect();
        let text: String = words.join(" ").chars().take(MAX_CHARS).collect();
        if text.is_empty() || kept.iter().any(|note| note.text == text) {
            continue;
        }
        let mut files: Vec<String> = Vec::new();
        for file in &draft.files {
            let file = file.trim().replace('\\', "/");
            let file = file.trim_start_matches("./").to_string();
            if is_safe_scope(&file) && !file.contains('*') && !files.contains(&file) {
                files.push(file);
            }
        }
        files.truncate(MAX_FILES);
        kept.push(NoteDraft { text, files });
        if kept.len() == PER_ANSWER {
            break;
        }
    }
    kept
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notes_are_cut_and_cleaned_but_never_refused() {
        let note = |text: &str, files: &[&str]| NoteDraft {
            text: text.into(),
            files: files.iter().map(|file| file.to_string()).collect(),
        };
        let kept = tidy(&[
            note(
                "  Prices live in\n prices.ts ",
                &["./src\\prices.ts", "../x", "src/**"],
            ),
            note("Prices live in prices.ts", &[]),
            note(" ", &["a"]),
            note(&"ก".repeat(900), &[]),
        ]);
        assert_eq!(kept.len(), 2);
        assert_eq!(
            kept[0],
            note("Prices live in prices.ts", &["src/prices.ts"])
        );
        assert_eq!(kept[1].text.chars().count(), 500);
        let many: Vec<NoteDraft> = (0..30).map(|n| note(&format!("note {n}"), &[])).collect();
        assert_eq!(tidy(&many).len(), 12);
    }
}
