import type { Verification } from "./verify.ts";

/** How much of a failed check's output a response (and the stored event) keeps. */
export const RESPONSE_TAIL_CHARS = 1500;

/** Marker prepended when a failed check's tail is cut. */
export function tailCutMarker(tailChars: number): string {
  return `[handproof] last ${tailChars} characters shown; full output in logPath\n`;
}

function cutTail(tail: string, tailChars: number): string {
  if (tail.length <= tailChars) return tail;
  let kept = tail.slice(-tailChars);
  // Don't start on half of a surrogate pair.
  const first = kept.charCodeAt(0);
  if (first >= 0xdc00 && first <= 0xdfff) kept = kept.slice(1);
  return tailCutMarker(tailChars) + kept;
}

/**
 * The summary form of a verification: passed checks lose their output tail (the log file keeps it),
 * failed checks keep the last `tailChars` characters behind a marker. Everything else is unchanged.
 * Pure; never mutates `v`.
 */
export function trimVerification(v: Verification, opts?: { tailChars?: number }): Verification {
  const tailChars = opts?.tailChars ?? RESPONSE_TAIL_CHARS;
  return {
    ...v,
    checks: v.checks.map((c) => ({ ...c, outputTail: c.passed ? "" : cutTail(c.outputTail, tailChars) })),
  };
}
