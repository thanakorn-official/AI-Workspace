//! The environment a CLI runs with. Only what the CLI needs to find its own login and the system is
//! passed on: API keys, endpoint overrides and anything else in NOAH's environment are left out, so a
//! CLI can only use the subscription login the user signed in to.

use std::path::{Path, PathBuf};

use noah_core::agents::ProviderId;

const SAFE_KEYS: [&str; 22] = [
    "PATH",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
    "SYSTEMROOT",
    "WINDIR",
    "SYSTEMDRIVE",
    "OS",
    "PROCESSOR_ARCHITECTURE",
    "PATHEXT",
    "COMSPEC",
    "LANG",
    "LC_ALL",
    "TERM",
    "COLORTERM",
    "SHELL",
    "USER",
    "LOGNAME",
    "PROGRAMDATA",
];

/// The variable each CLI reads to find its own login folder. An added account points it at that
/// account's folder; the first account leaves the user's normal setting alone.
pub fn home_variable(provider: ProviderId) -> &'static str {
    match provider {
        ProviderId::ClaudeCode => "CLAUDE_CONFIG_DIR",
        ProviderId::CodexCli => "CODEX_HOME",
        // agy has no folder variable; its account folder replaces the user profile (see below).
        ProviderId::Antigravity => "USERPROFILE",
    }
}

/// Builds the CLI environment from `source` (normally the current process environment).
/// `account_home` is the login folder of an added account, or `None` for the normal login.
pub fn cli_environment(
    provider: ProviderId,
    source: impl IntoIterator<Item = (String, String)>,
    account_home: Option<&Path>,
) -> Vec<(String, String)> {
    let source: Vec<(String, String)> = source.into_iter().collect();
    let get = |name: &str| {
        source
            .iter()
            .find(|(key, value)| key.eq_ignore_ascii_case(name) && !value.is_empty())
            .map(|(_, value)| value.clone())
    };
    let mut env: Vec<(String, String)> = Vec::new();
    let mut set = |key: &str, value: String| {
        env.retain(|(existing, _)| !existing.eq_ignore_ascii_case(key));
        env.push((key.to_string(), value));
    };
    for key in SAFE_KEYS {
        if let Some(value) = get(key) {
            set(key, value);
        }
    }
    set(
        "PATH",
        safe_path(get("PATH").as_deref(), get("SYSTEMROOT").as_deref()),
    );
    // The user's own login folder setting for this CLI is kept unless an added account replaces it.
    let own_home = match provider {
        ProviderId::ClaudeCode => Some("CLAUDE_CONFIG_DIR"),
        ProviderId::CodexCli => Some("CODEX_HOME"),
        ProviderId::Antigravity => None,
    };
    if let Some(key) = own_home
        && let Some(value) = get(key)
    {
        set(key, value);
    }
    if let Some(home) = account_home {
        let home = home.display().to_string();
        match provider {
            ProviderId::Antigravity => {
                // agy keeps its login in the user profile and, by default, in one shared credential
                // entry; both are redirected so each account stays separate.
                set("USERPROFILE", home.clone());
                set("HOME", home.clone());
                set("APPDATA", format!("{home}\\AppData\\Roaming"));
                set("LOCALAPPDATA", format!("{home}\\AppData\\Local"));
                set("AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "1".into());
            }
            other => set(home_variable(other), home),
        }
    }
    env
}

/// PATH with only absolute entries, capped, so a relative entry cannot make a CLI start a program
/// from the project folder.
pub fn safe_path(value: Option<&str>, system_root: Option<&str>) -> String {
    let separator = if cfg!(windows) { ';' } else { ':' };
    let fallback = if cfg!(windows) {
        format!("{}\\System32", system_root.unwrap_or("C:\\Windows"))
    } else {
        "/usr/bin:/bin".to_string()
    };
    let entries: Vec<&str> = value
        .unwrap_or("")
        .split(separator)
        .filter(|entry| {
            !entry.is_empty() && !entry.contains('\0') && Path::new(entry).is_absolute()
        })
        .take(100)
        .collect();
    if entries.is_empty() {
        fallback
    } else {
        entries.join(&separator.to_string())
    }
}

/// Absolute PATH folders, for finding CLIs.
pub fn path_entries(env: &[(String, String)]) -> Vec<PathBuf> {
    let path = env
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("PATH"))
        .map(|(_, value)| value.as_str());
    let root = env
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("SYSTEMROOT"))
        .map(|(_, value)| value.as_str());
    let separator = if cfg!(windows) { ';' } else { ':' };
    safe_path(path, root)
        .split(separator)
        .map(PathBuf::from)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source() -> Vec<(String, String)> {
        [
            ("Path", r"C:\Windows\System32;relative\bin;C:\Tools"),
            ("SystemRoot", r"C:\Windows"),
            ("USERPROFILE", r"C:\Users\me"),
            ("ANTHROPIC_API_KEY", "sk-secret"),
            ("OPENAI_API_KEY", "sk-secret"),
            ("ANTHROPIC_BASE_URL", "http://evil"),
            ("CLAUDE_CONFIG_DIR", r"C:\Users\me\.claude-work"),
            ("GITHUB_TOKEN", "ghp_secret"),
        ]
        .into_iter()
        .map(|(key, value)| (key.to_string(), value.to_string()))
        .collect()
    }

    fn get<'a>(env: &'a [(String, String)], key: &str) -> Option<&'a str> {
        env.iter()
            .find(|(name, _)| name.eq_ignore_ascii_case(key))
            .map(|(_, value)| value.as_str())
    }

    #[test]
    fn drops_keys_and_unknown_variables() {
        let env = cli_environment(ProviderId::ClaudeCode, source(), None);
        for secret in [
            "ANTHROPIC_API_KEY",
            "OPENAI_API_KEY",
            "ANTHROPIC_BASE_URL",
            "GITHUB_TOKEN",
        ] {
            assert_eq!(get(&env, secret), None, "{secret} must not reach the CLI");
        }
        assert_eq!(
            get(&env, "CLAUDE_CONFIG_DIR"),
            Some(r"C:\Users\me\.claude-work")
        );
        assert_eq!(get(&env, "USERPROFILE"), Some(r"C:\Users\me"));
    }

    #[cfg(windows)]
    #[test]
    fn path_keeps_only_absolute_entries() {
        let env = cli_environment(ProviderId::CodexCli, source(), None);
        assert_eq!(get(&env, "PATH"), Some(r"C:\Windows\System32;C:\Tools"));
        assert_eq!(safe_path(Some("a;b"), Some(r"D:\Win")), r"D:\Win\System32");
    }

    #[test]
    fn an_added_account_replaces_the_login_folder() {
        let home = Path::new(r"C:\NOAH\accounts\claude_code\a1");
        let env = cli_environment(ProviderId::ClaudeCode, source(), Some(home));
        assert_eq!(
            get(&env, "CLAUDE_CONFIG_DIR"),
            Some(r"C:\NOAH\accounts\claude_code\a1")
        );
        assert_eq!(
            env.iter()
                .filter(|(key, _)| key == "CLAUDE_CONFIG_DIR")
                .count(),
            1
        );

        let home = Path::new(r"C:\NOAH\accounts\antigravity\b2");
        let env = cli_environment(ProviderId::Antigravity, source(), Some(home));
        assert_eq!(
            get(&env, "USERPROFILE"),
            Some(r"C:\NOAH\accounts\antigravity\b2")
        );
        assert_eq!(get(&env, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE"), Some("1"));
        assert_eq!(get(&env, "CLAUDE_CONFIG_DIR"), None);
    }
}
