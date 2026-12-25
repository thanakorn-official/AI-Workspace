//! A copy of the fake CLI in its own folder, with a scenario, plus an empty project folder.

#![allow(dead_code)]

use std::path::PathBuf;

use serde_json::Value;

pub struct Fake {
    pub dir: tempfile::TempDir,
    pub exe: PathBuf,
    pub work: tempfile::TempDir,
}

impl Fake {
    /// `name` is the file name without extension, such as "claude", "codex" or "agy".
    pub fn new(name: &str, scenario: Value) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let file = if cfg!(windows) {
            format!("{name}.exe")
        } else {
            name.to_string()
        };
        let exe = dir.path().join(file);
        std::fs::copy(env!("CARGO_BIN_EXE_noah-fake-cli"), &exe).unwrap();
        std::fs::write(
            dir.path().join("noah-fake-scenario.json"),
            scenario.to_string(),
        )
        .unwrap();
        Self {
            dir,
            exe,
            work: tempfile::tempdir().unwrap(),
        }
    }

    /// What the fake CLI received: `args`, `env`, `stdin`, `cwd`.
    pub fn record(&self) -> Value {
        let text = std::fs::read_to_string(self.dir.path().join("noah-fake-record.json"))
            .expect("the fake CLI ran");
        serde_json::from_str(&text).unwrap()
    }

    pub fn args(&self) -> Vec<String> {
        self.record()["args"]
            .as_array()
            .unwrap()
            .iter()
            .map(|arg| arg.as_str().unwrap().to_string())
            .collect()
    }

    pub fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }
}

/// The current environment plus secrets that must never reach a CLI.
pub fn source_env() -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = std::env::vars().collect();
    env.push(("ANTHROPIC_API_KEY".into(), "sk-ant-secret".into()));
    env.push(("OPENAI_API_KEY".into(), "sk-secret".into()));
    env.push(("GEMINI_API_KEY".into(), "secret".into()));
    env
}
