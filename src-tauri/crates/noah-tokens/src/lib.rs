//! How many tokens the AI CLIs on this computer used, whoever started them. Every CLI keeps a log of
//! its own; this reads the numbers, the model and the folder out of it and nothing else. What was asked
//! and answered is never kept.
//!
//! The numbers go to a small database of their own, so a log is read once and then only what was added
//! to it, and the history stays when a CLI clears its logs.

mod logs;

use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use std::path::{Path, PathBuf};
use ts_rs::TS;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("The token history could not be read: {0}")]
    Database(#[from] rusqlite::Error),
    #[error("The token history could not be read: {0}")]
    File(#[from] std::io::Error),
}
type Result<T> = std::result::Result<T, Error>;

/// Whose log it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum Source {
    Codex,
    Claude,
    Antigravity,
    Gemini,
    Copilot,
}

impl Source {
    pub const ALL: [Self; 5] = [
        Self::Codex,
        Self::Claude,
        Self::Antigravity,
        Self::Gemini,
        Self::Copilot,
    ];

    fn name(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Claude => "claude",
            Self::Antigravity => "antigravity",
            Self::Gemini => "gemini",
            Self::Copilot => "copilot",
        }
    }

    fn of(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|source| source.name() == name)
    }
}

/// The numbers of one answer. The parts do not overlap, except that `thinking` is part of `output`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Count {
    pub input: u64,
    pub cache_write: u64,
    pub cache_read: u64,
    pub output: u64,
    pub thinking: u64,
}

impl Count {
    fn is_empty(&self) -> bool {
        self.input + self.cache_write + self.cache_read + self.output == 0
    }
}

pub(crate) struct Answer<'a> {
    /// The same for every copy of this answer in the logs.
    pub key: u64,
    /// Seconds since 1970.
    pub at: i64,
    pub model: &'a str,
    pub project: &'a str,
    pub count: Count,
}

/// Where a log was left, and what the lines after it build on.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub(crate) struct Place {
    pub offset: u64,
    pub model: String,
    pub project: String,
    pub session: String,
}

/// A folder a CLI keeps its things in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Home {
    pub source: Source,
    pub folder: PathBuf,
}

