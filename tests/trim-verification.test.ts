import { describe, expect, test } from "bun:test";
import { RESPONSE_TAIL_CHARS, tailCutMarker, trimVerification } from "../src/verify/trim";
import type { CheckResult } from "../src/verify/checks";
import type { Verification } from "../src/verify/verify";

function check(over: Partial<CheckResult>): CheckResult {
  return {
    name: "c",
    passed: true,
    exitCode: 0,
    signal: null,
    timedOut: false,
    truncated: false,
    durationMs: 12,
    logPath: ".handproof/runs/h_x/c.log",
    outputTail: "",
    ...over,
  };
}

function verification(checks: CheckResult[]): Verification {
  return {
    at: "2026-12-08T10:00:00.000Z",
    by: "cursor-impl",
    passed: checks.every((c) => c.passed),
    checks,
    scope: {
      base: "000087a35f3c18aa2065628e36bd1ff195b77000",
      usedMergeBase: false,
      files: ["src/a.ts"],
      ignored: [],
      violations: [{ path: "x.ts", rule: "outside src/**" }],
    },
    criteria: [{ id: "ac1", met: true, source: "check", note: "n" } as Verification["criteria"][number]],
  };
}

/** A tail whose characters are all distinct enough to tell slices apart. */
function tail(n: number): string {
  return Array.from({ length: n }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
}

describe("trimVerification (AC19)", () => {
  test("constants match the plan", () => {
    expect(RESPONSE_TAIL_CHARS).toBe(1500);
    expect(tailCutMarker(1500)).toBe("[handproof] last 1500 characters shown; full output in logPath\n");
  });

  test("passed check: tail emptied, logPath and the rest unchanged", () => {
    const v = verification([check({ outputTail: tail(4096) })]);
    const t = trimVerification(v);
    expect(t.checks[0]?.outputTail).toBe("");
    expect(t.checks[0]).toEqual({ ...v.checks[0], outputTail: "" } as CheckResult);
    expect(t.checks[0]?.logPath).toBe(".handproof/runs/h_x/c.log");
  });

  test("failed check with a 4096-char tail: marker + last 1500 chars", () => {
    const long = tail(4096);
    const t = trimVerification(verification([check({ passed: false, exitCode: 1, outputTail: long })]));
    expect(t.checks[0]?.outputTail).toBe(tailCutMarker(1500) + long.slice(-1500));
    expect(t.checks[0]?.passed).toBe(false);
    expect(t.checks[0]?.exitCode).toBe(1);
  });

  test("failed check with exactly 1500 chars is unchanged; 1501 is cut", () => {
    const exact = tail(1500);
    expect(
      trimVerification(verification([check({ passed: false, outputTail: exact })])).checks[0]?.outputTail,
    ).toBe(exact);
    const over = tail(1501);
    expect(
      trimVerification(verification([check({ passed: false, outputTail: over })])).checks[0]?.outputTail,
    ).toBe(tailCutMarker(1500) + over.slice(-1500));
  });

  test("timed-out check is treated like a failed one", () => {
    const long = tail(3000);
    const t = trimVerification(
      verification([check({ passed: false, timedOut: true, exitCode: null, signal: "SIGKILL", outputTail: long })]),
    );
    expect(t.checks[0]?.outputTail).toBe(tailCutMarker(1500) + long.slice(-1500));
    expect(t.checks[0]?.timedOut).toBe(true);
  });

  test("unknown_check (no logPath, short text) is unchanged", () => {
    const c = check({
      passed: false,
      exitCode: null,
      logPath: null,
      error: "unknown_check",
      outputTail: "no check named 'zzz' in .handproof/config.json",
    });
    const t = trimVerification(verification([c]));
    expect(t.checks[0]).toEqual(c);
  });

  test("tailChars option is honored", () => {
    const long = tail(100);
    const t = trimVerification(verification([check({ passed: false, outputTail: long })]), { tailChars: 10 });
    expect(t.checks[0]?.outputTail).toBe(tailCutMarker(10) + long.slice(-10));
    expect(t.checks[0]?.outputTail.startsWith("[handproof] last 10 characters shown")).toBe(true);
  });

  test("does not start a cut tail with a lone low surrogate", () => {
    // 2000 astral chars = 4000 UTF-16 units, plus "y": 4001 units; the last 1500 start at index 2501,
    // which is the low half of a pair, so exactly that one unit is dropped.
    const emoji = "\u{1F600}".repeat(2000);
    const odd = `${emoji}y`;
    const t = trimVerification(verification([check({ passed: false, outputTail: odd })]));
    const out = t.checks[0]?.outputTail ?? "";
    const body = out.slice(tailCutMarker(1500).length);
    expect(out.startsWith(tailCutMarker(1500))).toBe(true);
    const first = body.charCodeAt(0);
    expect(first >= 0xdc00 && first <= 0xdfff).toBe(false);
    expect(body.length).toBe(1499);
  });

  test("never mutates its input", () => {
    const v = verification([
      check({ name: "p", outputTail: tail(4096) }),
      check({ name: "f", passed: false, outputTail: tail(4096) }),
    ]);
    const snapshot = structuredClone(v);
    const t = trimVerification(v);
    expect(v).toEqual(snapshot);
    expect(t).not.toBe(v);
    expect(t.checks).not.toBe(v.checks);
  });

  test("everything except output tails is deep-equal", () => {
    const v = verification([
      check({ name: "p", outputTail: tail(4096) }),
      check({ name: "f", passed: false, outputTail: tail(4096) }),
    ]);
    const t = trimVerification(v);
    expect(t.passed).toBe(v.passed);
    expect(t.at).toBe(v.at);
    expect(t.by).toBe(v.by);
    expect(t.scope).toEqual(v.scope);
    expect(t.criteria).toEqual(v.criteria);
    expect(t.checks.map((c) => ({ ...c, outputTail: "" }))).toEqual(v.checks.map((c) => ({ ...c, outputTail: "" })));
  });
});
