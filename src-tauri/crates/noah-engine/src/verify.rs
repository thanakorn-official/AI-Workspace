//! The checks a plan attaches to each task, run by NOAH itself against the project folder.

use std::path::Path;

use noah_core::agents::is_safe_scope;
use noah_core::results::{PlannedTask, Verification};

/// `Ok` when every check passes; otherwise what failed, in words the next attempt can act on.
/// `changed` is how many files the task changed; a writing-only task has nothing to diff.
pub fn run(project: &Path, task: &PlannedTask, changed: usize, edits: bool) -> Result<(), String> {
    for check in &task.verification {
        match check {
            Verification::FileExists { path } => {
                if !is_safe_scope(path) || !project.join(path).is_file() {
                    return Err(format!("Check failed: the file '{path}' does not exist"));
                }
            }
            Verification::FileContains { path, text } => {
                let content = if is_safe_scope(path) {
                    std::fs::read_to_string(project.join(path)).ok()
                } else {
                    None
                };
                match content {
                    None => {
                        return Err(format!("Check failed: the file '{path}' could not be read"));
                    }
                    Some(content) if !content.contains(text.as_str()) => {
                        let shown: String = text.chars().take(80).collect();
                        return Err(format!(
                            "Check failed: '{path}' does not contain \"{shown}\""
                        ));
                    }
                    Some(_) => {}
                }
            }
            Verification::GitDiffNonempty => {
                if edits && changed == 0 {
                    return Err("Check failed: the task changed no files".into());
                }
            }
        }
    }
    Ok(())
}