/// FNV-1a. The keys are kept on disk, so they must not change with the version of Rust.
pub(crate) fn key(parts: &[&dyn std::fmt::Display]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    for part in parts {
        for byte in part.to_string().bytes().chain([0]) {
            hash = (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3);
        }
    }
    hash
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TokenSum {
    #[ts(type = "number")]
    pub answers: u64,
    #[ts(type = "number")]
    pub input: u64,
    #[ts(type = "number")]
    pub cache_write: u64,
    #[ts(type = "number")]
    pub cache_read: u64,
    /// With what the model thought.
    #[ts(type = "number")]
    pub output: u64,
    #[ts(type = "number")]
    pub thinking: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[ts(export)]
pub struct DayTokens {
    /// The day on this computer's clock, such as 2026-12-26.
    pub day: String,
    pub source: Source,
    pub sum: TokenSum,
}

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[ts(export)]
pub struct ModelTokens {
    pub source: Source,
    pub model: String,
    pub sum: TokenSum,
}

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[ts(export)]
pub struct FolderTokens {
    /// Empty when the CLI does not say.
    pub folder: String,
    pub sum: TokenSum,
}

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[ts(export)]
pub struct TokenReport {
    pub days: Vec<DayTokens>,
    /// The most used first.
    pub models: Vec<ModelTokens>,
    pub folders: Vec<FolderTokens>,
}

/// What an answer costs of a plan, roughly: what was read from the cache hardly counts.
const NEW: &str = "sum(input + cache_write + output)";
const SUMS: &str =
    "count(*), sum(input), sum(cache_write), sum(cache_read), sum(output), sum(thinking)";
const FOLDERS: u32 = 12;

pub struct Ledger(Connection);

impl Ledger {
    pub fn open(file: &Path) -> Result<Self> {
        if let Some(folder) = file.parent() {
            std::fs::create_dir_all(folder)?;
        }
        Self::with(Connection::open(file)?)
    }

    fn with(connection: Connection) -> Result<Self> {
        connection.pragma_update(None, "journal_mode", "WAL")?;
        connection.pragma_update(None, "synchronous", "NORMAL")?;
        connection.pragma_update(None, "busy_timeout", 5_000)?;
        connection.execute_batch(
            "CREATE TABLE IF NOT EXISTS answers (
               key INTEGER PRIMARY KEY, at INTEGER NOT NULL, source TEXT NOT NULL, model TEXT NOT NULL,
               project TEXT NOT NULL, input INTEGER NOT NULL, cache_write INTEGER NOT NULL,
               cache_read INTEGER NOT NULL, output INTEGER NOT NULL, thinking INTEGER NOT NULL);
             CREATE INDEX IF NOT EXISTS answers_at ON answers(at);
             CREATE TABLE IF NOT EXISTS logs (
               file TEXT PRIMARY KEY, stamp TEXT NOT NULL, place TEXT NOT NULL) WITHOUT ROWID;",
        )?;
        Ok(Self(connection))
    }

    /// Reads what the logs in `homes` gained since the last time. A log that cannot be read is left for
    /// the next time. Returns how many logs had something new.
    pub fn scan(&mut self, homes: &[Home]) -> Result<usize> {
        let mut read = 0;
        for home in homes {
            for file in logs::files(home) {
                let Some(stamp) = logs::stamp(&file) else {
                    continue;
                };
                let name = file.to_string_lossy().into_owned();
                let known: Option<(String, String)> = (self.0)
                    .query_row(
                        "SELECT stamp, place FROM logs WHERE file = ?1",
                        [&name],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .optional()?;
                if known.as_ref().is_some_and(|(before, _)| *before == stamp) {
                    continue;
                }
                let mut place = known
                    .and_then(|(_, place)| serde_json::from_str(&place).ok())
                    .unwrap_or_default();
                let change = self.0.transaction()?;
                let mut failed = None;
                let done = logs::read(home.source, &file, &mut place, &mut |answer| {
                    if failed.is_none() && !answer.count.is_empty() {
                        failed = save(&change, home.source, &answer).err();
                    }
                });
                if let Some(error) = failed {
                    return Err(error.into());
                }
                if done.is_none() {
                    continue;
                }
                let place = serde_json::to_string(&place).unwrap_or_default();
                change.execute(
                    "INSERT OR REPLACE INTO logs(file, stamp, place) VALUES (?1, ?2, ?3)",
                    params![name, stamp, place],
                )?;
                change.commit()?;
                read += 1;
            }
        }
        Ok(read)
    }

    /// The last `days` days, today included; all there is with `None`.
    pub fn report(&self, days: Option<u32>) -> Result<TokenReport> {
        let from: i64 = match days {
            Some(days) => self.0.query_row(
                "SELECT unixepoch('now', 'localtime', 'start of day', ?1, 'utc')",
                [format!("-{} days", days.saturating_sub(1))],
                |row| row.get(0),
            )?,
            None => 0,
        };
        fn sum(row: &rusqlite::Row<'_>, at: usize) -> rusqlite::Result<TokenSum> {
            let number = |i: usize| row.get::<_, i64>(at + i).map(|n| n.max(0) as u64);
            Ok(TokenSum {
                answers: number(0)?,
                input: number(1)?,
                cache_write: number(2)?,
                cache_read: number(3)?,
                output: number(4)?,
                thinking: number(5)?,
            })
        }
        let source = |name: String| Source::of(&name).unwrap_or(Source::Claude);
        let mut by_day = self.0.prepare(&format!(
            "SELECT date(at, 'unixepoch', 'localtime') AS day, source, {SUMS} FROM answers
             WHERE at >= ?1 GROUP BY day, source ORDER BY day"
        ))?;
        let mut by_model = self.0.prepare(&format!(
            "SELECT source, model, {SUMS} FROM answers WHERE at >= ?1
             GROUP BY source, model ORDER BY {NEW} DESC"
        ))?;
        let mut by_folder = self.0.prepare(&format!(
            "SELECT project, {SUMS} FROM answers WHERE at >= ?1
             GROUP BY project ORDER BY {NEW} DESC LIMIT {FOLDERS}"
        ))?;
        Ok(TokenReport {
            days: by_day
                .query_map([from], |row| {
                    Ok(DayTokens {
                        day: row.get(0)?,
                        source: source(row.get(1)?),
                        sum: sum(row, 2)?,
                    })
                })?
                .collect::<rusqlite::Result<_>>()?,
            models: by_model
                .query_map([from], |row| {
                    Ok(ModelTokens {
                        source: source(row.get(0)?),
                        model: row.get(1)?,
                        sum: sum(row, 2)?,
                    })
                })?
                .collect::<rusqlite::Result<_>>()?,
            folders: by_folder
                .query_map([from], |row| {
                    Ok(FolderTokens {
                        folder: row.get(0)?,
                        sum: sum(row, 1)?,
                    })
                })?
                .collect::<rusqlite::Result<_>>()?,
        })
    }
}

/// An answer is written to its log piece by piece, and copied when a conversation goes on in another
/// file. Each copy says at least as much as the one before, and the first time is the right one.
fn save(to: &Connection, source: Source, answer: &Answer<'_>) -> rusqlite::Result<()> {
    let number = |n: u64| i64::try_from(n).unwrap_or(0);
    let count = &answer.count;
    to.prepare_cached(
        "INSERT INTO answers VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(key) DO UPDATE SET at = min(at, excluded.at), input = max(input, excluded.input),
           cache_write = max(cache_write, excluded.cache_write),
           cache_read = max(cache_read, excluded.cache_read),
           output = max(output, excluded.output), thinking = max(thinking, excluded.thinking)",
    )?
    .execute(params![
        answer.key as i64,
        answer.at,
        source.name(),
        answer.model,
        answer.project,
        number(count.input),
        number(count.cache_write),
        number(count.cache_read),
        number(count.output),
        number(count.thinking),
    ])
    .map(|_| ())
}

#[cfg(test)]
mod tests;
