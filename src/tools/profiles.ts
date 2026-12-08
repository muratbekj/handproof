/** Tool profiles for HANDPROOF_TOOLS. Profiles save tokens; they are not access control. */
export const TOOL_PROFILES = ["all", "handoff", "implementer", "planner"] as const;
export type ToolProfile = (typeof TOOL_PROFILES)[number];

/** In registration order. */
export const HANDOFF_TOOLS: readonly string[] = [
  "handoff_create",
  "handoff_list",
  "handoff_get",
  "handoff_claim",
  "handoff_update",
  "handoff_release",
  "handoff_cancel",
  "handoff_submit",
  "handoff_verify",
  "handoff_review",
];

export const TASK_TOOLS: readonly string[] = ["task_create", "task_transition", "task_get", "task_list"];

const IMPLEMENTER_TOOLS = new Set([
  "handoff_claim",
  "handoff_update",
  "handoff_release",
  "handoff_submit",
  "handoff_verify",
  "handoff_get",
  "handoff_list",
]);
const PLANNER_TOOLS = new Set([
  "handoff_create",
  "handoff_list",
  "handoff_get",
  "handoff_cancel",
  "handoff_review",
  "handoff_verify",
]);

/** Tool names registered for a profile, in registration order; "all" includes TASK_TOOLS only when hasTasks. */
export function toolsFor(profile: ToolProfile, hasTasks: boolean): string[] {
  switch (profile) {
    case "handoff":
      return [...HANDOFF_TOOLS];
    case "implementer":
      return HANDOFF_TOOLS.filter((n) => IMPLEMENTER_TOOLS.has(n));
    case "planner":
      return HANDOFF_TOOLS.filter((n) => PLANNER_TOOLS.has(n));
    case "all":
      return hasTasks ? [...HANDOFF_TOOLS, ...TASK_TOOLS] : [...HANDOFF_TOOLS];
  }
}
