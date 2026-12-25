use noah_store::{LegacySources, Store, import_legacy};
use rusqlite::{Connection, params};
use std::path::Path;

/// The schema NOAH 1.x ended with (migrations 1-6 of `packages/persistence/src/store.ts` at the
/// Git tag `v1.6-electron-final`).
const OLD_SCHEMA: &str = r#"
CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY NOT NULL, applied_at TEXT NOT NULL);
CREATE TABLE sessions (id TEXT PRIMARY KEY NOT NULL, requirement TEXT NOT NULL, status TEXT NOT NULL, plan_json TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, workspace_path TEXT NOT NULL DEFAULT '', workflow_name TEXT);
CREATE TABLE tasks (session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, task_id TEXT NOT NULL, status TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, PRIMARY KEY (session_id, task_id));
CREATE TABLE events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  type TEXT NOT NULL, timestamp TEXT NOT NULL, payload_json TEXT NOT NULL);
CREATE UNIQUE INDEX events_id_unique_idx ON events(id);
CREATE TABLE project_memory (workspace_path TEXT PRIMARY KEY NOT NULL, content TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE provider_configurations (key TEXT PRIMARY KEY NOT NULL, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE workflows (workspace_path TEXT NOT NULL, id TEXT NOT NULL, definition_json TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (workspace_path, id));
"#;

fn write_old_noah(directory: &Path) {
    let old = Connection::open(directory.join("noah.sqlite")).unwrap();
    old.pragma_update(None, "journal_mode", "WAL").unwrap();
    old.execute_batch(OLD_SCHEMA).unwrap();
    let plan = serde_json::json!({ "goal": "g", "tasks": [
        { "id": "t1", "title": "Write docs", "description": "Write the docs", "dependencies": [], "complexity": "low", "priority": "high", "assignedAgentId": "worker" },
        { "id": "t2", "title": "Review", "description": "Review it", "dependencies": ["t1"], "complexity": "high", "priority": "normal", "assignedAgentId": "worker" }
    ]});
    old.execute(
        "INSERT INTO sessions VALUES ('s1', 'Do it', 'failed', ?1, '2026-12-01T00:00:00Z', '2026-12-01T00:01:00Z', 'C:\\Work\\App', NULL)",
        [plan.to_string()],
    )
    .unwrap();
    old.execute("INSERT INTO sessions VALUES ('s2', 'Other', 'completed', NULL, '2026-12-02T00:00:00Z', '2026-12-02T00:01:00Z', 'C:/Work/Second', 'Flow')", []).unwrap();
    old.execute(
        "INSERT INTO tasks VALUES ('s1', 't1', 'completed', '', '2026-12-01T00:00:30Z')",
        [],
    )
    .unwrap();
    old.execute("INSERT INTO tasks VALUES ('s1', 't2', 'failed', 'No attempts remain', '2026-12-01T00:01:00Z')", []).unwrap();
    for (index, kind) in ["session.created", "session.state", "session.failed"]
        .iter()
        .enumerate()
    {
        old.execute(
            "INSERT INTO events(id, session_id, type, timestamp, payload_json) VALUES (?1, 's1', ?2, '2026-12-01T00:00:00Z', ?3)",
            params![format!("e{index}"), kind, format!("{{\"n\":{index}}}")],
        )
        .unwrap();
    }
    old.execute(
        "INSERT INTO project_memory VALUES ('C:\\Work\\App', 'Use tabs', '2026-12-01T00:00:00Z')",
        [],
    )
    .unwrap();
    old.execute("INSERT INTO workflows VALUES ('C:\\Work\\App', 'w1', '{\"id\":\"w1\"}', '2026-12-01T00:00:00Z')", []).unwrap();
    old.execute("INSERT INTO provider_configurations VALUES ('accounts.codex_cli', '[{\"id\":\"a\"}]', 'x')", []).unwrap();
    old.execute(
        "INSERT INTO provider_configurations VALUES ('claude.cli_session.abc', '\"x\"', 'x')",
        [],
    )
    .unwrap();
    std::fs::write(
        directory.join("settings.json"),
        r#"{"workspacePath":"C:\\Work\\App","recentProjects":["C:\\Work\\App"],"historyRetentionDays":30,"providerStatus":[]}"#,
    )
    .unwrap();
    // Keep the connection's WAL un-checkpointed on purpose: the importer must read it from its copy.
    std::mem::forget(old);
}

fn file_bytes(path: &Path) -> Vec<u8> {
    std::fs::read(path).unwrap_or_default()
}

#[test]
fn imports_everything_once_and_leaves_the_old_files_untouched() {
    let old_dir = tempfile::tempdir().unwrap();
    write_old_noah(old_dir.path());
    let before: Vec<Vec<u8>> = ["noah.sqlite", "noah.sqlite-wal", "settings.json"]
        .iter()
        .map(|name| file_bytes(&old_dir.path().join(name)))
        .collect();

    let mut store = Store::open_in_memory().unwrap();
    let sources = LegacySources {
        data_dir: old_dir.path().to_path_buf(),
    };
    let report = import_legacy(&mut store, &sources).unwrap();

    assert_eq!((report.sessions.found, report.sessions.added), (2, 2));
    assert_eq!((report.tasks.found, report.tasks.added), (2, 2));
    assert_eq!((report.events.found, report.events.added), (3, 3));
    assert_eq!(report.project_memory.added, 1);
    assert_eq!(report.workflows.added, 1);
    assert_eq!(report.accounts.added, 1, "only account lists are imported");
    // The recent project and the folder named only by run history, each once.
    assert_eq!(report.projects.added, 2);
    assert_eq!(
        store
            .setting::<String>("project.current")
            .unwrap()
            .as_deref(),
        Some("C:\\Work\\App")
    );
    assert_eq!(
        store.setting::<u64>("history.retention_days").unwrap(),
        Some(30)
    );

    // Plan details fill in what the old task table did not keep, and are visible by project.
    let sessions = store.sessions(Some("c:/work/app/"), 10).unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].source, "noah1");
    let events = store.events("s1").unwrap();
    assert_eq!(
        events
            .iter()
            .map(|event| event.kind.as_str())
            .collect::<Vec<_>>(),
        ["session.created", "session.state", "session.failed"]
    );

    // A second run adds nothing.
    let again = import_legacy(&mut store, &sources).unwrap();
    assert_eq!(
        (
            again.sessions.added,
            again.tasks.added,
            again.events.added,
            again.projects.added
        ),
        (0, 0, 0, 0)
    );
    assert_eq!(store.count("events").unwrap(), 3);

    let after: Vec<Vec<u8>> = ["noah.sqlite", "noah.sqlite-wal", "settings.json"]
        .iter()
        .map(|name| file_bytes(&old_dir.path().join(name)))
        .collect();
    assert_eq!(before, after, "the old files must not change");
}

