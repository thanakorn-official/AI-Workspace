//! Finds the official CLIs the user installed. A candidate counts only when its `--version` output
//! looks like that CLI, so an unrelated program with the same file name is skipped.

use std::path::{Path, PathBuf};
use std::time::Duration;

use noah_core::agents::ProviderId;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::env::path_entries;
use crate::runner::{self, Cancel, CliCommand, LineAction};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CliInstall {
    pub provider: ProviderId,
    #[ts(type = "string")]
    pub path: PathBuf,
    /// The x.y.z version.
    pub version: String,
}

fn exe(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    }
}

fn var<'a>(env: &'a [(String, String)], name: &str) -> Option<&'a str> {
    env.iter()
        .find(|(key, value)| key.eq_ignore_ascii_case(name) && !value.is_empty())
        .map(|(_, value)| value.as_str())
}

/// Folders that may hold an npm `node_modules` tree: PATH entries and the default Windows prefix.
fn npm_roots(env: &[(String, String)]) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    for entry in path_entries(env) {
        if cfg!(windows) {
            roots.push(entry);
        } else if entry.file_name().is_some_and(|name| name == "bin")
            && let Some(parent) = entry.parent()
        {
            roots.push(parent.join("lib"));
        }
    }
    if let Some(appdata) = var(env, "APPDATA") {
        roots.push(Path::new(appdata).join("npm"));
    }
    roots.retain(|root| root.join("node_modules").is_dir());
    roots
}

/// Places each CLI's official installers and npm packages put it, user installs first.
pub fn candidates(provider: ProviderId, env: &[(String, String)]) -> Vec<PathBuf> {
    let home = var(env, "USERPROFILE")
        .or(var(env, "HOME"))
        .map(PathBuf::from);
    let local = var(env, "LOCALAPPDATA").map(PathBuf::from);
    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x64"
    };
    let platform = if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };
    let mut list: Vec<PathBuf> = Vec::new();
    match provider {
        ProviderId::ClaudeCode => {
            let binary = exe("claude");
            if let Some(home) = &home {
                list.push(home.join(".local").join("bin").join(&binary));
            }
            list.extend(path_entries(env).into_iter().map(|dir| dir.join(&binary)));
            let package = format!("claude-code-{platform}-{arch}");
            for root in npm_roots(env) {
                let scope = root.join("node_modules").join("@anthropic-ai");
                list.push(scope.join("claude-code").join("bin").join(&binary));
                list.push(
                    scope
                        .join("claude-code")
                        .join("node_modules")
                        .join("@anthropic-ai")
                        .join(&package)
                        .join(&binary),
                );
                list.push(scope.join(&package).join(&binary));
            }
            if let Some(home) = &home {
                list.extend(vscode_claude(
                    &home.join(".vscode").join("extensions"),
                    &binary,
                ));
            }
        }
        ProviderId::CodexCli => {
            let binary = exe("codex");
            if let Some(local) = &local {
                list.push(
                    local
                        .join("Programs")
                        .join("OpenAI")
                        .join("Codex")
                        .join("bin")
                        .join(&binary),
                );
            }
            if let Some(home) = &home {
                list.push(home.join(".local").join("bin").join(&binary));
            }
            list.extend(path_entries(env).into_iter().map(|dir| dir.join(&binary)));
            let cpu = if cfg!(target_arch = "aarch64") {
                "aarch64"
            } else {
                "x86_64"
            };
            let triple = if cfg!(windows) {
                format!("{cpu}-pc-windows-msvc")
            } else if cfg!(target_os = "macos") {
                format!("{cpu}-apple-darwin")
            } else {
                format!("{cpu}-unknown-linux-musl")
            };
            let package = format!("codex-{platform}-{arch}");
            for root in npm_roots(env) {
                let modules = root.join("node_modules").join("@openai");
                for dir in [
                    modules
                        .join("codex")
                        .join("node_modules")
                        .join("@openai")
                        .join(&package),
                    modules.join(&package),
                ] {
                    list.push(dir.join("vendor").join(&triple).join("bin").join(&binary));
                    list.push(dir.join("vendor").join(&triple).join("codex").join(&binary));
                }
            }
        }
        ProviderId::Antigravity => {
            let binary = exe("agy");
            if let Some(local) = &local {
                list.push(local.join("agy").join("bin").join(&binary));
            }
            if let Some(home) = &home {
                list.push(home.join(".local").join("bin").join(&binary));
            }
            list.extend(path_entries(env).into_iter().map(|dir| dir.join(&binary)));
        }
    }
    let mut seen = std::collections::HashSet::new();
    list.retain(|path| seen.insert(path.to_string_lossy().to_lowercase()) && path.is_file());
    list
}

