import { describe, expect, test } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { loadConfig } from "../src/config";
import type { AgentRef } from "../src/schema/handoff";
import { createServer } from "../src/server";
import { openService } from "../src/service/open";
import validFixture from "./fixtures/handoffs/valid.json";
import { AGENTS, initRepoHandoffs, openTestService } from "./helpers/serviceSetup";
import { tmpRepo, type TmpRepo } from "./helpers/tmpRepo";

const T0 = new Date("2026-11-03T12:00:00.000Z");
const now = (): Date => T0;
const OTHER: AgentRef = { name: "someone-else", harness: "cursor" };

function withRepo(fn: (repo: TmpRepo) => void): void {
  const repo = tmpRepo();
  try {
    fn(repo);
  } finally {
    repo.cleanup();
  }
}

/** planner creates the fixture handoff and cursor-impl claims it; returns the id. */
function createAndClaim(repo: TmpRepo): string {
  const planner = openTestService(repo, AGENTS.planner, now);
  const created = planner.service.create(validFixture);
  planner.close();
  if (!created.ok) throw new Error(`create failed: ${JSON.stringify(created.error)}`);
  const id = created.value.handoff.id;
  const cursor = openTestService(repo, AGENTS.cursorImpl, now);
  const claimed = cursor.service.claim(id);
  cursor.close();
  if (!claimed.ok) throw new Error(`claim failed: ${JSON.stringify(claimed.error)}`);
  return id;
}

/** Moves a claimed handoff to changes_requested the way a failed verification leaves it. */
function forceChangesRequested(repo: TmpRepo, id: string): void {
  const ctx = openTestService(repo, AGENTS.planner, now);
  const h = ctx.repo.get(id);
  if (h?.claim == null) throw new Error("expected a claimed handoff");
  const at = T0.toISOString();
  const moved = ctx.repo.transitionState(
    id,
    { status: "claimed", claimBy: h.claim.by.name },
    { status: "changes_requested", claim: h.claim, updatedAt: at },
    { at, actor: "system", type: "changes_requested", data: {} },
  );
  ctx.close();
  if (!moved) throw new Error("could not force changes_requested");
}

function forceSubmitted(repo: TmpRepo, id: string): void {
  const ctx = openTestService(repo, AGENTS.planner, now);
  const h = ctx.repo.get(id);
  if (h?.claim == null) throw new Error("expected a claimed handoff");
  const at = T0.toISOString();
  ctx.repo.transitionState(
    id,
    { status: "claimed", claimBy: h.claim.by.name },
    { status: "submitted", claim: h.claim, updatedAt: at },
    { at, actor: h.claim.by.name, type: "submitted", data: {} },
  );
  ctx.close();
}

function cancelAs(repo: TmpRepo, agent: AgentRef, id: string, reason?: string) {
  const ctx = openTestService(repo, agent, now);
  try {
    const result = ctx.service.cancel(id, reason);
    const h = ctx.repo.get(id);
    const ev = ctx.repo.events(id).at(-1);
    return { result, h, ev };
  } finally {
    ctx.close();
  }
}

describe("#33: context.files is optional in handoff_create", () => {
  test("create without context.files succeeds and stores an empty list", () => {
    withRepo((repo) => {
      const { files: _files, ...context } = validFixture.context;
      const planner = openTestService(repo, AGENTS.planner, now);
      const created = planner.service.create({ ...validFixture, context });
      planner.close();
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      expect(created.value.handoff.context.files).toEqual([]);
    });
  });

  test("files are still accepted and the 30-item cap still applies", () => {
    withRepo((repo) => {
      const planner = openTestService(repo, AGENTS.planner, now);
      const withFiles = planner.service.create(validFixture);
      expect(withFiles.ok).toBe(true);
      if (withFiles.ok) expect(withFiles.value.handoff.context.files).toEqual(validFixture.context.files);
      const files = Array.from({ length: 31 }, (_, i) => ({ path: `src/f${String(i)}.ts`, why: "listed" }));
      const tooMany = planner.service.create({ ...validFixture, context: { ...validFixture.context, files } });
      planner.close();
      expect(tooMany.ok).toBe(false);
    });
  });

  test("the handoff_create input schema does not list files as required", async () => {
    const repo = tmpRepo();
    const paths = initRepoHandoffs(repo);
    const config = loadConfig(paths);
    const handle = openService({ paths, config, agent: AGENTS.planner });
    const server = createServer({ paths, config, agent: AGENTS.planner, service: handle.service });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "issue-33", version: "0.0.1" });
    try {
      await server.connect(serverT);
      await client.connect(clientT);
      const create = (await client.listTools()).tools.find((t) => t.name === "handoff_create");
      const context = (create?.inputSchema as { properties?: { context?: { required?: string[] } } }).properties
        ?.context;
      expect(context).toBeDefined();
      expect(context?.required ?? []).toContain("summary");
      expect(context?.required ?? []).not.toContain("files");
    } finally {
      await client.close();
      handle.close();
      repo.cleanup();
    }
  });
});