#[test]
fn missing_old_data_is_reported_not_an_error() {
    let empty = tempfile::tempdir().unwrap();
    let mut store = Store::open_in_memory().unwrap();
    let report = import_legacy(
        &mut store,
        &LegacySources {
            data_dir: empty.path().to_path_buf(),
        },
    )
    .unwrap();
    assert_eq!(report.sessions.found, 0);
    assert!(
        report
            .notes
            .iter()
            .any(|note| note.contains("No NOAH 1.x database"))
    );
}

/// Checks a copy of a real NOAH 1.x data folder: every row comes across. Set NOAH1_DATA_DIR to run it.
#[test]
fn real_noah1_data_imports_with_matching_counts() {
    let Some(dir) = std::env::var_os("NOAH1_DATA_DIR") else {
        return;
    };
    let copy = tempfile::tempdir().unwrap();
    for name in [
        "noah.sqlite",
        "noah.sqlite-wal",
        "noah.sqlite-shm",
        "settings.json",
    ] {
        let from = Path::new(&dir).join(name);
        if from.exists() {
            std::fs::copy(&from, copy.path().join(name)).unwrap();
        }
    }
    let original = Connection::open_with_flags(
        copy.path().join("noah.sqlite"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE,
    )
    .unwrap();
    let count = |table: &str| {
        original
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap()
    };
    let expected = (
        count("sessions"),
        count("tasks"),
        count("events"),
        count("workflows"),
        count("project_memory"),
    );
    drop(original);

    let mut store = Store::open_in_memory().unwrap();
    let report = import_legacy(
        &mut store,
        &LegacySources {
            data_dir: copy.path().to_path_buf(),
        },
    )
    .unwrap();
    let imported = (
        store.count("sessions").unwrap(),
        store.count("tasks").unwrap(),
        store.count("events").unwrap(),
        store.count("workflows").unwrap(),
        store.count("project_memory").unwrap(),
    );
    println!("old: {expected:?} new: {imported:?} report: {report:?}");
    assert_eq!(expected, imported);
}

#[test]
fn imported_noah1_workflows_open_as_workflows() {
    let old_dir = tempfile::tempdir().unwrap();
    write_old_noah(old_dir.path());
    let json = r#"{"id":"2e6b2dca-1048-40d1-a604-b7b495930cf8","name":"Build then review","version":1,
      "nodes":[{"id":"a1","type":"start","name":"Start","position":{"x":0,"y":0}},
               {"id":"a2","type":"agent","name":"Build","position":{"x":1,"y":0},"mode":"implement","providerId":"codex_cli","modelId":"auto","instruction":"Build it","includePreviousOutput":true},
               {"id":"a3","type":"agent","name":"Review","position":{"x":2,"y":0},"mode":"review","providerId":"claude_code","modelId":"auto","instruction":"Review it","includePreviousOutput":false},
               {"id":"a4","type":"end","name":"Done","position":{"x":3,"y":0},"summary":"ok"}],
      "edges":[{"id":"e1","source":"a1","target":"a2","outcome":null,"label":null},
               {"id":"e2","source":"a2","target":"a3","outcome":null,"label":null},
               {"id":"e3","source":"a3","target":"a4","outcome":null,"label":null}],
      "viewport":{"x":0,"y":0,"zoom":1}}"#;
    let old = Connection::open(old_dir.path().join("noah.sqlite")).unwrap();
    old.execute(
        "INSERT INTO workflows VALUES ('C:\\Work\\App', 'w2', ?1, '2026-12-01T00:00:00Z')",
        [json],
    )
    .unwrap();
    drop(old);

    let mut store = Store::open_in_memory().unwrap();
    let report = import_legacy(
        &mut store,
        &LegacySources {
            data_dir: old_dir.path().to_path_buf(),
        },
    )
    .unwrap();
    assert_eq!(report.workflows.found, 2);
    // The one that reads is offered; the fixture's unreadable one is left out.
    let workflows = store.workflows("C:/Work/App").unwrap();
    assert_eq!(workflows.len(), 1);
    assert_eq!(workflows[0].name, "Build then review");
    assert!(noah_core::workflow::validate(&workflows[0]).is_empty());
    assert_eq!(
        noah_core::workflow::plan(&workflows[0], "x")
            .unwrap()
            .tasks
            .len(),
        2
    );
}
