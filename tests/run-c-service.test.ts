import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { renderBrief } from "../src/render/markdown";
import type { Handoff } from "../src/schema/handoff";
import type { Verification } from "../src/verify/verify";
import { verifyHandoff } from "../src/verify/verify";
import { BUN } from "./helpers/bun";
import { fixtureHandoff } from "./helpers/handoffFixtures";
import { criteriaFor, implementHandoffInput, initPhase2Repo } from "./helpers/phase2Setup";
import { call, createVia, openRig, type Body, type Rig } from "./helpers/runB";
import { AGENTS } from "./helpers/serviceSetup";
import { testEnv } from "./helpers/env";
import { tmpRepo } from "./helpers/tmpRepo";

const SUMMARY = "Added the auth ok marker under src/auth, inside the allowed scope.";
const AWS = "AKIAIOSFODNN7EXAMPLE";

let rigs: Rig[] = [];
afterEach(async () => {
  for (const r of rigs) await r.close();
  rigs = [];
});

async function rig(): Promise<Rig> {
  const r = await openRig();
  rigs.push(r);
  return r;
}

function writeOk(r: Rig): void {
  fs.mkdirSync(path.join(r.repo.dir, "src", "auth"), { recursive: true });
  fs.writeFileSync(path.join(r.repo.dir, "src", "auth", "ok.txt"), "ok\n");
}

async function createClaimed(r: Rig): Promise<string> {
  const id = await createVia(r.planner, implementHandoffInput());
  const c = await call(r.worker, "handoff_claim", { id });
  expect(c.isError).toBe(false);
  return id;
}

const submitArgs = (id: string, extra: Body = {}): Body => ({
  id,
  summary: SUMMARY,
  criteria: criteriaFor(["ac1"]),
  ...extra,
});

async function full(r: Rig, id: string): Promise<{ handoff: Handoff; events: { type: string; data: Record<string, unknown> }[] }> {
  const g = await call(r.planner, "handoff_get", { id, detail: "full" });
  return g.body as unknown as { handoff: Handoff; events: { type: string; data: Record<string, unknown> }[] };
}

function paths(issues: unknown): string[] {
  return (issues as { path: string }[]).map((i) => i.path);
}

describe("AC48: scope.stats on a submit", () => {
  test("failed then passed submit: stats in the response and in the stored event", async () => {
    const r = await rig();
    const id = await createClaimed(r);
    const first = await call(r.worker, "handoff_submit", submitArgs(id));
    const v1 = first.body.verification as Verification;
    expect(v1.passed).toBe(false);
    expect(v1.scope.base).not.toBeNull();
    expect(Array.isArray(v1.scope.stats)).toBe(true);
    expect(v1.scope.stats).toEqual([]);

    writeOk(r);
    const second = await call(r.worker, "handoff_submit", submitArgs(id));
    const v2 = second.body.verification as Verification;
    expect(v2.passed).toBe(true);
    expect(v2.scope.files).toEqual(["src/auth/ok.txt"]);
    expect(v2.scope.stats).toEqual([{ path: "src/auth/ok.txt", added: 1, removed: 0 }]);

    const { events } = await full(r, id);
    const stored = events.filter((e) => e.type === "verified" || e.type === "changes_requested");
    expect(stored.map((e) => e.type)).toEqual(["changes_requested", "verified"]);
    expect((stored[1]?.data.verification as Verification).scope.stats).toEqual(v2.scope.stats);
    expect(Array.isArray((stored[0]?.data.verification as Verification).scope.stats)).toBe(true);
  });

  test("handoff_verify (default and full) also carries stats", async () => {
    const r = await rig();
    const id = await createClaimed(r);
    writeOk(r);
    await call(r.worker, "handoff_submit", submitArgs(id));
    for (const detail of ["summary", "full"]) {
      const v = (await call(r.worker, "handoff_verify", { id, detail })).body.verification as Verification;
      expect(v.scope.stats).toEqual([{ path: "src/auth/ok.txt", added: 1, removed: 0 }]);
    }
  });

  test("scope.error set (base unusable) → no stats key", async () => {
    const repo = tmpRepo();
    try {
      const p = initPhase2Repo(repo);
      const h = fixtureHandoff({
        repo: { root: repo.dir, branch: "no-such-branch", baseCommit: "0123456789abcdef0123456789abcdef01234567", preexisting: [] },
        acceptance: [{ id: "ac1", description: "x" }],
      });
      const v = await verifyHandoff(h, { paths: p, now: () => new Date(), by: "tester" });
      expect(v.scope.error).toBeDefined();
      expect(v.scope.base).toBeNull();
      expect(Object.hasOwn(v.scope, "stats")).toBe(false);
    } finally {
      repo.cleanup();
    }
  });
});

