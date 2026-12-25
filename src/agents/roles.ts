import { t, type MessageKey } from "../i18n";

/** Roles offered when an agent is set up. The Orchestrator matches the role of a task to an agent; any text also works. */
export const ROLES = ["developer", "frontend-developer", "backend-developer", "fullstack-developer", "mobile-developer", "game-developer", "embedded-developer", "devops-engineer", "cloud-engineer", "site-reliability-engineer", "database-administrator", "data-engineer", "data-analyst", "data-scientist", "ml-engineer", "business-analyst", "financial-analyst", "product-manager", "project-manager", "scrum-master", "software-architect", "security-engineer", "penetration-tester", "qa-engineer", "test-automation-engineer", "code-reviewer", "debugger", "performance-engineer", "accessibility-specialist", "designer", "ui-designer", "ux-designer", "graphic-designer", "motion-designer", "illustrator", "video-editor", "audio-producer", "copywriter", "content-writer", "editor", "technical-writer", "translator", "localization-specialist", "seo-specialist", "marketing-specialist", "social-media-manager", "sales-specialist", "customer-support", "researcher", "strategist", "accountant", "legal-advisor", "compliance-officer", "teacher", "operations-manager", "hr-specialist", "planner", "coordinator", "generalist"] as const;

/** Every listed role has a `role.<name>` entry in both languages; the type check covers the list. */
export function roleKey(value: string): MessageKey {
  return `role.${value}` as MessageKey;
}

/** The name of a role: the translated name of a listed one, otherwise what was typed. */
export function roleLabel(value: string): string {
  return (ROLES as readonly string[]).includes(value) ? t(roleKey(value)) : value;
}
