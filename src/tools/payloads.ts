import { renderBrief } from "../render/markdown.ts";
import { workRules } from "../render/work.ts";
import type { Handoff } from "../schema/handoff.ts";
import { toSummary } from "../service/handoffs.ts";
import type { HandoffEvent } from "../store/repo.ts";
import type { Verification } from "../verify/verify.ts";

/**
 * Response builders shared by the tools and `handproof stats`, so measured sizes match real responses.
 * The `detail` parameter of submit and verify is part of the final signature; it has no effect until step 6.
 */
export type GetDetail = "brief" | "full";
export type VerifyDetail = "summary" | "full";

/** brief (default): { id, status, markdown }. full: { handoff, events, markdown }, the 0.2.0 shape. */
export function getPayload(h: Handoff, events: HandoffEvent[], detail: GetDetail = "brief"): Record<string, unknown> {
  const markdown = renderBrief(h, events);
  return detail === "full" ? { handoff: h, events, markdown } : { id: h.id, status: h.status, markdown };
}

/** The markdown is the brief plus the working rules and the exact submit call, for clients without prompt support. */
export function claimPayload(h: Handoff, events: HandoffEvent[], leaseMinutes: number): Record<string, unknown> {
  return { handoff: h, markdown: `${renderBrief(h, events)}\n\n${workRules(h, leaseMinutes)}` };
}

export function submitPayload(h: Handoff, v: Verification, _detail?: VerifyDetail): Record<string, unknown> {
  return { handoff: toSummary(h), verification: v };
}

export function verifyPayload(v: Verification, _detail?: VerifyDetail): Record<string, unknown> {
  return { verification: v };
}
