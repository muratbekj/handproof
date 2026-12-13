import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { main } from "../src/bin";
import { renderBrief, renderInbox } from "../src/render/markdown";
import { createInstructions } from "../src/render/create";
import { toSummary, type HandoffService } from "../src/service/handoffs";
import { createServer } from "../src/server";
import { captureStdout } from "./helpers/cliCapture";
import { testEnv } from "./helpers/env";
import { implementHandoffInput } from "./helpers/phase2Setup";
import { VALID_PAYLOADS } from "./helpers/taskFixtures";
import { call, claimAndSubmit, createVia, openRig, titledInput, type Body, type Called, type Rig } from "./helpers/runB";

let rig: Rig;
beforeEach(async () => {
  rig = await openRig();
});
afterEach(async () => {
  await rig.close();
});

const HANDOFF_SUMMARY_KEYS = [
  "id",
  "title",
  "kind",
  "status",
  "priority",
  "to",
  "from",
  "claimBy",
  "leaseUntil",
  "task",
  "createdAt",
];

async function createMany(n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 1; i <= n; i++) ids.push(await createVia(rig.planner, titledInput(i)));
  return ids;
}

function allRows(rows: unknown): { id: string }[] {
  return rows as { id: string }[];
}

describe("AC30: compact text copy on every tool result", () => {
  function expectCompact(r: Called): void {
    expect(r.texts).toHaveLength(1);
    const text = r.texts[0] ?? "";
    expect(text).toBe(JSON.stringify(r.raw.structuredContent));
    expect(text).not.toContain("\n");
    expect(text).not.toContain("\r");
  }

  test("ok and error results of all 14 tools", async () => {
    const results: Called[] = [];
    const used = new Set<string>();
    const run = async (c: typeof rig.planner, name: string, args: Body = {}): Promise<Called> => {
      const r = await call(c, name, args);
      results.push(r);
      used.add(name);
      return r;
    };

    // handoff tools: ok paths
    const id = await createVia(rig.planner, titledInput(1));
    await run(rig.planner, "handoff_create", titledInput(2));
    await run(rig.planner, "handoff_list");
    await run(rig.planner, "handoff_get", { id });
    await run(rig.worker, "handoff_claim", { id });
    await run(rig.worker, "handoff_update", { id, note: "progress note for update" });
    await run(rig.worker, "handoff_release", { id, reason: "giving it back" });
    await run(rig.planner, "handoff_cancel", { id, reason: "no longer needed" });
    const id2 = await createVia(rig.planner, titledInput(3));
    const submitted = await claimAndSubmit(rig, id2);
    results.push(submitted);
    used.add("handoff_submit");
    await run(rig.worker, "handoff_verify", { id: id2 });
    await run(rig.planner, "handoff_review", { id: id2, decision: "accept" });

    // task tools: ok paths
    const t = await run(rig.planner, "task_create", { goal: "Add rate limiting to POST /login" });
    const taskId = (t.body.task as { id: string }).id;
    await run(rig.planner, "task_transition", {
      id: taskId,
      to: "researching",
      payload: VALID_PAYLOADS["new>researching"],
    });
    await run(rig.planner, "task_get", { id: taskId });
    await run(rig.planner, "task_list");

    // error paths, one per family
    const validation = await run(rig.planner, "handoff_create", { ...implementHandoffInput(), title: "12345" });
    expect(validation.body.error).toBe("validation_failed");
    expect((await run(rig.worker, "handoff_claim", { id: "h_nope" })).isError).toBe(true);
    expect((await run(rig.planner, "handoff_get", { id: "h_nope" })).isError).toBe(true);
    expect((await run(rig.planner, "task_get", { id: "t_nope" })).isError).toBe(true);
    expect((await run(rig.planner, "handoff_list", { detail: "verbose" })).body.error).toBe("validation_failed");

    // every one of the 14 tools was exercised
    expect([...used].sort()).toEqual(
      [
        "handoff_cancel", "handoff_claim", "handoff_create", "handoff_get", "handoff_list", "handoff_release",
        "handoff_review", "handoff_submit", "handoff_update", "handoff_verify",
        "task_create", "task_get", "task_list", "task_transition",
      ],
    );
    for (const r of results) expectCompact(r);
  });

  test("an internal_error result (service throws) is compact too", async () => {
    const throwing = (): never => {
      throw new Error("boom");
    };
    const service: HandoffService = { ...rig.plannerSvc.service, listPage: throwing, list: throwing };
    const server = createServer({ paths: rig.paths, config: rig.config, agent: { name: "planner", harness: "claude-code" }, service });
    const { Client, InMemoryTransport } = await import("@modelcontextprotocol/client");
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "boom", version: "0.0.1" });
    await server.connect(st);
    await client.connect(ct);
    try {
      const r = await call(client, "handoff_list");
      expect(r.isError).toBe(true);
      expect(r.body.error).toBe("internal_error");
      expectCompact(r);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("AC31-AC33: handoff_list", () => {
  test("AC31: default rows are { id, title, status, to, claimBy } matching HandoffSummary", async () => {
    const ids = await createMany(2);
    await call(rig.worker, "handoff_claim", { id: ids[0] });
    const r = await call(rig.planner, "handoff_list");
    expect(r.isError).toBe(false);
    expect(Object.keys(r.body)).toEqual(["handoffs", "total"]);
    const rows = r.body.handoffs as Body[];
    expect(rows).toHaveLength(2);
    const full = await call(rig.planner, "handoff_list", { detail: "full" });
    const fullRows = full.body.handoffs as ReturnType<typeof toSummary>[];
    for (const [i, row] of rows.entries()) {
      expect(Object.keys(row)).toEqual(["id", "title", "status", "to", "claimBy"]);
      const s = fullRows[i];
      expect(row).toEqual({ id: s?.id, title: s?.title, status: s?.status, to: s?.to, claimBy: s?.claimBy });
    }
    expect(rows[0]?.claimBy).toBe("cursor-impl");
    expect(rows[1]?.claimBy).toBeNull();
    expect(r.body.total).toBe(2);
  });

  test("AC32: detail full rows are the 11 HandoffSummary keys, deep-equal to toSummary", async () => {
    const ids = await createMany(2);
    const r = await call(rig.planner, "handoff_list", { detail: "full" });
    const rows = r.body.handoffs as Body[];
    expect(rows.map((x) => x.id)).toEqual(ids);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual([...HANDOFF_SUMMARY_KEYS].sort());
      const h = rig.plannerSvc.repo.get(row.id as string);
      if (!h) throw new Error("row missing in repo");
      expect(row).toEqual(toSummary(h) as unknown as Body);
    }
    const brief = await call(rig.planner, "handoff_list", { detail: "brief" });
    expect(Object.keys((brief.body.handoffs as Body[])[0] ?? {})).toHaveLength(5);
  });

  test("AC32: detail verbose → validation_failed with fix", async () => {
    const r = await call(rig.planner, "handoff_list", { detail: "verbose" });
    expect(r.isError).toBe(true);
    expect(r.body.error).toBe("validation_failed");
    const issue = (r.body.issues as { path: string; fix: string }[]).find((i) => i.path === "detail");
    expect(issue?.fix).toBe("use one of: brief, full");
  });

  test("AC33: limit, offset and total over 5 open handoffs", async () => {
    const ids = await createMany(5);
    const list = async (args: Body): Promise<{ ids: string[]; total: unknown }> => {
      const r = await call(rig.planner, "handoff_list", args);
      expect(r.isError).toBe(false);
      return { ids: allRows(r.body.handoffs).map((x) => x.id), total: r.body.total };
    };
    expect(await list({ limit: 2 })).toEqual({ ids: ids.slice(0, 2), total: 5 });
    expect(await list({ limit: 2, offset: 2 })).toEqual({ ids: ids.slice(2, 4), total: 5 });
    expect(await list({ offset: 4 })).toEqual({ ids: ids.slice(4), total: 5 });
    expect(await list({ offset: 10 })).toEqual({ ids: [], total: 5 });
    expect(await list({ offset: 0 })).toEqual({ ids, total: 5 });
  });

  test("AC33: filters keep total equal to the matching rows", async () => {
    const ids = await createMany(5);
    await call(rig.planner, "handoff_cancel", { id: ids[0], reason: "no longer needed" });
    await call(rig.planner, "handoff_cancel", { id: ids[1], reason: "no longer needed" });
    const cancelled = await call(rig.planner, "handoff_list", { status: ["cancelled"] });
    expect(cancelled.body.total).toBe(2);
    expect(allRows(cancelled.body.handoffs).map((x) => x.id)).toEqual(ids.slice(0, 2));

    // default statuses exclude cancelled
    const open = await call(rig.planner, "handoff_list");
    expect(open.body.total).toBe(3);

    // limit does not change total
    const limited = await call(rig.planner, "handoff_list", { status: ["cancelled"], limit: 1 });
    expect(limited.body.total).toBe(2);
    expect(limited.body.handoffs as unknown[]).toHaveLength(1);

    // mine: the planner created all five, the worker holds none
    const mine = await call(rig.planner, "handoff_list", { mine: true });
    expect(mine.body.total).toBe((mine.body.handoffs as unknown[]).length);
    expect(mine.body.total).toBe(3);
    const workerMine = await call(rig.worker, "handoff_list", { mine: true });
    expect(workerMine.body.total).toBe(0);
    await call(rig.worker, "handoff_claim", { id: ids[2] });
    const workerMine2 = await call(rig.worker, "handoff_list", { mine: true });
    expect(workerMine2.body.total).toBe(1);
    expect((workerMine2.body.handoffs as unknown[]).length).toBe(1);

    // task filter
    const t = await call(rig.planner, "task_create", { goal: "Add rate limiting to POST /login" });
    const taskId = (t.body.task as { id: string }).id;
    for (const [to, move] of [
      ["researching", "new>researching"],
      ["planning", "researching>planning"],
      ["awaiting_plan_approval", "planning>awaiting_plan_approval"],
    ] as const) {
      const m = await call(rig.planner, "task_transition", { id: taskId, to, payload: VALID_PAYLOADS[move] });
      expect(m.isError).toBe(false);
    }
    await createVia(rig.planner, titledInput(6, { task: taskId }));
    await createVia(rig.planner, titledInput(7, { task: taskId }));
    const byTask = await call(rig.planner, "handoff_list", { task: taskId });
    expect(byTask.body.total).toBe(2);
    expect((byTask.body.handoffs as unknown[]).length).toBe(2);
    expect((await call(rig.planner, "handoff_list", { task: taskId, limit: 1 })).body.total).toBe(2);
  });

  test("AC33: bad offsets → validation_failed with path offset", async () => {
    for (const offset of [-1, 1.5, "x"]) {
      const r = await call(rig.planner, "handoff_list", { offset });
      expect(r.isError).toBe(true);
      expect(r.body.error).toBe("validation_failed");
      expect((r.body.issues as { path: string }[]).some((i) => i.path === "offset")).toBe(true);
    }
  });

  test("AC33: HandoffRepo.count with status [] is 0 and ignores limit/offset", async () => {
    await createMany(3);
    const repo = rig.plannerSvc.repo;
    expect(repo.count({ status: [] })).toBe(0);
    expect(repo.count({ status: ["open"] })).toBe(3);
    expect(repo.count({ status: ["open"], limit: 1, offset: 2 })).toBe(3);
    expect(repo.list({ status: ["open"], limit: 10, offset: 2 })).toHaveLength(1);
    expect(repo.list({ status: ["open"], offset: -3 })).toHaveLength(3);
    expect(repo.list({ status: ["open"], offset: 1.9 })).toHaveLength(2);
  });

  test("listPage returns the same rows as list plus the total, and list() is unchanged", async () => {
    const ids = await createMany(4);
    const page = rig.plannerSvc.service.listPage({ limit: 2, offset: 1 });
    expect(page.ok).toBe(true);
    if (!page.ok) return;
    expect(page.value.total).toBe(4);
    expect(page.value.handoffs.map((h) => h.id)).toEqual(ids.slice(1, 3));
    const plain = rig.plannerSvc.service.list();
    expect(plain.ok && plain.value.map((h) => h.id)).toEqual(ids);
  });

  test("AC45: the default 20-row list is at most 55% of the 0.2.0 (full-row) list", async () => {
    const ids = await createMany(20);
    expect(ids).toHaveLength(20);
    const brief = await call(rig.planner, "handoff_list", { limit: 20 });
    const full = await call(rig.planner, "handoff_list", { detail: "full", limit: 20 });
    const briefChars = JSON.stringify(brief.raw.structuredContent).length;
    const oldShape = JSON.stringify({ handoffs: full.body.handoffs }).length;
    expect((brief.body.handoffs as Body[]).every((r) => (r.title as string).length === 31)).toBe(true);
    expect(briefChars).toBeLessThanOrEqual(oldShape * 0.55);
  });
});

describe("AC34: acknowledgements", () => {
  test("update, release, cancel", async () => {
    const [a, b] = await createMany(2);
    if (a === undefined || b === undefined) throw new Error("setup");
    await call(rig.worker, "handoff_claim", { id: a });

    const upd = await call(rig.worker, "handoff_update", { id: a, note: "progress note for update" });
    expect(upd.isError).toBe(false);
    expect(Object.keys(upd.body)).toEqual(["id", "status", "leaseUntil"]);
    expect(upd.body.id).toBe(a);
    expect(upd.body.status).toBe("claimed");
    const lease = rig.plannerSvc.repo.get(a)?.claim?.leaseUntil;
    expect(typeof upd.body.leaseUntil).toBe("string");
    expect(upd.body.leaseUntil).toBe(lease);
    expect(new Date(upd.body.leaseUntil as string).toISOString()).toBe(upd.body.leaseUntil as string);

    const rel = await call(rig.worker, "handoff_release", { id: a, reason: "giving it back" });
    expect(rel.body).toEqual({ id: a, status: "open" });
    expect(Object.keys(rel.body)).toEqual(["id", "status"]);

    const can = await call(rig.planner, "handoff_cancel", { id: b, reason: "no longer needed" });
    expect(can.body).toEqual({ id: b, status: "cancelled" });
    expect(Object.keys(can.body)).toEqual(["id", "status"]);
  });

  test("review accept → done, reject → open", async () => {
    const [a, b] = await createMany(2);
    if (a === undefined || b === undefined) throw new Error("setup");
    expect((await claimAndSubmit(rig, a)).body.handoff).toBeDefined();
    const accepted = await call(rig.planner, "handoff_review", { id: a, decision: "accept" });
    expect(accepted.body).toEqual({ id: a, status: "done" });
    expect(Object.keys(accepted.body)).toEqual(["id", "status"]);

    await claimAndSubmit(rig, b);
    const rejected = await call(rig.planner, "handoff_review", { id: b, decision: "reject", reason: "tests are flaky" });
    expect(rejected.body).toEqual({ id: b, status: "open" });
  });

  test("create: { id, title, status, warnings, preexisting } with no note when nothing pre-existed", async () => {
    const input = titledInput(1);
    const r = await call(rig.planner, "handoff_create", input);
    expect(r.isError).toBe(false);
    expect(Object.keys(r.body)).toEqual(["id", "title", "status", "warnings", "preexisting"]);
    expect(r.body.title).toBe(input.title);
    expect(r.body.status).toBe("open");
    expect(Array.isArray(r.body.warnings)).toBe(true);
    expect(r.body.preexisting).toBe(0);
    expect(r.body).not.toHaveProperty("handoff");
  });

  test("create: note equals the 0.2.0 text when files pre-existed", async () => {
    fs.writeFileSync(path.join(rig.repo.dir, "dirty-before.txt"), "x\n");
    fs.writeFileSync(path.join(rig.repo.dir, "dirty-before-2.txt"), "y\n");
    const r = await call(rig.planner, "handoff_create", titledInput(1));
    expect(r.isError).toBe(false);
    const n = r.body.preexisting as number;
    expect(n).toBeGreaterThan(0);
    expect(Object.keys(r.body)).toEqual(["id", "title", "status", "warnings", "preexisting", "note"]);
    expect(r.body.note).toBe(
      `${n} uncommitted file(s) already existed; the scope check ignores them unless they are modified after this point`,
    );
  });
});

describe("AC35: error results of list, update, release, cancel, review, create are unchanged", () => {
  /** The tool body must equal the service error, plus nothing else. */
  function expectError(r: Called, service: { ok: boolean; error?: Body }): void {
    expect(r.isError).toBe(true);
    expect(service.ok).toBe(false);
    expect(r.body).toEqual(service.error as Body);
    expect(typeof r.body.error).toBe("string");
    expect(typeof r.body.message).toBe("string");
    expect(r.texts[0]).toBe(JSON.stringify(r.body));
  }

  test("update by a non-claimant", async () => {
    const [id] = await createMany(1);
    if (id === undefined) throw new Error("setup");
    await call(rig.worker, "handoff_claim", { id });
    const tool = await call(rig.planner, "handoff_update", { id, note: "progress note for update" });
    expectError(tool, rig.plannerSvc.service.update(id, "progress note for update"));
  });

  test("release of an open handoff", async () => {
    const [id] = await createMany(1);
    if (id === undefined) throw new Error("setup");
    const tool = await call(rig.worker, "handoff_release", { id, reason: "giving it back" });
    expectError(tool, rig.workerSvc.service.release(id, "giving it back"));
  });

  test("cancel of a claimed handoff without a reason", async () => {
    const [id] = await createMany(1);
    if (id === undefined) throw new Error("setup");
    await call(rig.worker, "handoff_claim", { id });
    const tool = await call(rig.planner, "handoff_cancel", { id });
    expectError(tool, rig.plannerSvc.service.cancel(id));
    expect(tool.body.error).toBe("validation_failed");
  });

  test("review of a handoff that is not verified", async () => {
    const [id] = await createMany(1);
    if (id === undefined) throw new Error("setup");
    const tool = await call(rig.planner, "handoff_review", { id, decision: "accept" });
    expectError(tool, rig.plannerSvc.service.review(id, "accept"));
  });

  test("create with invalid input", async () => {
    const bad = { ...implementHandoffInput(), title: "12345" };
    const tool = await call(rig.planner, "handoff_create", bad);
    expectError(tool, rig.plannerSvc.service.create(bad));
    expect(tool.body.error).toBe("validation_failed");
  });

  test("list with a bad argument, and update/release/cancel/review of unknown ids", async () => {
    const bad = await call(rig.planner, "handoff_list", { limit: 0 });
    expect(bad.isError).toBe(true);
    expect(bad.body.error).toBe("validation_failed");
    expectError(
      await call(rig.worker, "handoff_update", { id: "h_nope", note: "progress note for update" }),
      rig.workerSvc.service.update("h_nope", "progress note for update"),
    );
    expectError(
      await call(rig.worker, "handoff_release", { id: "h_nope", reason: "giving it back" }),
      rig.workerSvc.service.release("h_nope", "giving it back"),
    );
    expectError(await call(rig.planner, "handoff_cancel", { id: "h_nope" }), rig.plannerSvc.service.cancel("h_nope"));
    expectError(
      await call(rig.planner, "handoff_review", { id: "h_nope", decision: "accept" }),
      rig.plannerSvc.service.review("h_nope", "accept"),
    );
  });
});

describe("AC36: ls, resources and prompts are unchanged", () => {
  test("handproof ls prints the same row layout (id, status, title) as the service list", async () => {
    const ids = await createMany(2);
    rig.plannerSvc.close();
    const env = testEnv({ HANDPROOF_REPO: rig.repo.dir });
    const { code, out } = await captureStdout(() => main(["ls"], env, rig.repo.dir));
    expect(code).toBe(0);
    const lines = out.trimEnd().split("\n").filter((l) => l.includes("Handoff number"));
    expect(lines).toHaveLength(2);
    for (const [i, line] of lines.entries()) {
      expect(line).toContain(ids[i] ?? "");
      expect(line).toContain(`Handoff number 0${i + 1} for list size`);
      expect(line).toContain("open");
    }
  });

  test("handoff://inbox and handoff://{id} equal the renderers; create prompt text is the instructions", async () => {
    const [id] = await createMany(1);
    if (id === undefined) throw new Error("setup");
    const got = rig.workerSvc.service.get(id);
    if (!got.ok) throw new Error("get failed");
    const brief = await rig.worker.readResource({ uri: `handoff://${id}` });
    expect((brief.contents[0] as { text: string }).text).toBe(renderBrief(got.value.handoff, got.value.events));
    const inbox = await rig.worker.readResource({ uri: "handoff://inbox" });
    const open = rig.workerSvc.service.inbox();
    if (!open.ok) throw new Error("inbox failed");
    expect((inbox.contents[0] as { text: string }).text).toBe(renderInbox("cursor-impl", open.value));

    const prompt = await rig.planner.getPrompt({ name: "create", arguments: {} });
    const text = (prompt.messages[0]?.content as { text: string }).text;
    expect(text).toBe(createInstructions(Object.keys(rig.config.checks).sort(), ""));
  });
});