describe("#34: the creator can cancel a claimed or sent-back handoff", () => {
  test("creator cancels a changes_requested handoff with a reason; the event keeps claimant and reason", () => {
    withRepo((repo) => {
      const id = createAndClaim(repo);
      forceChangesRequested(repo, id);
      const { result, h, ev } = cancelAs(repo, AGENTS.planner, id, "plan conflict, accepted steps 1-6");
      expect(result.ok).toBe(true);
      expect(h?.status).toBe("cancelled");
      expect(h?.claim).toBeNull();
      expect(ev?.type).toBe("cancelled");
      expect(ev?.actor).toBe("planner");
      expect(ev?.data.reason).toBe("plan conflict, accepted steps 1-6");
      expect(ev?.data.claimant).toBe("cursor-impl");
    });
  });

  test("creator cancels a claimed handoff with a reason", () => {
    withRepo((repo) => {
      const id = createAndClaim(repo);
      const { result, h, ev } = cancelAs(repo, AGENTS.planner, id, "superseded by a new handoff");
      expect(result.ok).toBe(true);
      expect(h?.status).toBe("cancelled");
      expect(h?.claim).toBeNull();
      expect(ev?.data.claimant).toBe("cursor-impl");
    });
  });

  test("a human (the CLI) may cancel a changes_requested handoff", () => {
    withRepo((repo) => {
      const id = createAndClaim(repo);
      forceChangesRequested(repo, id);
      const { result, h } = cancelAs(repo, AGENTS.humanCli, id, "stuck, cancelling");
      expect(result.ok).toBe(true);
      expect(h?.status).toBe("cancelled");
    });
  });

  test("the claimant and other agents still cannot cancel", () => {
    withRepo((repo) => {
      const id = createAndClaim(repo);
      forceChangesRequested(repo, id);
      for (const agent of [AGENTS.cursorImpl, OTHER]) {
        const { result, h } = cancelAs(repo, agent, id, "trying to cancel");
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error.error).toBe("not_permitted");
        expect(h?.status).toBe("changes_requested");
      }
    });
  });

  test("a cancel without a reason is refused from claimed and changes_requested", () => {
    withRepo((repo) => {
      const id = createAndClaim(repo);
      const fromClaimed = cancelAs(repo, AGENTS.planner, id);
      expect(fromClaimed.result.ok).toBe(false);
      if (!fromClaimed.result.ok) expect(fromClaimed.result.error.error).toBe("validation_failed");
      expect(fromClaimed.h?.status).toBe("claimed");

      forceChangesRequested(repo, id);
      const fromChanges = cancelAs(repo, AGENTS.planner, id);
      expect(fromChanges.result.ok).toBe(false);
      if (!fromChanges.result.ok) expect(fromChanges.result.error.error).toBe("validation_failed");
      expect(fromChanges.h?.status).toBe("changes_requested");
    });
  });

  test("an open handoff can still be cancelled without a reason", () => {
    withRepo((repo) => {
      const planner = openTestService(repo, AGENTS.planner, now);
      const created = planner.service.create(validFixture);
      planner.close();
      if (!created.ok) throw new Error("create failed");
      const { result, ev } = cancelAs(repo, AGENTS.planner, created.value.handoff.id);
      expect(result.ok).toBe(true);
      expect(ev?.data.claimant).toBeUndefined();
    });
  });

  test("a submitted handoff (checks running) still cannot be cancelled", () => {
    withRepo((repo) => {
      const id = createAndClaim(repo);
      forceSubmitted(repo, id);
      const { result, h } = cancelAs(repo, AGENTS.planner, id, "too slow");
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.error).toBe("invalid_transition");
      expect(h?.status).toBe("submitted");
    });
  });
});
