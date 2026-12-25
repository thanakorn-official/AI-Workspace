use super::*;
use std::io::Write;

fn put(file: &Path, text: &str) {
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let mut open = (std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(file))
    .unwrap();
    open.write_all(text.as_bytes()).unwrap();
}

fn ledger() -> Ledger {
    Ledger::with(Connection::open_in_memory().unwrap()).unwrap()
}

fn scan(ledger: &mut Ledger, source: Source, folder: &Path) -> usize {
    let folder = folder.to_path_buf();
    ledger.scan(&[Home { source, folder }]).unwrap()
}

fn claude(id: &str, output: u32) -> String {
    format!(
        r#"{{"type":"assistant","timestamp":"2026-01-02T03:04:05.678Z","cwd":"C:\\work\\shop","message":{{"id":"{id}","model":"claude-x","content":[{{"type":"text","text":"a \"usage\" secret"}}],"usage":{{"input_tokens":10,"cache_creation_input_tokens":200,"cache_read_input_tokens":3000,"output_tokens":{output},"output_tokens_details":{{"thinking_tokens":4}},"service_tier":null}}}}}}"#
    )
}

#[test]
fn an_answer_counts_once_however_often_claude_writes_it() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("projects/shop/one.jsonl");
    let mut ledger = ledger();
    put(
        &log,
        &format!(
            "{}\n{}\nnot json \"usage\"\n",
            claude("m1", 1),
            claude("m1", 50)
        ),
    );
    // The next line is not finished yet.
    put(&log, &claude("m2", 7)[..80]);
    assert_eq!(scan(&mut ledger, Source::Claude, dir.path()), 1);
    let first = ledger.report(None).unwrap();
    let whole = TokenSum {
        answers: 1,
        input: 10,
        cache_write: 200,
        cache_read: 3000,
        output: 50,
        thinking: 4,
    };
    assert_eq!(first.models[0].sum, whole);
    assert_eq!(first.folders[0].folder, r"C:\work\shop");

    put(&log, &format!("{}\n", &claude("m2", 7)[80..]));
    // The conversation goes on in another file, which begins with a copy.
    put(
        &dir.path().join("projects/shop/two/three.jsonl"),
        &format!("{}\n", claude("m1", 50)),
    );
    assert_eq!(scan(&mut ledger, Source::Claude, dir.path()), 2);
    let sum = &ledger.report(None).unwrap().models[0].sum;
    assert_eq!((sum.answers, sum.output), (2, 57));
    assert_eq!(
        scan(&mut ledger, Source::Claude, dir.path()),
        0,
        "nothing changed"
    );
}

#[test]
fn codex_repeats_its_totals_and_counts_the_cache_as_input() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("sessions/2026/01/02/rollout.jsonl");
    let count = |input: u32, output: u32| {
        format!(
            r#"{{"timestamp":"2026-01-02T03:04:05Z","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"input_tokens":{input},"output_tokens":{output}}},"last_token_usage":{{"input_tokens":100,"cached_input_tokens":60,"output_tokens":20,"reasoning_output_tokens":5}}}}}}}}"#
        ) + "\n"
    };
    put(
        &log,
        "{\"type\":\"session_meta\",\"payload\":{\"id\":\"s\",\"cwd\":\"C:/a\"}}\n",
    );
    put(
        &log,
        "{\"type\":\"turn_context\",\"payload\":{\"model\":\"gpt-x\",\"cwd\":\"C:/a\"}}\n",
    );
    put(
        &log,
        "{\"timestamp\":\"2026-01-02T03:04:05Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\",\"info\":null}}\n",
    );
    put(&log, &count(100, 20).repeat(2));
    let mut ledger = ledger();
    scan(&mut ledger, Source::Codex, dir.path());
    // The model is still known when only the end is read.
    put(&log, &count(200, 40));
    scan(&mut ledger, Source::Codex, dir.path());
    let report = ledger.report(None).unwrap();
    assert_eq!(report.models.len(), 1);
    assert_eq!(report.models[0].model, "gpt-x");
    let sum = &report.models[0].sum;
    assert_eq!((sum.answers, sum.input, sum.cache_read), (2, 80, 120));
    assert_eq!((sum.output, sum.thinking), (40, 10));
}

