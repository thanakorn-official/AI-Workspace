import { describe, expect, it, vi } from "vitest";
import { dictionariesForTest, messageKeys, setLanguage } from "./index";
import { rustText } from "./rust-text";

describe("messages from Rust", () => {
  it("are put in the window's words, with names and nested errors filled in", () => {
    expect(rustText("Attempt 2 of 3")).toBe("Attempt 2 of 3");
    expect(rustText("Codex has reached its usage limit; no API billing is used")).toBe("Codex has reached its usage limit; no API billing is used");
    expect(rustText("Planning failed: Claude Code is not installed")).toBe("Planning failed: Claude Code is not installed");
    expect(rustText("Moving to Codex")).toBe("Moving to Codex");
    expect(rustText("Another task changed the same files first (a.txt); trying again on the new version")).toBe("Another task changed the same files first (a.txt); trying again on the new version");
    expect(rustText("up to 8 accounts per CLI")).toBe("Up to 8 accounts per CLI.");
    expect(rustText("invalid agent: agent name must not be empty")).toBe("The agent's name cannot be empty.");
    expect(rustText("Needs task 't1', which did not finish")).toBe("Needs task “t1”, which did not finish");
  });

  it("say in Thai what a task is doing and why a check did not pass", () => {
    vi.stubGlobal("localStorage", { setItem: () => undefined });
    vi.stubGlobal("document", { documentElement: {} });
    setLanguage("th");
    try {
      for (const message of [
        "Check failed: the file 'client.html' does not exist",
        "Check failed: the file 'a.txt' could not be read",
        "Check failed: 'style.css' does not contain \"body\"",
        "Check failed: the task changed no files",
        "Under review",
        "Paused",
        "NOAH could not finish the undo. Try again.",
        "Attempt 1 of 3 · This agent cannot run commands: turn on Run commands in its tools",
        "This task needs to run commands, but “Let agents run commands” is off for this run. Turn it on, then retry.",
        "This task needs to run commands, but none of the agents for this run has “Run commands” in its tools. Turn it on for one on the Agents page, then retry.",
        "NOAH's own work stopped: task 7 panicked",
      ]) expect(rustText(message)).toMatch(/^[\u0E00-\u0E7F]/);
      expect(rustText("Check failed: 'style.css' does not contain \"body\"")).toContain("style.css");
    } finally {
      setLanguage("en");
      vi.unstubAllGlobals();
    }
  });

  it("say in Thai what Git, the accounts, the teams and the backups could not do", () => {
    vi.stubGlobal("localStorage", { setItem: () => undefined });
    vi.stubGlobal("document", { documentElement: {} });
    setLanguage("th");
    try {
      for (const message of [
        "Runs need Git, and AI Workspace could not use it: Git was not found. Install Git for Windows, then try again.. Install Git for Windows and restart AI Workspace.",
        "The local store is unavailable. Restart AI Workspace.",
        "Try again.",
        "The project could not be read.",
        "This link does not lead to a web page.",
        "The link could not be opened: access denied",
        "The folder could not be moved to the Recycle Bin: access denied",
        "The file manager could not be opened: access denied",
        "Choose at least one team for this run.",
        "The team 'web' is not available.",
        "A project name is at most 80 characters.",
        "The backup path is not valid text.",
        "A backup cannot replace AI Workspace's own database.",
        "This file is not an AI Workspace backup.",
        "The backup is damaged: row 3 missing from index",
        "This backup was made by a newer AI Workspace. Update AI Workspace first.",
        "The token history could not be read: access denied",
        "No NOAH 1.x database was found.",
        "No NOAH 1.x settings file was found.",
        "The NOAH 1.x settings file could not be read and was skipped.",
        "Chats saved in NOAH 1.x are not imported yet.",
        "Planning",
      ]) expect(rustText(message)).toMatch(/^[\u0E00-\u0E7F]/);
      for (const message of [
        "Claude Code is signed in with something other than a Claude subscription.",
        "Codex is signed in with an API key, not a ChatGPT account.",
        "Codex is not signed in.",
        "Codex did not answer account/read.",
        "Claude Code could not read plan usage.",
        "Antigravity could not read its quota.",
        "Antigravity could not list its models.",
      ]) expect(rustText(message)).toMatch(/[\u0E00-\u0E7F]/);
    } finally {
      setLanguage("en");
      vi.unstubAllGlobals();
    }
  });

  it("leave a message they do not know as it is", () => {
    expect(rustText("database error: disk I/O error")).toBe("database error: disk I/O error");
    expect(rustText("")).toBe("");
  });

  it("have Thai words with the same blanks as the English", () => {
    const blanks = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
    const keys = messageKeys.filter((key) => key.startsWith("rust."));
    expect(keys.length).toBeGreaterThan(60);
    for (const key of keys) expect(blanks(dictionariesForTest.th[key])).toEqual(blanks(dictionariesForTest.en[key]));
  });
});
