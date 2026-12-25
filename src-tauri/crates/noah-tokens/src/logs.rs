//! The logs of each CLI: where they are, and where in them the numbers stand. None of the formats is
//! promised by its maker, so whatever does not look as expected is passed over.

use crate::{Answer, Count, Home, Place, Source, key};
use rusqlite::{Connection, OpenFlags};
use serde::Deserialize;
use serde_json::Value;
use std::borrow::Cow;
use std::fs::File;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

pub fn files(home: &Home) -> Vec<PathBuf> {
    let at = |path: &str| home.folder.join(path);
    let mut found = Vec::new();
    match home.source {
        Source::Claude => collect(&at("projects"), 6, &["jsonl"], &mut found),
        Source::Codex => {
            collect(&at("sessions"), 5, &["jsonl"], &mut found);
            collect(&at("archived_sessions"), 2, &["jsonl"], &mut found);
        }
        Source::Antigravity => collect(&at("conversations"), 1, &["db"], &mut found),
        Source::Gemini => {
            collect(&at("tmp"), 4, &["json", "jsonl"], &mut found);
            found.retain(|file| file.components().any(|part| part.as_os_str() == "chats"));
        }
        Source::Copilot => found.extend(Some(at("session-store.db")).filter(|file| file.is_file())),
    }
    found
}

fn collect(folder: &Path, depth: u8, ends: &[&str], found: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(folder).into_iter().flatten().flatten() {
        // Not through links: they could lead anywhere, or in a circle.
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if kind.is_dir() && depth > 1 {
            collect(&path, depth - 1, ends, found);
        } else if kind.is_file()
            && (path.extension()).is_some_and(|end| ends.iter().any(|wanted| end == *wanted))
        {
            found.push(path);
        }
    }
}

/// Changes whenever the log does. A database first writes to a second file beside it.
pub fn stamp(file: &Path) -> Option<String> {
    let of = |path: &Path| {
        let meta = path.metadata().ok()?;
        let changed = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
        Some(format!("{}-{}", meta.len(), changed.as_millis()))
    };
    let beside = PathBuf::from(format!("{}-wal", file.display()));
    Some(format!("{} {}", of(file)?, of(&beside).unwrap_or_default()))
}

/// Seconds since 1970 of a time as the logs write it.
fn seconds(text: &str) -> Option<i64> {
    use time::{OffsetDateTime, format_description::well_known::Rfc3339};
    Some(OffsetDateTime::parse(text, &Rfc3339).ok()?.unix_timestamp())
}

/// None when the log could not be read, or not all of it.
pub fn read(
    source: Source,
    file: &Path,
    place: &mut Place,
    answer: &mut dyn FnMut(Answer<'_>),
) -> Option<()> {
    match source {
        Source::Claude => lines(file, place, |line, place| claude(line, place, answer)),
        Source::Codex => lines(file, place, |line, place| codex(line, place, answer)),
        Source::Gemini => gemini(file, answer),
        Source::Antigravity => antigravity(file, answer),
        Source::Copilot => copilot(file, place, answer),
    }
}

/// Gives every whole line after the place where the log was left.
fn lines(file: &Path, place: &mut Place, mut each: impl FnMut(&[u8], &mut Place)) -> Option<()> {
    let mut open = File::open(file).ok()?;
    if open.metadata().ok()?.len() < place.offset {
        // It was written anew.
        *place = Place::default();
    }
    open.seek(SeekFrom::Start(place.offset)).ok()?;
    let mut reader = BufReader::with_capacity(1 << 20, open);
    let mut line = Vec::new();
    loop {
        line.clear();
        let length = reader.read_until(b'\n', &mut line).ok()?;
        // The last line may still be on its way.
        if length == 0 || line.last() != Some(&b'\n') {
            return Some(());
        }
        place.offset += length as u64;
        each(&line, place);
    }
}

/// Most lines hold no numbers and are long, so they are not taken apart.
fn holds(line: &[u8], word: &str) -> bool {
    let word = word.as_bytes();
    let (first, rest) = (word[0], &word[1..]);
    let mut from = 0;
    while let Some(at) = line[from..].iter().position(|byte| *byte == first) {
        from += at + 1;
        if line[from..].starts_with(rest) {
            return true;
        }
    }
    false
}

#[derive(Deserialize)]
struct ClaudeLine<'a> {
    #[serde(borrow, rename = "type")]
    kind: Cow<'a, str>,
    #[serde(borrow)]
    timestamp: Cow<'a, str>,
    #[serde(borrow, default)]
    cwd: Cow<'a, str>,
    #[serde(borrow)]
    message: ClaudeMessage<'a>,
}

