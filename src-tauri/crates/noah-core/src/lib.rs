//! NOAH's domain model. It knows nothing about the UI, the database or how CLIs are started, so the
//! rules here can be tested on their own.

pub mod agent_pack;
pub mod agents;
pub mod plan;
pub mod results;
pub mod routing;
pub mod setup;
pub mod shared;
pub mod status;
pub mod teams;
pub mod workflow;

/// The same folder can be written with either slash or letter case on Windows. Every comparison of
/// project paths goes through this key.
pub fn project_key(path: &str) -> String {
    let unified = path.trim().replace('\\', "/");
    let trimmed = unified.trim_end_matches('/');
    let trimmed = if trimmed.is_empty() {
        unified.as_str()
    } else {
        trimmed
    };
    if cfg!(windows) {
        trimmed.to_lowercase()
    } else {
        trimmed.to_string()
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn project_key_ignores_slash_style_and_trailing_slash() {
        assert_eq!(
            super::project_key("C:\\Users\\a\\Proj\\"),
            super::project_key("C:/Users/a/Proj")
        );
    }
}
