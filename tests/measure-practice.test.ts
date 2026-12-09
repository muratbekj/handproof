import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BUN } from "./helpers/bun";
import { testEnv } from "./helpers/env";

const PROJECT_ROOT = path.join(import.meta.dir, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "measure-practice-"));
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

type Ev = [handoffId: string, type: string, data?: unknown];
type Report = { sources: Record<string, unknown>[]; total: Record<string, unknown> };

/** Builds a database with just the columns the script reads. */
function makeDb(repo: string, handoffs: [id: string, status: string, createdAt: string][], events: Ev[]): string {
  const dir = path.join(tmp, repo, ".handproof");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "handoffs.db");
  const db = new Database(file, { create: true });
  db.run("CREATE TABLE handoffs (id TEXT PRIMARY KEY, status TEXT, created_at TEXT)");
  db.run("CREATE TABLE events (seq INTEGER PRIMARY KEY, handoff_id TEXT, type TEXT, data TEXT)");
  for (const h of handoffs) db.run("INSERT INTO handoffs VALUES (?, ?, ?)", h);
  for (const [id, type, data] of events) db.run("INSERT INTO events (handoff_id, type, data) VALUES (?, ?, ?)", [id, type, JSON.stringify(data ?? {})]);
  db.close();
  return file;
}

const failScope = { verification: { passed: false, checks: [], scope: { violations: [{ path: "x.ts", rule: "src/**" }] } } };
const failCheck = { verification: { passed: false, checks: [{ name: "test", passed: false }], scope: { violations: [] } } };

const A = makeDb(
  "app",
  [
    ["h1", "done", "2026-11-09T10:00:00Z"],
    ["h2", "done", "2026-11-10T10:00:00Z"],
    ["h3", "cancelled", "2026-11-11T10:00:00Z"],
    ["h4", "claimed", "2026-11-12T10:00:00Z"],
  ],
  [
    ["h1", "submitted"],
    ["h1", "changes_requested", failScope],
    ["h1", "submitted"],
    ["h2", "submitted"],
    ["h2", "changes_requested", failCheck],
    ["h2", "submitted"],
    ["h2", "rejected", { reason: "missing a test" }],
    ["h2", "submitted"],
    ["h1", "verification", failCheck], // a re-run, not a submission
  ],
);
// An archived copy holding h1 again, plus a trial handoff before the cut-off date.
const B = makeDb(
  "tool",
  [
    ["h1", "done", "2026-11-09T10:00:00Z"],
    ["t1", "done", "2026-11-01T10:00:00Z"],
    ["h9", "done", "2026-12-02T10:00:00Z"],
  ],
  [
    ["h1", "submitted"],
    ["t1", "submitted"],
    ["t1", "rejected", { reason: "x" }],
    ["h9", "submitted"],
  ],
);

async function run(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([BUN, "run", "measure:practice", ...args], { cwd: PROJECT_ROOT, env: testEnv(), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

describe("measure:practice", () => {
  test("counts submissions, failures by kind, rejections and outcomes", async () => {
    const { code, out } = await run(["--json", A]);
    expect(code).toBe(0);
    const { sources } = JSON.parse(out) as Report;
    expect(sources[0]).toMatchObject({
      label: "app",
      handoffs: 4,
      submissions: 5,
      failedScope: 1,
      failedCheck: 1,
      rejectedAfterVerify: 1,
      done: 2,
      cancelled: 1,
      open: 1,
      from: "2026-11-09",
      to: "2026-11-12",
    });
  });

  test("counts a handoff once across databases and honours @date", async () => {
    const { code, out } = await run(["--json", A, `${B}@2026-11-05`]);
    expect(code).toBe(0);
    const { sources, total } = JSON.parse(out) as Report;
    expect(sources[1]).toMatchObject({ label: "tool", since: "2026-11-05", handoffs: 1, submissions: 1, rejectedAfterVerify: 0 });
    expect(total).toMatchObject({ handoffs: 5, submissions: 6, done: 3, from: "2026-11-09", to: "2026-12-02" });
  });

  test("prints a readable summary with the failure rate", async () => {
    const { code, out } = await run([A]);
    expect(code).toBe(0);
    expect(out).toContain("app: 4 handoffs (2026-11-09 to 2026-11-12)");
    expect(out).toContain("failed verification     2 (40%): 1 out of scope, 1 a check failed");
  });

  test("never modifies the database it reads", async () => {
    const before = fs.readFileSync(A);
    await run([A]);
    expect(fs.readFileSync(A).equals(before)).toBe(true);
    expect(fs.existsSync(`${A}-shm`)).toBe(false);
  });

  test("rejects a missing path or an unknown flag", async () => {
    expect((await run([])).code).toBe(2);
    expect((await run(["--verbose", A])).code).toBe(2);
    expect((await run([path.join(tmp, "nope.db")])).code).toBe(1);
  });
});