describe("AC47: a failing diffStats leaves scope.stats absent and verification completes", () => {
  test("subprocess with src/verify/stats mocked to throw", async () => {
    const repo = tmpRepo();
    try {
      initPhase2Repo(repo);
      const proc = Bun.spawn(
        [BUN, "--preload", path.join(import.meta.dir, "preload/stats-throws.ts"), path.join(import.meta.dir, "helpers/verifyStatsThrowWorker.ts"), repo.dir],
        { stdout: "pipe", stderr: "pipe", env: testEnv() },
      );
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      if (code !== 0) throw new Error(`worker exited ${String(code)}: ${err}`);
      const report = JSON.parse(out) as { passed: boolean; hasStats: boolean; files: string[]; base: string | null; status: string };
      expect(report.status).toBe("verified");
      expect(report.passed).toBe(true);
      expect(report.base).not.toBeNull();
      expect(report.files).toEqual(["src/auth/ok.txt"]);
      expect(report.hasStats).toBe(false);
    } finally {
      repo.cleanup();
    }
  });
});

describe("AC50: reject keeps the attempt", () => {
  const sha = (n: number): string => n.toString(16).padStart(7, "0") + "f".repeat(33);

  async function toVerified(r: Rig, commits?: string[]): Promise<string> {
    const id = await createClaimed(r);
    writeOk(r);
    const s = await call(r.worker, "handoff_submit", submitArgs(id, commits === undefined ? {} : { commits }));
    expect((s.body.verification as Verification).passed).toBe(true);
    return id;
  }

  async function tried(r: Rig, id: string): Promise<{ approach: string; outcome: string }[]> {
    return (await full(r, id)).handoff.context.tried;
  }

  test("commits and files changed", async () => {
    const r = await rig();
    const id = await toVerified(r, [sha(0xabc1234), sha(0xdef5678)]);
    const rej = await call(r.planner, "handoff_review", { id, decision: "reject", reason: "tests are flaky" });
    expect(rej.body).toEqual({ id, status: "open" });
    expect(await tried(r, id)).toEqual([
      { approach: SUMMARY, outcome: `rejected: tests are flaky (commits: ${sha(0xabc1234).slice(0, 7)}, ${sha(0xdef5678).slice(0, 7)}; files changed: 1)` },
    ]);
  });

  test("no commits → files changed only", async () => {
    const r = await rig();
    const id = await toVerified(r);
    await call(r.planner, "handoff_review", { id, decision: "reject", reason: "wrong approach" });
    expect((await tried(r, id)).at(-1)?.outcome).toBe("rejected: wrong approach (files changed: 1)");
  });

  test("12 commits → 10 shas then ', +2 more'", async () => {
    const r = await rig();
    const shas = Array.from({ length: 12 }, (_, i) => sha(i + 1));
    const id = await toVerified(r, shas);
    await call(r.planner, "handoff_review", { id, decision: "reject", reason: "too many" });
    const want = `rejected: too many (commits: ${shas.slice(0, 10).map((s) => s.slice(0, 7)).join(", ")}, +2 more; files changed: 1)`;
    expect((await tried(r, id)).at(-1)?.outcome).toBe(want);
  });

  test("n comes from the latest verified event, not a later verification event", async () => {
    const r = await rig();
    const id = await toVerified(r, [sha(1)]);
    const events = r.plannerSvc.repo.events(id);
    const verified = events.filter((e) => e.type === "verified").at(-1);
    const v = verified?.data.verification as Verification;
    const other: Verification = { ...v, scope: { ...v.scope, files: ["a", "b", "c", "d", "e", "f", "g"] } };
    r.plannerSvc.repo.appendEvent(id, { at: new Date().toISOString(), actor: "creator", type: "verification", data: { verification: other } });
    await call(r.planner, "handoff_review", { id, decision: "reject", reason: "later look" });
    expect((await tried(r, id)).at(-1)?.outcome).toBe(`rejected: later look (commits: ${sha(1).slice(0, 7)}; files changed: 1)`);
  });

  test("the next claim's markdown shows the entry under ## Tried", async () => {
    const r = await rig();
    const id = await toVerified(r, [sha(0xabc1234)]);
    await call(r.planner, "handoff_review", { id, decision: "reject", reason: "tests are flaky" });
    const claimed = await call(r.worker, "handoff_claim", { id });
    const md = claimed.body.markdown as string;
    const tail = md.slice(md.indexOf("## Tried"));
    const section = tail.slice(0, tail.indexOf("\n## ", 5) === -1 ? undefined : tail.indexOf("\n## ", 5));
    expect(section).toContain(SUMMARY);
    expect(section).toContain("rejected: tests are flaky (commits: abc1234; files changed: 1)");
  });

  test("a verified row with no verified event and no commits → plain 'rejected: <why>'", async () => {
    const r = await rig();
    const h = fixtureHandoff({
      id: "h_01JC0000000000000000000099",
      status: "verified",
      claim: { by: AGENTS.cursorImpl, leaseUntil: new Date(Date.now() + 3_600_000).toISOString() },
      from: AGENTS.planner,
      result: { summary: "old summary", commits: [], criteria: [{ id: "ac1", met: true }] },
    });
    r.plannerSvc.repo.insert(h, { at: new Date().toISOString(), actor: "planner", type: "created", data: {} });
    const rej = await call(r.planner, "handoff_review", { id: h.id, decision: "reject", reason: "old row" });
    expect(rej.isError).toBe(false);
    expect((await tried(r, h.id)).at(-1)).toEqual({ approach: "old summary", outcome: "rejected: old row" });
  });
});