#[test]
fn gemini_conversations_are_read_in_both_shapes() {
    let dir = tempfile::tempdir().unwrap();
    let message = r#"{"id":"ID","timestamp":"2026-01-02T03:04:05Z","type":"gemini","model":"gemini-x","tokens":{"input":100,"output":5,"cached":40,"thoughts":3,"tool":0,"total":108}}"#;
    put(&dir.path().join("tmp/shop/.project_root"), "C:/shop");
    put(
        &dir.path().join("tmp/shop/chats/a.json"),
        &format!(
            r#"{{"messages":[{{"type":"user"}},{}]}}"#,
            message.replace("ID", "1")
        ),
    );
    put(
        &dir.path().join("tmp/shop/chats/b.jsonl"),
        &format!(
            "{}\n{}\n",
            message.replace("ID", "2"),
            message.replace("ID", "2")
        ),
    );
    put(&dir.path().join("tmp/shop/logs.json"), "[]");
    let mut ledger = ledger();
    assert_eq!(scan(&mut ledger, Source::Gemini, dir.path()), 2);
    let report = ledger.report(None).unwrap();
    let sum = &report.models[0].sum;
    assert_eq!(
        (sum.answers, sum.input, sum.cache_read, sum.output),
        (2, 120, 80, 16)
    );
    assert_eq!(report.folders[0].folder, "C:/shop");
}

#[test]
fn the_databases_of_copilot_and_antigravity_are_read() {
    let dir = tempfile::tempdir().unwrap();
    let store = Connection::open(dir.path().join("session-store.db")).unwrap();
    store
        .execute_batch(
            "CREATE TABLE sessions(id TEXT, cwd TEXT);
             CREATE TABLE assistant_usage_events(id INTEGER PRIMARY KEY, session_id TEXT, model TEXT,
               input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
               cache_write_tokens INTEGER, reasoning_tokens INTEGER, created_at TEXT, event_id TEXT);
             INSERT INTO sessions VALUES ('s', 'C:/a');
             INSERT INTO assistant_usage_events VALUES
               (1, 's', 'gpt-y', 100, 9, 30, 10, NULL, '2026-01-02 03:04:05', 'e1');",
        )
        .unwrap();
    // 1.4 = { 2: 300, 3: 7, 5: 40, 9: 6 }, 1.19 = "gem"
    let usage = [0x10, 0xac, 0x02, 0x18, 7, 0x28, 40, 0x48, 6];
    let mut call = vec![0x22, usage.len() as u8];
    call.extend(usage);
    call.extend([0x9a, 0x01, 3, b'g', b'e', b'm']);
    let mut data = vec![0x0a, call.len() as u8];
    data.extend(call);
    std::fs::create_dir(dir.path().join("conversations")).unwrap();
    let talk = Connection::open(dir.path().join("conversations/c.db")).unwrap();
    (talk.execute_batch("CREATE TABLE gen_metadata(idx INTEGER, data BLOB)")).unwrap();
    for (index, data) in [data, vec![0x0a, 200, 1]].into_iter().enumerate() {
        (talk.execute(
            "INSERT INTO gen_metadata VALUES (?1, ?2)",
            params![index as i64, data],
        ))
        .unwrap();
    }

    let mut ledger = ledger();
    scan(&mut ledger, Source::Copilot, dir.path());
    scan(&mut ledger, Source::Antigravity, dir.path());
    let models = ledger.report(None).unwrap().models;
    let of = |source| models.iter().find(|one| one.source == source).unwrap();
    let gem = of(Source::Antigravity);
    assert_eq!(
        (&*gem.model, gem.sum.input, gem.sum.cache_read),
        ("gem", 300, 40)
    );
    assert_eq!(
        (gem.sum.output, gem.sum.thinking, gem.sum.answers),
        (7, 6, 1)
    );
    let gpt = of(Source::Copilot);
    assert_eq!(
        (gpt.sum.input, gpt.sum.cache_write, gpt.sum.output),
        (60, 10, 9)
    );
}

#[test]
fn a_report_covers_the_days_asked_for() {
    let mut ledger = ledger();
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    for (key, at) in [(1, now), (2, now - 3 * 86_400), (3, now - 40 * 86_400)] {
        let count = Count {
            output: 1,
            ..Count::default()
        };
        let answer = Answer {
            key,
            at,
            model: "m",
            project: "",
            count,
        };
        save(&ledger.0, Source::Claude, &answer).unwrap();
    }
    let answers = |days| ledger.report(days).unwrap().models[0].sum.answers;
    assert_eq!(
        [Some(1), Some(7), Some(90), None].map(answers),
        [1, 2, 3, 3]
    );
    assert!(scan(&mut ledger, Source::Claude, Path::new("C:/no/such/folder")) == 0);
}
