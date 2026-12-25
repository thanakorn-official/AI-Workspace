//! Path scopes: relative globs such as `src/**`, `*.md` or `docs/guide.md`. `**` matches any number
//! of folders, `*` and `?` match within one name. Matching ignores letter case on Windows, where
//! the file system does too.

fn fold(text: &str) -> String {
    if cfg!(windows) {
        text.to_lowercase()
    } else {
        text.to_string()
    }
}

fn segment_matches(pattern: &[char], name: &[char]) -> bool {
    match (pattern.first(), name.first()) {
        (None, None) => true,
        (Some('*'), _) => {
            segment_matches(&pattern[1..], name)
                || (!name.is_empty() && segment_matches(pattern, &name[1..]))
        }
        (Some('?'), Some(_)) => segment_matches(&pattern[1..], &name[1..]),
        (Some(expected), Some(actual)) if expected == actual => {
            segment_matches(&pattern[1..], &name[1..])
        }
        _ => false,
    }
}

fn parts_match(pattern: &[&str], path: &[&str]) -> bool {
    match pattern.first() {
        None => path.is_empty(),
        Some(&"**") => (0..=path.len()).any(|skip| parts_match(&pattern[1..], &path[skip..])),
        Some(segment) => {
            let Some(name) = path.first() else {
                return false;
            };
            let pattern_chars: Vec<char> = segment.chars().collect();
            let name_chars: Vec<char> = name.chars().collect();
            segment_matches(&pattern_chars, &name_chars) && parts_match(&pattern[1..], &path[1..])
        }
    }
}

/// Whether a project-relative path (with `/` separators) falls inside one scope. A scope naming a
/// folder (`src` or `src/`) covers everything inside it.
pub fn matches(scope: &str, path: &str) -> bool {
    let scope = fold(
        scope
            .trim()
            .trim_start_matches("./")
            .replace('\\', "/")
            .as_str(),
    );
    let path = fold(path.trim_start_matches("./").replace('\\', "/").as_str());
    let scope = scope.trim_end_matches('/');
    let pattern: Vec<&str> = scope
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect();
    let parts: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
    if pattern.is_empty() {
        return false;
    }
    if parts_match(&pattern, &parts) {
        return true;
    }
    // "src" also covers "src/a.ts".
    let mut folder = pattern.clone();
    folder.push("**");
    parts_match(&folder, &parts)
}

pub fn allowed(scopes: &[String], path: &str) -> bool {
    scopes.iter().any(|scope| matches(scope, path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn globs() {
        assert!(matches("**", "a/b/c.txt"));
        assert!(matches("src/**", "src/a/b.ts"));
        assert!(!matches("src/**", "srcx/a.ts"));
        assert!(matches("src", "src/a.ts"));
        assert!(matches("src/", "src/a.ts"));
        assert!(matches("*.md", "README.md"));
        assert!(!matches("*.md", "docs/README.md"));
        assert!(matches("**/*.md", "docs/README.md"));
        assert!(matches("docs/guide.md", "docs/guide.md"));
        assert!(!matches("docs/guide.md", "docs/guide.md.bak"));
        assert!(matches("site/?ooter.html", "site/footer.html"));
        assert!(matches("src/**/test_*.rs", "src/test_a.rs"));
        assert!(!matches("", "a"));
    }

    #[cfg(windows)]
    #[test]
    fn letter_case_is_ignored_on_windows() {
        assert!(matches("Src/**", "src/A.ts"));
    }
}