describe("AC51: next_step and open_questions on submit", () => {
  test("stored on result and in the submitted event", async () => {
    const r = await rig();
    const id = await createClaimed(r);
    writeOk(r);
    const qs = ["Is the cookie name final?", "Should refresh rotate?"];
    const s = await call(r.worker, "handoff_submit", submitArgs(id, { next_step: "Wire the refresh path into the client.", open_questions: qs }));
    expect(s.isError).toBe(false);
    const { handoff, events } = await full(r, id);
    expect(handoff.result).toMatchObject({ nextStep: "Wire the refresh path into the client.", openQuestions: qs });
    const sub = events.find((e) => e.type === "submitted");
    expect(sub?.data.nextStep).toBe("Wire the refresh path into the client.");
    expect(sub?.data.openQuestions).toEqual(qs);
  });

  test("boundaries accepted: 300-char step, 5 questions of 200 chars", async () => {
    const r = await rig();
    const id = await createClaimed(r);
    writeOk(r);
    const s = await call(r.worker, "handoff_submit", submitArgs(id, { next_step: "n".repeat(300), open_questions: Array.from({ length: 5 }, () => "q".repeat(200)) }));
    expect(s.isError).toBe(false);
  });

  test("omitted → no nextStep/openQuestions keys on result or in the event", async () => {
    const r = await rig();
    const id = await createClaimed(r);
    writeOk(r);
    await call(r.worker, "handoff_submit", submitArgs(id));
    const { handoff, events } = await full(r, id);
    expect(Object.keys(handoff.result ?? {}).sort()).toEqual(["commits", "criteria", "summary"]);
    const sub = events.find((e) => e.type === "submitted");
    expect(Object.hasOwn(sub?.data ?? {}, "nextStep")).toBe(false);
    expect(Object.hasOwn(sub?.data ?? {}, "openQuestions")).toBe(false);
  });

  test("validation_failed paths: 301 chars, empty string, 6 questions, 201-char question, empty question", async () => {
    const r = await rig();
    const id = await createClaimed(r);
    const cases: [Body, string][] = [
      [{ next_step: "n".repeat(301) }, "next_step"],
      [{ next_step: "" }, "next_step"],
      [{ open_questions: Array.from({ length: 6 }, () => "q") }, "open_questions"],
      [{ open_questions: ["ok", "q".repeat(201)] }, "open_questions[1]"],
      [{ open_questions: ["q".repeat(201)] }, "open_questions[0]"],
      [{ open_questions: [""] }, "open_questions[0]"],
    ];
    for (const [extra, want] of cases) {
      const s = await call(r.worker, "handoff_submit", submitArgs(id, extra));
      expect(s.isError).toBe(true);
      expect(s.body.error).toBe("validation_failed");
      expect(paths(s.body.issues)).toContain(want);
    }
  });

  test("secret-looking text → secret_detected with the field path, nothing stored", async () => {
    const r = await rig();
    const id = await createClaimed(r);
    const a = await call(r.worker, "handoff_submit", submitArgs(id, { next_step: `use ${AWS} next` }));
    expect(a.body.error).toBe("secret_detected");
    expect(paths(a.body.issues)).toContain("next_step");
    expect((await full(r, id)).handoff.status).toBe("claimed");
  });

  test("secret in question 0 → path open_questions[0]; the secret is never echoed", async () => {
    const r = await rig();
    const id = await createClaimed(r);
    const a = await call(r.worker, "handoff_submit", submitArgs(id, { open_questions: [`key ${AWS}?`] }));
    expect(a.body.error).toBe("secret_detected");
    expect(paths(a.body.issues)).toContain("open_questions[0]");
    expect(JSON.stringify(a.body)).not.toContain(AWS);
    expect((await full(r, id)).handoff.status).toBe("claimed");
  });
});

