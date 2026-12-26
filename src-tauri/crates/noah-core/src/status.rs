//! Session, task and agent states, and the only transitions the engine may make between them.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SessionStatus {
    Idle,
    Planning,
    AwaitingPlanApproval,
    Executing,
    Paused,
    Integrating,
    Verifying,
    Completed,
    Blocked,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum TaskStatus {
    Pending,
    Planning,
    Ready,
    Assigned,
    Running,
    Verifying,
    Reviewing,
    ChangesRequested,
    Retrying,
    AwaitingApproval,
    Completed,
    Blocked,
    Failed,
    Skipped,
    Interrupted,
    Cancelled,
}

/// What an agent is doing right now. Kept apart from task status: one agent can hold a running task
/// and have more queued behind it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AgentStatus {
    Idle,
    Assigned,
    Running,
    Waiting,
    Completed,
    Failed,
    Paused,
    Review,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
#[error("invalid {kind} transition: {from} -> {to}")]
pub struct TransitionError {
    pub kind: &'static str,
    pub from: String,
    pub to: String,
}

impl SessionStatus {
    pub const ALL: [SessionStatus; 11] = [
        Self::Idle,
        Self::Planning,
        Self::AwaitingPlanApproval,
        Self::Executing,
        Self::Paused,
        Self::Integrating,
        Self::Verifying,
        Self::Completed,
        Self::Blocked,
        Self::Failed,
        Self::Cancelled,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Planning => "planning",
            Self::AwaitingPlanApproval => "awaiting_plan_approval",
            Self::Executing => "executing",
            Self::Paused => "paused",
            Self::Integrating => "integrating",
            Self::Verifying => "verifying",
            Self::Completed => "completed",
            Self::Blocked => "blocked",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|status| status.as_str() == value)
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Failed | Self::Cancelled)
    }

    fn next(self) -> &'static [SessionStatus] {
        use SessionStatus::*;
        match self {
            // A workflow run starts with its plan already drawn.
            Idle => &[Planning, Executing, Cancelled],
            Planning => &[AwaitingPlanApproval, Executing, Paused, Failed, Cancelled],
            AwaitingPlanApproval => &[Executing, Cancelled],
            // The finished work is checked as a whole before the run is completed.
            Executing => &[
                Paused,
                Integrating,
                Verifying,
                Completed,
                Blocked,
                Failed,
                Cancelled,
            ],
            // A paused run resumes where it stopped: planning again if it had no plan yet.
            Paused => &[Planning, Executing, Cancelled, Failed],
            Integrating => &[Verifying, Failed, Cancelled],
            // Something was still missing: the Orchestrator plans the rest.
            Verifying => &[Planning, Paused, Completed, Failed, Cancelled],
            Blocked => &[Executing, Cancelled, Failed],
            Completed | Failed | Cancelled => &[],
        }
    }

    pub fn can_become(self, to: SessionStatus) -> bool {
        self.next().contains(&to)
    }

    /// Whether "Retry" may reopen a finished run. Only its failed tasks run again.
    pub fn can_reopen(self) -> bool {
        self == Self::Failed
    }

    pub fn transition(self, to: SessionStatus) -> Result<SessionStatus, TransitionError> {
        if self.can_become(to) {
            Ok(to)
        } else {
            Err(TransitionError {
                kind: "session",
                from: self.as_str().into(),
                to: to.as_str().into(),
            })
        }
    }
}

