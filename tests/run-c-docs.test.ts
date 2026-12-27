import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { workRules } from "../src/render/work";
import { BUN } from "./helpers/bun";
import { fixtureHandoff } from "./helpers/handoffFixtures";
import { openRig, type Rig } from "./helpers/runB";

const ROOT = path.join(import.meta.dir, "..");
const README = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
const lines = README.split("\n");

function section(title: string): string {
  const start = lines.findIndex((l) => /^#{2,3} /.test(l) && l.replace(/^#+ /, "") === title);
  if (start < 0) return "";
  const level = (lines[start] ?? "").match(/^#+/)?.[0].length ?? 2;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = (lines[i] ?? "").match(/^(#+) /);
    if (m && (m[1]?.length ?? 9) <= level) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}
const row = (first: string): string => lines.find((l) => l.startsWith(`| ${first} |`)) ?? "";

let rigs: Rig[] = [];
afterEach(async () => {
  for (const r of rigs) await r.close();
  rigs = [];
});

describe("AC57: scope.ts is untouched since 0.2.0", () => {
  test("git diff 000087a -- src/verify/scope.ts is empty", () => {
    const r = Bun.spawnSync(["git", "diff", "000087a", "--", "src/verify/scope.ts"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
    expect(r.stderr.toString()).toBe("");
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toBe("");
  });
});

describe("AC62: README documents run C", () => {
  test("handoff_create row: lines and the size warnings", () => {
    const r = row("`handoff_create`");
    expect(r).toContain("lines");
    expect(r.toLowerCase()).toContain("warning");
  });

  test("handoff_submit row names next_step and open_questions with their limits", () => {
    const r = row("`handoff_submit`");
    expect(r).toContain("next_step");
    expect(r).toContain("open_questions");
    expect(r).toContain("300");
    expect(r).toContain("200");
  });

  test("handoff_review row says reject records commits and the file count", () => {
    const r = row("`handoff_review`").toLowerCase();
    expect(r).toContain("reject");
    expect(r).toContain("commit");
    expect(r).toContain("file");
  });

  test("brief order, files-changed block and tried suffix are described", () => {
    expect(README).toContain("Files changed");
    expect(README).toMatch(/commits: .*files changed: /);
    const how = section("How it works");
    expect(how.indexOf("Verification")).toBeGreaterThan(-1);
    expect(how.toLowerCase().indexOf("verification")).toBeLessThan(how.toLowerCase().indexOf("decisions", how.toLowerCase().indexOf("verification")));
    expect(how).toContain("next step");
    expect(how).toContain("open questions");
  });

  test("briefCharWarn row sits next to leaseMinutes (positive integer, 8000, never blocks)", () => {
    const i = lines.findIndex((l) => l.startsWith("| `leaseMinutes` |"));
    const j = lines.findIndex((l) => l.startsWith("| `briefCharWarn` |"));
    expect(i).toBeGreaterThan(-1);
    expect(j).toBeGreaterThan(-1);
    expect(Math.abs(i - j)).toBeLessThanOrEqual(2);
    const r = lines[j] ?? "";
    expect(r).toContain("8000");
    expect(r.toLowerCase()).toContain("positive integer");
    expect(r.toLowerCase()).toContain("never blocks");
  });

  test("Upgrading from 0.2 has a bullet for the brief order and the new optional fields", () => {
    const up = section("Upgrading from 0.2");
    expect(up).toContain("next_step");
    expect(up).toContain("open_questions");
    expect(up).toContain("lines");
    expect(up.toLowerCase()).toContain("brief");
  });
});

describe("AC66: HANDPROOF_TOOLS row describes all as 14 tools", () => {
  const r = lines.find((l) => l.startsWith("| `HANDPROOF_TOOLS`")) ?? "";
  test("names 14 = 10 handoff + 4 task tools, without 'when tasks are available'", () => {
    expect(r).not.toBe("");
    expect(r).toContain("14");
    expect(r).toMatch(/10 handoff tools/);
    expect(r).toMatch(/4 task tools/);
    expect(r.toLowerCase()).not.toContain("when tasks are available");
  });
});

describe("AC65: workRules is unchanged from 826202a", () => {
  test("exact text for a fixture handoff", () => {
    const h = fixtureHandoff({
      id: "h_01JC0000000000000000000065",
      acceptance: [
        { id: "ac1", description: "a", check: "test" },
        { id: "ac2", description: "b" },
      ],
    });
    expect(workRules(h, 30)).toBe(
      "## How to work\n- Stay inside `scope.allowed`; never touch `scope.forbidden`. Files outside scope fail verification.\n- Call `handoff_update` with a short progress note at least every 15 minutes, or the lease (30 min) lapses and the handoff reopens.\n- Before submitting, run the named checks locally (`test`; commands are in `.handproof/config.json`).\n- If verification returns `changes_requested`, fix what it reports and submit again.\n- When done, commit your work and make this call with real values, one `criteria` entry per acceptance item:\n\n```json\nhandoff_submit {\"id\":\"h_01JC0000000000000000000065\",\"summary\":\"<what you changed and why>\",\"commits\":[\"<sha>\"],\"criteria\":[{\"id\":\"ac1\",\"met\":true,\"note\":\"<how you know>\"},{\"id\":\"ac2\",\"met\":true,\"note\":\"<how you know>\"}]}\n```",
    );
  });

  test("the claim's submit template does not mention next_step or open_questions (Decide #2)", () => {
    const h = fixtureHandoff({ acceptance: [{ id: "ac1", description: "a" }] });
    const t = workRules(h, 30);
    expect(t).not.toContain("next_step");
    expect(t).not.toContain("open_questions");
  });
});

type Props = Record<string, { description?: string; properties?: Props; items?: { properties?: Props } }>;

describe("AC64: tool-list strings and properties", () => {
  async function tools(): Promise<Map<string, { description?: string; inputSchema: { properties?: Props; required?: string[] } }>> {
    const r = await openRig();
    rigs.push(r);
    return new Map((await r.planner.listTools()).tools.map((t) => [t.name, t as never]));
  }

  test("descriptions of submit and verify, character for character", async () => {
    const t = await tools();
    expect(t.get("handoff_submit")?.description).toBe(
      "Submit your work on a handoff you hold. Runs the checks and a scope diff (may take minutes); the handoff ends verified or changes_requested. Full check logs are at logPath.",
    );
    expect(t.get("handoff_verify")?.description).toBe(
      "Re-run a handoff's checks and scope diff without changing its status (claimant, creator or human); may take minutes.",
    );
  });

  test("submit properties: commits, criteria[].id, next_step, open_questions", async () => {
    const p = (await tools()).get("handoff_submit")?.inputSchema.properties ?? {};
    expect(Object.keys(p).sort()).toEqual(["commits", "criteria", "detail", "id", "next_step", "open_questions", "summary"]);
    expect(p.commits?.description).toBe("Commit shas");
    expect(p.criteria?.items?.properties?.id).toBeDefined();
    expect(p.criteria?.items?.properties?.id?.description).toBeUndefined();
    expect(p.next_step).toBeDefined();
    expect(p.next_step?.description).toBeUndefined();
    expect(p.open_questions).toBeDefined();
    expect(p.open_questions?.description).toBeUndefined();
  });

  test("submit 'detail' sentence lives only on the property", async () => {
    const t = await tools();
    expect(t.get("handoff_submit")?.description).not.toContain("detail");
    expect(t.get("handoff_verify")?.description).not.toContain("detail");
    const detail = (t.get("handoff_submit")?.inputSchema.properties ?? {}).detail?.description ?? "";
    expect(detail).toContain("full");
  });

  test("create: top-level properties unchanged, task description, files items gain lines", async () => {
    const p = (await tools()).get("handoff_create")?.inputSchema.properties ?? {};
    expect(Object.keys(p).sort()).toEqual(
      ["acceptance", "constraints", "context", "goal", "kind", "priority", "scope", "task", "title", "to"].sort(),
    );
    expect(p.task?.description).toBe("Linked task id");
    const fileProps = p.context?.properties?.files?.items?.properties ?? {};
    expect(Object.keys(fileProps).sort()).toEqual(["lines", "path", "why"]);
    expect(fileProps.lines?.description).toBe("Line range, e.g. 120-180");
  });
});

describe("misc: no stray run C leftovers", () => {
  test("scripts/measure-tokens.ts still runs --json with the §2.11 keys (smoke)", () => {
    const r = Bun.spawnSync([BUN, path.join(ROOT, "scripts/measure-tokens.ts"), "--json"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(0);
    const j = JSON.parse(r.stdout.toString()) as {
      toolList: Record<string, { chars: number }>;
      lifecycles: Record<string, { step: string; structuredChars: number; textChars: number }[]>;
    };
    expect(Object.keys(j)).toEqual(["estimate", "toolList", "lifecycles"]);
    for (const rows of Object.values(j.lifecycles)) for (const x of rows) expect(x.textChars).toBe(x.structuredChars);
    // Issue #38 resume view: all <= 9,895, implementer <= 4,892 (MJ, §10.3 limits).
    expect(j.toolList.all?.chars).toBeLessThanOrEqual(9895);
    expect(j.toolList.implementer?.chars).toBeLessThanOrEqual(4892);
  }, 120_000);
});
