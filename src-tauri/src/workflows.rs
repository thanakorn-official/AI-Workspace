//! Workflows on the Agents page: saved per project, checked before every save and every run.

use crate::{AppState, CommandResult, fail, lock};
use noah_core::workflow::{self, WorkflowDefinition, WorkflowIssue};

/// Problems with a workflow, for the editor. Empty means it can run.
#[tauri::command]
pub fn check_workflow(workflow: WorkflowDefinition) -> Vec<WorkflowIssue> {
    workflow::issues(&workflow)
}

#[tauri::command(async)]
pub fn list_workflows(
    state: tauri::State<'_, AppState>,
    project: String,
) -> CommandResult<Vec<WorkflowDefinition>> {
    Ok(lock(&state)?.workflows(&project)?)
}

/// Saves a workflow even while it still has problems (so drawing can continue later) and returns
/// them. Only a workflow without problems can run.
#[tauri::command]
pub fn save_workflow(
    state: tauri::State<'_, AppState>,
    project: String,
    workflow: WorkflowDefinition,
) -> CommandResult<Vec<WorkflowIssue>> {
    let issues = workflow::issues(&workflow);
    if workflow.nodes.len() > 100 || workflow.edges.len() > 200 {
        return fail("A workflow has at most 100 steps and 200 connections.");
    }
    lock(&state)?.save_workflow(&project, &workflow)?;
    Ok(issues)
}

#[tauri::command]
pub fn delete_workflow(
    state: tauri::State<'_, AppState>,
    project: String,
    id: String,
) -> CommandResult<()> {
    Ok(lock(&state)?.delete_workflow(&project, &id)?)
}