/// The Claude Code binary inside the VS Code extension, newest version first.
fn vscode_claude(extensions: &Path, binary: &str) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(extensions) else {
        return Vec::new();
    };
    let mut found: Vec<(Vec<u32>, PathBuf)> = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            let rest = name.strip_prefix("anthropic.claude-code-")?;
            let version = parse_version(rest)?;
            Some((
                version_parts(&version),
                entry
                    .path()
                    .join("resources")
                    .join("native-binary")
                    .join(binary),
            ))
        })
        .collect();
    found.sort_by(|a, b| b.0.cmp(&a.0));
    found.into_iter().map(|(_, path)| path).collect()
}

/// The first x.y.z in a version line, such as "2.1.351 (Claude Code)" or "codex-cli 0.179.0".
pub fn parse_version(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut start = 0;
    while start < bytes.len() {
        if bytes[start].is_ascii_digit()
            && (start == 0 || !bytes[start - 1].is_ascii_alphanumeric())
        {
            let rest = &text[start..];
            let end = rest
                .find(|c: char| !(c.is_ascii_digit() || c == '.'))
                .unwrap_or(rest.len());
            let candidate = rest[..end].trim_end_matches('.');
            let parts: Vec<&str> = candidate.split('.').collect();
            if parts.len() >= 3
                && parts[..3]
                    .iter()
                    .all(|part| !part.is_empty() && part.len() <= 6)
            {
                return Some(parts[..3].join("."));
            }
            start += end.max(1);
        } else {
            start += 1;
        }
    }
    None
}

fn version_parts(version: &str) -> Vec<u32> {
    version
        .split('.')
        .map(|part| part.parse().unwrap_or(0))
        .collect()
}

/// Negative when `a` is older than `b`.
pub fn compare_versions(a: &str, b: &str) -> std::cmp::Ordering {
    version_parts(a).cmp(&version_parts(b))
}

fn looks_like(provider: ProviderId, output: &str) -> bool {
    let line = output.trim().to_lowercase();
    match provider {
        ProviderId::ClaudeCode => line.contains("claude code"),
        ProviderId::CodexCli => line.starts_with("codex"),
        // agy prints only the version number.
        ProviderId::Antigravity => parse_version(&line).is_some() && line.len() < 60,
    }
}

/// Runs `--version` on one candidate.
pub async fn check(
    provider: ProviderId,
    path: &Path,
    env: &[(String, String)],
) -> Option<CliInstall> {
    let mut command = CliCommand::new(path, std::env::temp_dir());
    command.args = vec!["--version".into()];
    command.env = env.to_vec();
    command.total_timeout = Duration::from_secs(15);
    command.max_output_bytes = 8_192;
    let output = runner::run(command, &Cancel::new(), |_| LineAction::Continue)
        .await
        .ok()?;
    if output.exit_code != Some(0) || !looks_like(provider, &output.stdout_tail) {
        return None;
    }
    Some(CliInstall {
        provider,
        path: path.to_path_buf(),
        version: parse_version(&output.stdout_tail)?,
    })
}

/// The first working install of a CLI, or `None` when it is not installed.
pub async fn find(provider: ProviderId, env: &[(String, String)]) -> Option<CliInstall> {
    for path in candidates(provider, env) {
        if let Some(install) = check(provider, &path, env).await {
            return Some(install);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_versions() {
        assert_eq!(
            parse_version("2.1.351 (Claude Code)").as_deref(),
            Some("2.1.351")
        );
        assert_eq!(
            parse_version("codex-cli 0.179.0").as_deref(),
            Some("0.179.0")
        );
        assert_eq!(parse_version("1.6.0\n").as_deref(), Some("1.6.0"));
        assert_eq!(parse_version("v2"), None);
        assert_eq!(
            compare_versions("0.9.10", "0.10.0"),
            std::cmp::Ordering::Less
        );
    }

    #[test]
    fn recognises_each_cli() {
        assert!(looks_like(ProviderId::ClaudeCode, "2.1.351 (Claude Code)"));
        assert!(!looks_like(ProviderId::ClaudeCode, "1.0.0"));
        assert!(looks_like(ProviderId::CodexCli, "codex-cli 0.179.0"));
        assert!(looks_like(ProviderId::Antigravity, "1.6.0"));
        assert!(!looks_like(ProviderId::Antigravity, "no version here"));
    }
}
