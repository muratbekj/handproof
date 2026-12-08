import { renderBrief } from "../render/markdown.ts";
import { workRules } from "../render/work.ts";
import type { Handoff } from "../schema/handoff.ts";
import { toSummary } from "../service/handoffs.ts";
import type { HandoffEvent } from "../store/repo.ts";
import type { Verification } from "../verify/verify.ts";

/**
 * Response builders shared by the tools and `handproof stats`, so measured sizes match real responses.
 * The `detail` parameters are part of the final signatures; until the shapes change they have no effect.
 */
export type GetDetail = "brief" | "full";
export type VerifyDetail = "summary" | "full";

export function getPayload(h: Handoff, events: HandoffEvent[], _detail?: GetDetail): Record<string, unknown> {
  return { handoff: h, events, markdown: renderBrief(h, events) };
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
