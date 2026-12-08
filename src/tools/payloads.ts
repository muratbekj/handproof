import { renderBrief } from "../render/markdown.ts";
import { workRules } from "../render/work.ts";
import type { Handoff } from "../schema/handoff.ts";
import { toSummary } from "../service/handoffs.ts";
import type { HandoffEvent } from "../store/repo.ts";
import type { Verification } from "../verify/verify.ts";

/** Response builders shared by the tools and `handproof stats`, so measured sizes match real responses. */

export function getPayload(h: Handoff, events: HandoffEvent[]): Record<string, unknown> {
  return { handoff: h, events, markdown: renderBrief(h, events) };
}

/** The markdown is the brief plus the working rules and the exact submit call, for clients without prompt support. */
export function claimPayload(h: Handoff, events: HandoffEvent[], leaseMinutes: number): Record<string, unknown> {
  return { handoff: h, markdown: `${renderBrief(h, events)}\n\n${workRules(h, leaseMinutes)}` };
}

export function submitPayload(h: Handoff, v: Verification): Record<string, unknown> {
  return { handoff: toSummary(h), verification: v };
}

export function verifyPayload(v: Verification): Record<string, unknown> {
  return { verification: v };
}