describe("AC55: rows written before run C", () => {
  test("a stored verification without stats, a result without nextStep and a tried entry without suffix render and stat without error", async () => {
    const r = await rig();
    const id = await createClaimed(r);
    writeOk(r);
    await call(r.worker, "handoff_submit", submitArgs(id));
    // Append an old-shape verification event (no stats key) after the real one.
    const events = r.plannerSvc.repo.events(id);
    const v = events.filter((e) => e.type === "verified").at(-1)?.data.verification as Verification;
    const { stats: _stats, ...scope } = v.scope;
    expect(_stats).toBeDefined();
    r.plannerSvc.repo.appendEvent(id, { at: new Date().toISOString(), actor: "creator", type: "verification", data: { verification: { ...v, scope } } });
    const g = await call(r.planner, "handoff_get", { id });
    expect(g.isError).toBe(false);
    const md = g.body.markdown as string;
    expect(md).toContain("## Verification");
    expect(md).not.toContain("**Files changed");
    const h = (await full(r, id)).handoff;
    expect(renderBrief(h, r.plannerSvc.repo.events(id))).toBe(md);

    const out = Bun.spawnSync([BUN, path.join(import.meta.dir, "..", "src/bin.ts"), "stats", "--json"], {
      cwd: r.repo.dir,
      env: testEnv({ HANDPROOF_REPO: r.repo.dir, HANDPROOF_AGENT: "human-cli" }),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(out.exitCode).toBe(0);
    expect((JSON.parse(out.stdout.toString()) as { handoffs: { id: string }[] }).handoffs.map((x) => x.id)).toContain(id);
  });
});
