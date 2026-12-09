import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BUN } from "./helpers/bun";
import { testEnv } from "./helpers/env";

const PROJECT_ROOT = path.join(import.meta.dir, "..");
const PROFILES = ["all", "handoff", "implementer", "planner"];
const STEPS = [
  "create",
  "list",
  "claim",
  "update_1",
  "update_2",
  "submit_failed",
  "get_after_fail",
  "get_full_after_fail",
  "submit_passed",
  "verify",
  "get_after_pass",
  "get_full_after_pass",
  "review",
];
const TIMEOUT_MS = 180_000;

async function measure(args: string[]): Promise<{ code: number; out: string; err: string }> {
  // `bun run measure:tokens` is the documented entry point (PLAN §2.11, AC2).
  const proc = Bun.spawn([BUN, "run", "measure:tokens", ...args], {
    cwd: PROJECT_ROOT,
    env: testEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out, err };
}

interface Row {
  step: string;
  structuredChars: number;
  textChars: number;
  tokens: number;
}
interface Report {
  estimate: string;
  toolList: Record<string, { chars: number; tokens: number }>;
  lifecycles: { verbose: Row[]; quiet: Row[] };
}

describe("scripts/measure-tokens.ts", () => {
  test(
    "AC2: text output has a 4-row tool-list table and two 13-row lifecycle tables in step order",
    async () => {
      const r = await measure([]);
      expect(r.err).not.toContain("error");
      expect(r.code).toBe(0);
      expect(r.out).toContain("chars/4");

      const lines = r.out.split("\n");
      const first = (l: string): string => l.trim().split(/\s+/)[0] ?? "";
      const profileLines = lines.filter((l) => PROFILES.includes(first(l)));
      expect(profileLines.map(first)).toEqual(PROFILES);

      const stepLineIdx = lines
        .map((l, i) => ({ i, w: first(l) }))
        .filter((x) => STEPS.includes(x.w));
      expect(stepLineIdx.map((x) => x.w)).toEqual([...STEPS, ...STEPS]);

      const verboseAt = lines.findIndex((l) => /verbose/i.test(l));
      const quietAt = lines.findIndex((l) => /quiet/i.test(l));
      expect(verboseAt).toBeGreaterThanOrEqual(0);
      expect(verboseAt).toBeLessThan(stepLineIdx[0]?.i ?? -1);
      expect(quietAt).toBeGreaterThan(stepLineIdx[12]?.i ?? Infinity);
      expect(quietAt).toBeLessThan(stepLineIdx[13]?.i ?? -1);
    },
    TIMEOUT_MS,
  );

  test(
    "AC3: --json is valid, keys are in the pinned order, and two runs agree on keys/profiles/steps",
    async () => {
      const [r1, r2] = [await measure(["--json"]), await measure(["--json"])];
      for (const r of [r1, r2]) {
        expect(r.code).toBe(0);
        expect(r.out.trim().startsWith("{")).toBe(true);
      }
      const a = JSON.parse(r1.out) as Report;
      const b = JSON.parse(r2.out) as Report;

      expect(Object.keys(a)).toEqual(["estimate", "toolList", "lifecycles"]);
      expect(a.estimate).toBe("tokens = ceil(chars / 4)");
      expect(Object.keys(a.toolList)).toEqual(PROFILES);
      for (const p of PROFILES) {
        const t = a.toolList[p];
        expect(Object.keys(t ?? {})).toEqual(["chars", "tokens"]);
        expect(t?.tokens).toBe(Math.ceil((t?.chars ?? 0) / 4));
      }
      expect(Object.keys(a.lifecycles)).toEqual(["verbose", "quiet"]);
      for (const kind of ["verbose", "quiet"] as const) {
        expect(a.lifecycles[kind].map((x) => x.step)).toEqual(STEPS);
        for (const row of a.lifecycles[kind]) {
          expect(Object.keys(row)).toEqual(["step", "structuredChars", "textChars", "tokens"]);
          expect(row.tokens).toBe(Math.ceil(row.structuredChars / 4));
          expect(row.structuredChars).toBeGreaterThan(0);
          expect(row.textChars).toBeGreaterThan(0);
        }
      }

      expect(Object.keys(b)).toEqual(Object.keys(a));
      expect(Object.keys(b.toolList)).toEqual(Object.keys(a.toolList));
      for (const kind of ["verbose", "quiet"] as const) {
        expect(b.lifecycles[kind].map((x) => x.step)).toEqual(a.lifecycles[kind].map((x) => x.step));
      }
    },
    TIMEOUT_MS * 2,
  );

  test(
    "verbose lifecycle prints more check output than quiet (submit_failed is larger)",
    async () => {
      const r = await measure(["--json"]);
      expect(r.code).toBe(0);
      const rep = JSON.parse(r.out) as Report;
      const size = (kind: "verbose" | "quiet", step: string): number =>
        rep.lifecycles[kind].find((x) => x.step === step)?.structuredChars ?? 0;
      expect(size("verbose", "submit_failed")).toBeGreaterThan(size("quiet", "submit_failed"));
    },
    TIMEOUT_MS,
  );
});

describe("AC45b: measure script headers and temp dirs", () => {
  const leftovers = (): string[] =>
    fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("handproof-measure-"));

  test(
    "table headers contain chars/4, the tool-list header names neither verbose nor quiet, and no temp dir is left",
    async () => {
      const before = new Set(leftovers());
      const r = await measure([]);
      expect(r.code).toBe(0);
      const headers = r.out.split("\n").filter((l) => l.includes("chars/4"));
      // one tool-list header and one per lifecycle table
      expect(headers.length).toBeGreaterThanOrEqual(3);
      const toolHeader = headers.find((l) => /tool list/i.test(l));
      expect(toolHeader).toBeDefined();
      expect(toolHeader).not.toMatch(/verbose|quiet/i);
      expect(headers.filter((l) => /verbose/i.test(l))).toHaveLength(1);
      expect(headers.filter((l) => /quiet/i.test(l))).toHaveLength(1);
      expect(headers.some((l) => /Lifecycle, verbose checks \(structured content characters; tokens = chars\/4, rounded up\)/.test(l))).toBe(true);
      expect(headers.some((l) => /Lifecycle, quiet checks \(structured content characters; tokens = chars\/4, rounded up\)/.test(l))).toBe(true);
      expect(headers.some((l) => l.includes("(characters; tokens = chars/4, rounded up)"))).toBe(true);
      // handproof-measure-* and handproof-measure-flags-* directories are removed at exit
      expect(leftovers().filter((n) => !before.has(n))).toEqual([]);
    },
    TIMEOUT_MS,
  );

  test(
    "--json run leaves no temp dir either, and every lifecycle row has textChars = structuredChars (AC45)",
    async () => {
      const before = new Set(leftovers());
      const r = await measure(["--json"]);
      expect(r.code).toBe(0);
      const rep = JSON.parse(r.out) as Report;
      expect(leftovers().filter((n) => !before.has(n))).toEqual([]);
      for (const kind of ["verbose", "quiet"] as const) {
        for (const row of rep.lifecycles[kind]) expect(row.textChars).toBe(row.structuredChars);
      }
    },
    TIMEOUT_MS,
  );
});
