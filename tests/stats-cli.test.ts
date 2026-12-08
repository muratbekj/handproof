import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { loadConfig } from "../src/config";
import { createServer } from "../src/server";
import { openService } from "../src/service/open";
import { openDb } from "../src/store/db";
import { MIGRATIONS } from "../src/store/migrations/index";
import { fixtureHandoff } from "./helpers/handoffFixtures";
import { AGENTS, initRepoHandoffs } from "./helpers/serviceSetup";
import { tmpRepo } from "./helpers/tmpRepo";
import {
  buildAandB,
  demoInput,
  fingerprint,
  runCli,
  statsJson,
  structuredChars,
  type PayloadSize,
} from "./helpers/statsSetup";

function statsTmpDirs(): string[] {
  return fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("handproof-stats-"));
}

function expectTokens(p: PayloadSize): void {
  expect(p.chars).toBeGreaterThan(0);
  expect(p.tokens).toBe(Math.ceil(p.chars / 4));
}

describe("handproof stats (AC5, AC6)", () => {
  test("AC5: --json has the pinned shape for handoffs A (2 rounds) and B (open)", async () => {
    const repo = tmpRepo();
    try {
      const { a, b } = await buildAandB(repo);
      const r = await runCli(repo, ["stats", "--json"]);
      expect(r.code).toBe(0);
      expect(r.out.endsWith("\n")).toBe(true);
      const report = JSON.parse(r.out) as Awaited<ReturnType<typeof statsJson>>;
      // Key order and indentation are part of the contract (JSON.stringify(report, null, 2)).
      expect(r.out).toBe(`${JSON.stringify(report, null, 2)}\n`);
      expect(Object.keys(report)).toEqual(["estimate", "handoffs", "total"]);
      expect(report.estimate).toBe("tokens = ceil(chars / 4)");
      expect(report.handoffs.map((h) => h.id)).toEqual([a, b]); // created_at ASC
      const [ha, hb] = report.handoffs;
      if (ha === undefined || hb === undefined) throw new Error("missing rows");
      expect(ha.status).toBe("verified");
      expect(ha.rounds).toBe(2);
      expect(ha.payloads.verify).not.toBeNull();
      expect(hb.status).toBe("open");
      expect(hb.rounds).toBe(0);
      expect(hb.payloads.verify).toBeNull();
      expect(Object.keys(ha.payloads)).toEqual(["get", "get_full", "claim", "verify"]);

      for (const h of report.handoffs) {
        for (const k of ["get", "get_full", "claim"] as const) expectTokens(h.payloads[k]);
      }
      if (ha.payloads.verify === null) throw new Error("A verify null");
      expectTokens(ha.payloads.verify);
      for (const k of ["get", "get_full", "claim"] as const) {
        expect(report.total[k].chars).toBe(ha.payloads[k].chars + hb.payloads[k].chars);
        expect(report.total[k].tokens).toBe(Math.ceil(report.total[k].chars / 4));
      }
      expect(report.total.verify.chars).toBe(ha.payloads.verify.chars);
      expect(report.total.verify.tokens).toBe(Math.ceil(report.total.verify.chars / 4));
    } finally {
      repo.cleanup();
    }
  });

  test("AC5: terminal handoffs are skipped without an id, included with one", async () => {
    const repo = tmpRepo();
    try {
      const { a, b } = await buildAandB(repo);
      expect((await runCli(repo, ["review", a, "accept"])).code).toBe(0);
      const report = await statsJson(repo);
      expect(report.handoffs.map((h) => h.id)).toEqual([b]);
      const single = await statsJson(repo, [a]);
      expect(single.handoffs.map((h) => h.id)).toEqual([a]);
      expect(single.handoffs[0]?.status).toBe("done");
    } finally {
      repo.cleanup();
    }
  });

  test("AC6: stats <A> prints id, status, rounds 2, each payload name and the chars/4 footer", async () => {
    const repo = tmpRepo();
    try {
      const { a } = await buildAandB(repo);
      const r = await runCli(repo, ["stats", a]);
      expect(r.code).toBe(0);
      expect(r.out).toContain(a);
      expect(r.out).toContain("verified");
      expect(r.out).toContain("rounds 2");
      for (const name of ["get", "get_full", "claim", "verify"]) expect(r.out).toContain(name);
      expect(r.out).toContain("total");
      expect(r.out).toContain("chars/4");
      const lines = r.out.trimEnd().split("\n");
      expect(lines[lines.length - 1]).toBe(
        "sizes in characters; tokens ≈ chars/4 (Claude 5 counts about 2x that on JSON)",
      );
    } finally {
      repo.cleanup();
    }
  });

  test("AC6: open handoff shows `verify -`", async () => {
    const repo = tmpRepo();
    try {
      const { b } = await buildAandB(repo);
      const r = await runCli(repo, ["stats", b]);
      expect(r.code).toBe(0);
      expect(r.out).toContain("rounds 0");
      expect(r.out).toContain("verify -");
    } finally {
      repo.cleanup();
    }
  });

  test("AC6: unknown id → not_found on stderr, exit 1", async () => {
    const repo = tmpRepo();
    try {
      await buildAandB(repo);
      const r = await runCli(repo, ["stats", "h_nope"]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("handproof: not_found: no handoff with id h_nope");
    } finally {
      repo.cleanup();
    }
  });

  test("AC6: unknown flag → usage error, exit 2", async () => {
    const repo = tmpRepo();
    try {
      await buildAandB(repo);
      const r = await runCli(repo, ["stats", "--bogus"]);
      expect(r.code).toBe(2);
    } finally {
      repo.cleanup();
    }
  });
});

describe("handproof stats sizes match the tools (AC7)", () => {
  test("claim, get, get detail:full and verify sizes equal the real structuredContent", async () => {
    const repo = tmpRepo();
    try {
      const { paths, a } = await buildAandB(repo);
      const config = loadConfig(paths);
      // A third handoff, so claim can be measured right after claiming it.
      const planner = openService({ paths, config, agent: AGENTS.planner });
      const worker = openService({ paths, config, agent: AGENTS.cursorImpl });
      const mk = (h: ReturnType<typeof openService>, agent: typeof AGENTS.planner | typeof AGENTS.cursorImpl) => {
        const server = createServer({ paths, config, agent, service: h.service, tasks: h.tasks });
        const [ct, st] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: `c-${agent.name}`, version: "0.0.1" });
        return { server, client, ct, st };
      };
      const p = mk(planner, AGENTS.planner);
      const w = mk(worker, AGENTS.cursorImpl);
      await p.server.connect(p.st);
      await w.server.connect(w.st);
      await p.client.connect(p.ct);
      await w.client.connect(w.ct);
      try {
        const created = await p.client.callTool({
          name: "handoff_create",
          arguments: demoInput("Handoff C for claim size"),
        });
        const cId = (created.structuredContent as { handoff?: { id: string }; id?: string }).handoff?.id ??
          (created.structuredContent as { id: string }).id;

        const claimed = await w.client.callTool({ name: "handoff_claim", arguments: { id: cId } });
        expect(claimed.isError).not.toBe(true);
        const afterClaim = await statsJson(repo, [cId]);
        expect(afterClaim.handoffs[0]?.payloads.claim.chars).toBe(structuredChars(claimed));

        // get/get_full: measure, then run stats BEFORE anything adds an event.
        const get = await p.client.callTool({ name: "handoff_get", arguments: { id: a } });
        const full = await p.client.callTool({ name: "handoff_get", arguments: { id: a, detail: "full" } });
        const beforeVerify = (await statsJson(repo, [a])).handoffs[0];
        expect(beforeVerify?.payloads.get.chars).toBe(structuredChars(get));
        expect(beforeVerify?.payloads.get_full.chars).toBe(structuredChars(full));

        // handoff_verify appends an event; compare only the verify payload afterwards.
        const verified = await p.client.callTool({ name: "handoff_verify", arguments: { id: a } });
        expect(verified.isError).not.toBe(true);
        const afterVerify = (await statsJson(repo, [a])).handoffs[0];
        expect(afterVerify?.payloads.verify?.chars).toBe(structuredChars(verified));
      } finally {
        await p.client.close();
        await w.client.close();
        await p.server.close();
        await w.server.close();
        planner.close();
        worker.close();
      }
    } finally {
      repo.cleanup();
    }
  });
});

