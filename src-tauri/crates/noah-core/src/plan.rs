//! Ordering planned work by its dependencies.

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum PlanError {
    #[error("dependency cycle includes task '{0}'")]
    Cycle(String),
    #[error("task '{task}' depends on missing task '{missing}'")]
    MissingDependency { task: String, missing: String },
    #[error("task id '{0}' is used twice")]
    DuplicateId(String),
}

/// Groups tasks into waves: every task runs after all of its dependencies, and tasks in one wave do
/// not depend on each other. Input order is kept inside a wave.
pub fn waves<'a>(tasks: &[(&'a str, Vec<&'a str>)]) -> Result<Vec<Vec<&'a str>>, PlanError> {
    let mut seen = std::collections::HashSet::new();
    for (id, _) in tasks {
        if !seen.insert(*id) {
            return Err(PlanError::DuplicateId((*id).to_string()));
        }
    }
    for (id, dependencies) in tasks {
        for dependency in dependencies {
            if !seen.contains(dependency) {
                return Err(PlanError::MissingDependency {
                    task: (*id).into(),
                    missing: (*dependency).into(),
                });
            }
        }
    }
    let mut done: std::collections::HashSet<&str> = std::collections::HashSet::new();
    let mut result = Vec::new();
    while done.len() < tasks.len() {
        let wave: Vec<&str> = tasks
            .iter()
            .filter(|(id, dependencies)| {
                !done.contains(id)
                    && dependencies
                        .iter()
                        .all(|dependency| done.contains(dependency))
            })
            .map(|(id, _)| *id)
            .collect();
        if wave.is_empty() {
            let stuck = tasks
                .iter()
                .find(|(id, _)| !done.contains(id))
                .map(|(id, _)| *id)
                .unwrap_or_default();
            return Err(PlanError::Cycle(stuck.into()));
        }
        done.extend(wave.iter().copied());
        result.push(wave);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn orders_by_dependencies() {
        let tasks = [
            ("a", vec![]),
            ("b", vec!["a"]),
            ("c", vec![]),
            ("d", vec!["b", "c"]),
        ];
        assert_eq!(
            waves(&tasks).unwrap(),
            vec![vec!["a", "c"], vec!["b"], vec!["d"]]
        );
    }

    #[test]
    fn rejects_cycles_missing_and_duplicates() {
        assert!(matches!(
            waves(&[("a", vec!["b"]), ("b", vec!["a"])]),
            Err(PlanError::Cycle(_))
        ));
        assert!(matches!(
            waves(&[("a", vec!["z"])]),
            Err(PlanError::MissingDependency { .. })
        ));
        assert!(matches!(
            waves(&[("a", vec![]), ("a", vec![])]),
            Err(PlanError::DuplicateId(_))
        ));
    }
}