#[derive(Deserialize)]
struct ClaudeMessage<'a> {
    #[serde(borrow)]
    id: Cow<'a, str>,
    #[serde(borrow)]
    model: Cow<'a, str>,
    usage: ClaudeUsage,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct ClaudeUsage {
    input_tokens: Option<u64>,
    cache_creation_input_tokens: Option<u64>,
    cache_read_input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    output_tokens_details: Option<ClaudeOutput>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct ClaudeOutput {
    thinking_tokens: Option<u64>,
}

fn claude(line: &[u8], place: &mut Place, answer: &mut dyn FnMut(Answer<'_>)) {
    if !holds(line, "\"usage\"") {
        return;
    }
    let Ok(line) = serde_json::from_slice::<ClaudeLine<'_>>(line) else {
        return;
    };
    let Some(at) = seconds(&line.timestamp) else {
        return;
    };
    // Claude Code writes its own notices as answers of a model that does not exist.
    if line.kind != "assistant" || line.message.model.starts_with('<') {
        return;
    }
    // Claude Code moves between folders; the work belongs to the one it began in.
    if place.project.is_empty() {
        place.project = line.cwd.into_owned();
    }
    let usage = &line.message.usage;
    answer(Answer {
        key: key(&[&"claude", &line.message.id]),
        at,
        model: &line.message.model,
        project: &place.project,
        count: Count {
            input: usage.input_tokens.unwrap_or(0),
            cache_write: usage.cache_creation_input_tokens.unwrap_or(0),
            cache_read: usage.cache_read_input_tokens.unwrap_or(0),
            output: usage.output_tokens.unwrap_or(0),
            thinking: (usage.output_tokens_details.as_ref())
                .and_then(|details| details.thinking_tokens)
                .unwrap_or(0),
        },
    });
}

fn codex(line: &[u8], place: &mut Place, answer: &mut dyn FnMut(Answer<'_>)) {
    let wanted = ["\"token_count\"", "\"turn_context\"", "\"session_meta\""];
    if !wanted.iter().any(|word| holds(line, word)) {
        return;
    }
    let Ok(line) = serde_json::from_slice::<Value>(line) else {
        return;
    };
    let payload = &line["payload"];
    let text = |value: &Value| value.as_str().map(String::from);
    match line["type"].as_str() {
        Some("session_meta") => {
            // A conversation that goes on from another one repeats the description of that one.
            if place.session.is_empty() {
                place.session = text(&payload["id"]).unwrap_or_default();
            }
            place.project = text(&payload["cwd"]).unwrap_or_default();
        }
        Some("turn_context") => {
            place.model = text(&payload["model"]).unwrap_or_else(|| place.model.clone());
            place.project = text(&payload["cwd"]).unwrap_or_else(|| place.project.clone());
        }
        _ if payload["type"] == "token_count" => {
            let (last, total) = (
                &payload["info"]["last_token_usage"],
                &payload["info"]["total_token_usage"],
            );
            let number = |of: &Value, name: &str| of[name].as_u64().unwrap_or(0);
            let Some(at) = line["timestamp"].as_str().and_then(seconds) else {
                return;
            };
            let read = number(last, "cached_input_tokens");
            answer(Answer {
                // The same totals are said again when only the limits changed.
                key: key(&[
                    &"codex",
                    &place.session,
                    &number(total, "input_tokens"),
                    &number(total, "output_tokens"),
                ]),
                at,
                model: &place.model,
                project: &place.project,
                count: Count {
                    input: number(last, "input_tokens").saturating_sub(read),
                    cache_write: 0,
                    cache_read: read,
                    output: number(last, "output_tokens"),
                    thinking: number(last, "reasoning_output_tokens"),
                },
            });
        }
        _ => {}
    }
}

/// Gemini CLI keeps a conversation as one object with its messages, or as one message a line.
fn gemini(file: &Path, answer: &mut dyn FnMut(Answer<'_>)) -> Option<()> {
    let text = std::fs::read_to_string(file).ok()?;
    let whole = serde_json::from_str::<Value>(&text).ok();
    let lines: Vec<Value> = match whole {
        Some(mut whole) if whole["messages"].is_array() => match whole["messages"].take() {
            Value::Array(messages) => messages,
            _ => Vec::new(),
        },
        _ => (text.lines())
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect(),
    };
    // The folder of the project is written beside the conversations.
    let project = (file.ancestors())
        .find(|folder| folder.ends_with("chats"))
        .and_then(Path::parent)
        .and_then(|folder| std::fs::read_to_string(folder.join(".project_root")).ok())
        .unwrap_or_default();
    for message in &lines {
        let tokens = &message["tokens"];
        let number = |name: &str| tokens[name].as_u64().unwrap_or(0);
        let (Some(id), Some(at)) = (
            message["id"].as_str(),
            message["timestamp"].as_str().and_then(seconds),
        ) else {
            continue;
        };
        let (read, thinking) = (number("cached"), number("thoughts"));
        answer(Answer {
            key: key(&[&"gemini", &id]),
            at,
            model: message["model"].as_str().unwrap_or(""),
            project: project.trim(),
            count: Count {
                input: (number("input") + number("tool")).saturating_sub(read),
                cache_write: 0,
                cache_read: read,
                output: number("output") + thinking,
                thinking,
            },
        });
    }
    Some(())
}

fn open(file: &Path) -> Option<Connection> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let open = Connection::open_with_flags(file, flags).ok()?;
    open.busy_timeout(std::time::Duration::from_millis(500))
        .ok()?;
    Some(open)
}

fn copilot(file: &Path, place: &mut Place, answer: &mut dyn FnMut(Answer<'_>)) -> Option<()> {
    let store = open(file)?;
    let mut rows = store
        .prepare(
            "SELECT e.id, e.event_id, e.model, ifnull(s.cwd, ''), unixepoch(e.created_at),
               ifnull(e.input_tokens, 0), ifnull(e.output_tokens, 0), ifnull(e.cache_read_tokens, 0),
               ifnull(e.cache_write_tokens, 0), ifnull(e.reasoning_tokens, 0)
             FROM assistant_usage_events e LEFT JOIN sessions s ON s.id = e.session_id
             WHERE e.id > ?1 ORDER BY e.id",
        )
        .ok()?;
    let mut rows = rows.query([place.offset as i64]).ok()?;
    while let Some(row) = rows.next().ok()? {
        let number = |at: usize| row.get::<_, i64>(at).map(|n| n.max(0) as u64).unwrap_or(0);
        let id = number(0);
        place.offset = id;
        let event: Option<String> = row.get(1).unwrap_or(None);
        let (Ok(model), Ok(project)) = (row.get::<_, String>(2), row.get::<_, String>(3)) else {
            continue;
        };
        let (read, write) = (number(7), number(8));
        answer(Answer {
            key: key(&[&"copilot", &event.unwrap_or_else(|| id.to_string())]),
            at: number(4) as i64,
            model: &model,
            project: &project,
            count: Count {
                input: number(5).saturating_sub(read + write),
                cache_write: write,
                cache_read: read,
                output: number(6),
                thinking: number(9),
            },
        });
    }
    Some(())
}

/// A field of a protocol buffer.
enum Field<'a> {
    Number(u64),
    Bytes(&'a [u8]),
}

fn number(bytes: &mut &[u8]) -> Option<u64> {
    let mut value = 0;
    for shift in (0..64).step_by(7) {
        let (first, rest) = bytes.split_first()?;
        *bytes = rest;
        value |= u64::from(first & 127) << shift;
        if first & 128 == 0 {
            return Some(value);
        }
    }
    None
}

/// The first field with this number.
fn field(mut bytes: &[u8], wanted: u64) -> Option<Field<'_>> {
    while !bytes.is_empty() {
        let tag = number(&mut bytes)?;
        let value = match tag & 7 {
            0 => Field::Number(number(&mut bytes)?),
            kind @ (1 | 2 | 5) => {
                let length = match kind {
                    1 => 8,
                    5 => 4,
                    _ => usize::try_from(number(&mut bytes)?).ok()?,
                };
                let (inside, rest) = bytes.split_at_checked(length)?;
                bytes = rest;
                Field::Bytes(inside)
            }
            _ => return None,
        };
        if tag >> 3 == wanted {
            return Some(value);
        }
    }
    None
}

fn inside(bytes: &[u8], wanted: u64) -> Option<&[u8]> {
    match field(bytes, wanted)? {
        Field::Bytes(inside) => Some(inside),
        Field::Number(_) => None,
    }
}

/// Antigravity describes every call of a model in a protocol buffer: 1.4 holds the numbers and 1.19 the
/// name of the model. It does not say when, so a call counts for the day its log was written.
fn antigravity(file: &Path, answer: &mut dyn FnMut(Answer<'_>)) -> Option<()> {
    let written = (file.metadata().ok()?.modified().ok()?)
        .duration_since(UNIX_EPOCH)
        .ok()?;
    let store = open(file)?;
    let mut rows = (store.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx")).ok()?;
    let mut rows = rows.query([]).ok()?;
    let name = file.file_stem()?.to_string_lossy();
    while let Some(row) = rows.next().ok()? {
        let (Ok(index), Ok(data)) = (row.get::<_, i64>(0), row.get::<_, Vec<u8>>(1)) else {
            continue;
        };
        let Some(call) = inside(&data, 1) else {
            continue;
        };
        let Some(usage) = inside(call, 4) else {
            continue;
        };
        let model = inside(call, 19).and_then(|name| std::str::from_utf8(name).ok());
        let number = |wanted: u64| match field(usage, wanted) {
            Some(Field::Number(n)) => n,
            _ => 0,
        };
        answer(Answer {
            key: key(&[&"antigravity", &name, &index]),
            at: written.as_secs() as i64,
            model: model.unwrap_or(""),
            project: "",
            count: Count {
                input: number(2),
                cache_write: 0,
                cache_read: number(5),
                output: number(3),
                thinking: number(9),
            },
        });
    }
    Some(())
}
