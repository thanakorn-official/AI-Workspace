//! What agents get to read instead of the whole project: the shared notes that still hold, and "go",
//! where the run stands.

use std::path::Path;

use noah_core::results::PlannedTask;
use noah_core::shared::NoteDraft;
use noah_core::status::TaskStatus;
use noah_store::{NewNote, NoteFile, SharedNote, TaskRow};
use serde_json::{Value, json};

/// The most characters of notes one call gets. More would cost what the notes are meant to save.
const BUDGET: usize = 6_000;

/// A larger file is not read only to see whether it changed: a note about it is not kept.
const MAX_FILE: u64 = 2 * 1024 * 1024;

/// What a file holds, in short. `None` when it is not there or too large.
fn fingerprint(folder: &Path, path: &str) -> Option<String> {
    let file = folder.join(path);
    let size = std::fs::metadata(&file)
        .ok()
        .filter(|about| about.is_file())?;
    if size.len() > MAX_FILE {
        return None;
    }
    let hash = std::fs::read(&file)
        .ok()?
        .iter()
        .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
            (hash ^ u64::from(*byte)).wrapping_mul(0x0100_0000_01b3)
        });
    Some(format!("{hash:016x}"))
}

/// Notes ready to save. A note about a file that is not there says nothing about the project.
pub(crate) fn with_files(folder: &Path, drafts: Vec<NoteDraft>) -> Vec<NewNote> {
    drafts
        .into_iter()
        .filter_map(|draft| {
            let files: Option<Vec<NoteFile>> = draft
                .files
                .into_iter()
                .map(|path| {
                    let hash = fingerprint(folder, &path)?;
                    Some(NoteFile { path, hash })
                })
                .collect();
            Some(NewNote {
                text: draft.text,
                files: files?,
            })
        })
        .collect()
}

/// The notes that still hold, and the ids of those that do not: a file they are about has changed.
pub fn sort_out(folder: &Path, notes: Vec<SharedNote>) -> (Vec<SharedNote>, Vec<i64>) {
    let mut known = std::collections::HashMap::new();
    let (good, old): (Vec<_>, Vec<_>) = notes.into_iter().partition(|note| {
        note.files.iter().all(|file| {
            let now = known
                .entry(file.path.clone())
                .or_insert_with(|| fingerprint(folder, &file.path));
            now.as_deref() == Some(file.hash.as_str())
        })
    });
    (good, old.into_iter().map(|note| note.id).collect())
}

/// The newest notes that still hold, for a question about the project.
pub fn digest(folder: &Path, notes: Vec<SharedNote>) -> Vec<Value> {
    choose(&sort_out(folder, notes).0, "", None)
}

/// The notes for one task, the most useful first, as far as the budget goes: from the tasks it
/// depends on, then about files it may change, then from this run, then the newest. Without a task,
/// the newest.
pub(crate) fn choose(notes: &[SharedNote], run: &str, task: Option<&PlannedTask>) -> Vec<Value> {
    let mut order: Vec<&SharedNote> = notes.iter().collect();
    // The sort keeps the newest first among equals.
    order.sort_by_key(|note| {
        let Some(task) = task else { return 0 };
        let own = note.session_id == run;
        let needed = |id: &String| task.dependencies.contains(id);
        if own && note.task_id.as_ref().is_some_and(needed) {
            0
        } else if note
            .files
            .iter()
            .any(|file| noah_gitops::scope::allowed(&task.allowed_paths, &file.path))
        {
            1
        } else if own {
            2
        } else {
            3
        }
    });
    let mut left = BUDGET;
    let mut chosen = Vec::new();
    for note in order {
        let files: Vec<&str> = note.files.iter().map(|file| file.path.as_str()).collect();
        let size = note.text.len() + files.iter().map(|file| file.len()).sum::<usize>();
        if size > left {
            continue;
        }
        left -= size;
        chosen.push(json!({ "from": note.source, "text": note.text, "files": files }));
    }
    chosen
}

/// Where the run stands, for an agent about to do `current`.
pub(crate) fn go(tasks: &[TaskRow], current: &str) -> Value {
    let short = |text: &str| -> String {
        let mut short: String = text.chars().take(240).collect();
        if short.len() < text.len() {
            short.push('…');
        }
        short
    };
    let titles = |wanted: &dyn Fn(TaskStatus) -> bool| -> Vec<&str> {
        tasks
            .iter()
            .filter(|task| task.task_id != current && wanted(task.status))
            .map(|task| task.task.title.as_str())
            .collect()
    };
    let finished: Vec<&TaskRow> = tasks
        .iter()
        .filter(|task| task.status == TaskStatus::Completed)
        .collect();
    // The last ones are the ones the next task most likely builds on.
    let recent: Vec<Value> = finished
        .iter()
        .skip(finished.len().saturating_sub(12))
        .map(|task| {
            let summary = task
                .output
                .as_ref()
                .and_then(|output| output["summary"].as_str())
                .unwrap_or_default();
            json!({ "title": task.task.title, "summary": short(summary) })
        })
        .collect();
    let waits = |status| matches!(status, TaskStatus::Ready | TaskStatus::Blocked);
    json!({
        "at": format!("{} of {} tasks done", finished.len(), tasks.len()),
        "done": recent,
        "working": titles(&|status| !status.is_terminal() && !waits(status)),
        "next": titles(&waits),
    })
}