impl TaskStatus {
    pub const ALL: [TaskStatus; 16] = [
        Self::Pending,
        Self::Planning,
        Self::Ready,
        Self::Assigned,
        Self::Running,
        Self::Verifying,
        Self::Reviewing,
        Self::ChangesRequested,
        Self::Retrying,
        Self::AwaitingApproval,
        Self::Completed,
        Self::Blocked,
        Self::Failed,
        Self::Skipped,
        Self::Interrupted,
        Self::Cancelled,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Planning => "planning",
            Self::Ready => "ready",
            Self::Assigned => "assigned",
            Self::Running => "running",
            Self::Verifying => "verifying",
            Self::Reviewing => "reviewing",
            Self::ChangesRequested => "changes_requested",
            Self::Retrying => "retrying",
            Self::AwaitingApproval => "awaiting_approval",
            Self::Completed => "completed",
            Self::Blocked => "blocked",
            Self::Failed => "failed",
            Self::Skipped => "skipped",
            Self::Interrupted => "interrupted",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|status| status.as_str() == value)
    }

    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Completed | Self::Failed | Self::Skipped | Self::Cancelled
        )
    }

    fn next(self) -> &'static [TaskStatus] {
        use TaskStatus::*;
        match self {
            Pending => &[Planning, Ready, Blocked, Skipped, Cancelled],
            Planning => &[Ready, Blocked, Failed, Cancelled],
            // A workflow skips the steps on the route its Decision did not take.
            // It fails before it starts when no agent can take it, or none may run its commands.
            Ready => &[Assigned, Blocked, Skipped, Failed, Cancelled],
            Assigned => &[Running, Blocked, Interrupted, Cancelled],
            Running => &[Verifying, ChangesRequested, Failed, Interrupted, Cancelled],
            Verifying => &[
                Reviewing,
                Completed,
                ChangesRequested,
                Failed,
                Interrupted,
                Cancelled,
            ],
            Reviewing => &[Completed, ChangesRequested, Failed, Interrupted, Cancelled],
            ChangesRequested => &[Retrying, Failed, Interrupted, Cancelled],
            Retrying => &[Assigned, Failed, Interrupted, Cancelled],
            AwaitingApproval => &[Running, Cancelled, Failed],
            Blocked => &[Ready, Skipped, Cancelled, Failed],
            // A task stopped by Pause, or by a crash, goes back to the queue.
            Interrupted => &[Ready, Cancelled, Failed],
            Completed | Failed | Skipped | Cancelled => &[],
        }
    }

    pub fn can_become(self, to: TaskStatus) -> bool {
        self.next().contains(&to)
    }

    /// Whether the user may send a finished task back to the queue with "Retry". Completed work is
    /// never re-run, and neither is a workflow step on the route its Decision did not take.
    pub fn can_reopen(self) -> bool {
        matches!(self, Self::Failed | Self::Cancelled)
    }

    /// Finished in a way that lets the tasks after it go on: done, or deliberately not needed.
    pub fn lets_others_start(self) -> bool {
        matches!(self, Self::Completed | Self::Skipped)
    }

    pub fn transition(self, to: TaskStatus) -> Result<TaskStatus, TransitionError> {
        if self.can_become(to) {
            Ok(to)
        } else {
            Err(TransitionError {
                kind: "task",
                from: self.as_str().into(),
                to: to.as_str().into(),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_round_trip_and_match_serde() {
        for status in TaskStatus::ALL {
            assert_eq!(TaskStatus::parse(status.as_str()), Some(status));
            assert_eq!(
                serde_json::to_string(&status).unwrap(),
                format!("\"{}\"", status.as_str())
            );
        }
        for status in SessionStatus::ALL {
            assert_eq!(SessionStatus::parse(status.as_str()), Some(status));
            assert_eq!(
                serde_json::to_string(&status).unwrap(),
                format!("\"{}\"", status.as_str())
            );
        }
    }

    #[test]
    fn terminal_states_never_move() {
        for from in TaskStatus::ALL
            .into_iter()
            .filter(|status| status.is_terminal())
        {
            assert!(TaskStatus::ALL.into_iter().all(|to| !from.can_become(to)));
        }
        for from in SessionStatus::ALL
            .into_iter()
            .filter(|status| status.is_terminal())
        {
            assert!(
                SessionStatus::ALL
                    .into_iter()
                    .all(|to| !from.can_become(to))
            );
        }
    }

    #[test]
    fn a_task_cannot_skip_straight_to_completed() {
        assert!(
            TaskStatus::Running
                .transition(TaskStatus::Completed)
                .is_err()
        );
        assert_eq!(
            TaskStatus::Interrupted.transition(TaskStatus::Ready),
            Ok(TaskStatus::Ready)
        );
        // Easy work is accepted after verification, without a reviewer.
        assert_eq!(
            TaskStatus::Verifying.transition(TaskStatus::Completed),
            Ok(TaskStatus::Completed)
        );
    }
}