describe("handproof stats never writes (AC8, AC9)", () => {
  test("AC8: live writer: db, -wal, -shm untouched; WAL-only rows visible; no temp dir left", async () => {
    const repo = tmpRepo();
    try {
      const paths = initRepoHandoffs(repo);
      const config = loadConfig(paths);
      const live = openService({ paths, config, agent: AGENTS.planner });
      try {
        const created = live.service.create(demoInput("Only in the WAL for now"));
        if (!created.ok) throw new Error("create failed");
        const id = created.value.handoff.id;
        const wal = `${paths.dbPath}-wal`;
        const shm = `${paths.dbPath}-shm`;
        expect(fs.existsSync(wal)).toBe(true);
        expect(fs.statSync(wal).size).toBeGreaterThan(0);

        const files = [paths.dbPath, wal, shm];
        const before = files.map(fingerprint);
        const tmpBefore = new Set(statsTmpDirs());

        const text = await runCli(repo, ["stats"]);
        expect(text.code).toBe(0);
        expect(text.out).toContain(id);
        const json = await runCli(repo, ["stats", "--json"]);
        expect(json.code).toBe(0);
        expect((JSON.parse(json.out) as { handoffs: { id: string }[] }).handoffs.map((h) => h.id)).toContain(id);

        expect(files.map(fingerprint)).toEqual(before);
        expect(statsTmpDirs().filter((d) => !tmpBefore.has(d))).toEqual([]);
      } finally {
        live.close();
      }
    } finally {
      repo.cleanup();
    }
  });

  test("AC9: idle database without -wal/-shm: same handoffs, nothing written or left behind", async () => {
    const repo = tmpRepo();
    try {
      const { paths, a, b } = await buildAandB(repo);
      // Services are closed; remove sidecars a platform may have left behind.
      fs.rmSync(`${paths.dbPath}-wal`, { force: true });
      fs.rmSync(`${paths.dbPath}-shm`, { force: true });
      const before = fingerprint(paths.dbPath);
      const tmpBefore = new Set(statsTmpDirs());

      const r = await runCli(repo, ["stats"]);
      expect(r.code).toBe(0);
      expect(r.out).toContain(a);
      expect(r.out).toContain(b);
      const j = await runCli(repo, ["stats", "--json"]);
      expect(j.code).toBe(0);
      expect((JSON.parse(j.out) as { handoffs: unknown[] }).handoffs).toHaveLength(2);

      expect(fingerprint(paths.dbPath)).toEqual(before);
      expect(fs.existsSync(`${paths.dbPath}-wal`)).toBe(false);
      expect(fs.existsSync(`${paths.dbPath}-shm`)).toBe(false);
      expect(statsTmpDirs().filter((d) => !tmpBefore.has(d))).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });

  test("AC9: temp dir is also removed when stats fails (unknown id)", async () => {
    const repo = tmpRepo();
    try {
      await buildAandB(repo);
      const tmpBefore = new Set(statsTmpDirs());
      expect((await runCli(repo, ["stats", "h_nope"])).code).toBe(1);
      expect(statsTmpDirs().filter((d) => !tmpBefore.has(d))).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });
});

describe("handproof stats on odd databases (AC10, AC11)", () => {
  test("AC10: database with only migration 001 (no task tables) is readable", async () => {
    const repo = tmpRepo();
    try {
      const paths = initRepoHandoffs(repo);
      const db = openDb(paths.dbPath, { migrations: MIGRATIONS.slice(0, 1) });
      const h = fixtureHandoff();
      // Raw SQL with migration 001's columns only (the current repo.insert also writes task_id).
      const { status, claim, updatedAt, ...doc } = h;
      db.run(
        `INSERT INTO handoffs (id, schema_version, status, kind, to_agent, priority, from_agent,
           claim_json, claim_by, lease_until, created_at, updated_at, doc)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          h.id,
          h.schemaVersion,
          status,
          h.kind,
          h.to,
          h.priority,
          h.from.name,
          claim === null ? null : JSON.stringify(claim),
          claim?.by.name ?? null,
          claim?.leaseUntil ?? null,
          h.createdAt,
          updatedAt,
          JSON.stringify(doc),
        ],
      );
      for (const [type, data] of [
        ["created", {}],
        ["updated", { note: "x" }],
      ] as const) {
        db.run("INSERT INTO events (handoff_id, at, actor, type, data) VALUES (?, ?, ?, ?, ?)", [
          h.id,
          h.createdAt,
          "planner",
          type,
          JSON.stringify(data),
        ]);
      }
      const tables = db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'task%'")
        .all();
      expect(tables).toEqual([]);
      db.close();
      fs.rmSync(`${paths.dbPath}-wal`, { force: true });
      fs.rmSync(`${paths.dbPath}-shm`, { force: true });

      const text = await runCli(repo, ["stats"]);
      expect(text.code).toBe(0);
      expect(text.out).toContain(h.id);
      const json = await runCli(repo, ["stats", "--json"]);
      expect(json.code).toBe(0);
      expect((JSON.parse(json.out) as { handoffs: { id: string }[] }).handoffs[0]?.id).toBe(h.id);
    } finally {
      repo.cleanup();
    }
  });

  test("AC10: schema_migrations version 99 → db_schema_newer, exit 1", async () => {
    const repo = tmpRepo();
    try {
      const { paths } = await buildAandB(repo);
      const db = new Database(paths.dbPath, { strict: true });
      db.run("INSERT INTO schema_migrations (version, name, applied_at) VALUES (99, 'future', '2026-12-08T00:00:00.000Z')");
      db.close();
      fs.rmSync(`${paths.dbPath}-wal`, { force: true });
      fs.rmSync(`${paths.dbPath}-shm`, { force: true });
      const before = fingerprint(paths.dbPath);

      for (const args of [["stats"], ["stats", "--json"]]) {
        const r = await runCli(repo, args);
        expect(r.code).toBe(1);
        expect(r.err.startsWith("handproof: db_schema_newer:")).toBe(true);
      }
      expect(fingerprint(paths.dbPath)).toEqual(before);
    } finally {
      repo.cleanup();
    }
  });

  test("AC11: no database → `no handoffs`, empty JSON with zero totals, no file created", async () => {
    const repo = tmpRepo();
    try {
      const paths = initRepoHandoffs(repo);
      expect(fs.existsSync(paths.dbPath)).toBe(false);

      const text = await runCli(repo, ["stats"]);
      expect(text.code).toBe(0);
      expect(text.out.trim()).toBe("no handoffs");

      const json = await runCli(repo, ["stats", "--json"]);
      expect(json.code).toBe(0);
      const report = JSON.parse(json.out) as {
        estimate: string;
        handoffs: unknown[];
        total: Record<string, PayloadSize>;
      };
      expect(report.handoffs).toEqual([]);
      for (const k of ["get", "get_full", "claim", "verify"]) {
        expect(report.total[k]).toEqual({ chars: 0, tokens: 0 });
      }

      expect(fs.existsSync(paths.dbPath)).toBe(false);
      expect(fs.existsSync(`${paths.dbPath}-wal`)).toBe(false);
      expect(fs.existsSync(`${paths.dbPath}-shm`)).toBe(false);
    } finally {
      repo.cleanup();
    }
  });

  test("AC11: no database and an id → not_found", async () => {
    const repo = tmpRepo();
    try {
      const paths = initRepoHandoffs(repo);
      const r = await runCli(repo, ["stats", "h_nope"]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("handproof: not_found: no handoff with id h_nope");
      expect(fs.existsSync(paths.dbPath)).toBe(false);
      expect(path.basename(paths.dbPath)).toBe("handoffs.db");
    } finally {
      repo.cleanup();
    }
  });
});
