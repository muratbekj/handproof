import { existsSync } from "node:fs";
import type { RepoPaths } from "../config.ts";
import { HandoffsError } from "../errors.ts";
import { latestVerification } from "../render/markdown.ts";
import type { Status } from "../schema/handoff.ts";
import { openSnapshot } from "../store/snapshot.ts";
import { MIGRATIONS } from "../store/migrations/index.ts";
import { createRepo } from "../store/repo.ts";
import { claimPayload, getPayload, verifyPayload } from "../tools/payloads.ts";

export interface PayloadSize {
  chars: number;
  tokens: number;
}

export interface HandoffStats {
  id: string;
  status: Status;
  /** Count of "verified" + "changes_requested" events. */
  rounds: number;
  payloads: { get: PayloadSize; get_full: PayloadSize; claim: PayloadSize; verify: PayloadSize | null };
}

export interface StatsReport {
  estimate: "tokens = ceil(chars / 4)";
  handoffs: HandoffStats[];
  total: { get: PayloadSize; get_full: PayloadSize; claim: PayloadSize; verify: PayloadSize };
}

const size = (payload: Record<string, unknown>): PayloadSize => {
  const chars = JSON.stringify(payload).length;
  return { chars, tokens: Math.ceil(chars / 4) };
};

const sum = (sizes: PayloadSize[]): PayloadSize => {
  const chars = sizes.reduce((n, s) => n + s.chars, 0);
  return { chars, tokens: sizes.reduce((n, s) => n + s.tokens, 0) };
};

function emptyReport(): StatsReport {
  const zero = (): PayloadSize => ({ chars: 0, tokens: 0 });
  return {
    estimate: "tokens = ceil(chars / 4)",
    handoffs: [],
    total: { get: zero(), get_full: zero(), claim: zero(), verify: zero() },
  };
}

/**
 * Sizes (characters of JSON, the same functions the tools use) of what get, claim and verify return
 * for each open handoff, or for `opts.id` in any status. Reads a copy of the database; never
 * opens, migrates or writes the live one.
 */
export function collectStats(paths: RepoPaths, opts: { id?: string; leaseMinutes: number }): StatsReport {
  const missing = (): HandoffsError => new HandoffsError("not_found", `no handoff with id ${opts.id ?? ""}`);
  if (!existsSync(paths.dbPath)) {
    if (opts.id !== undefined) throw missing();
    return emptyReport();
  }
  const snap = openSnapshot(paths.dbPath);
  try {
    const { db } = snap;
    const hasTable = (name: string): boolean =>
      db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
        ?.n === 1;
    if (hasTable("schema_migrations")) {
      const newest = db.query<{ v: number | null }, []>("SELECT MAX(version) AS v FROM schema_migrations").get()?.v ?? 0;
      if (newest > MIGRATIONS.length) {
        throw new HandoffsError(
          "db_schema_newer",
          `database schema version ${newest} is newer than this handproof knows (${MIGRATIONS.length}); upgrade handproof`,
        );
      }
    }
    if (!hasTable("handoffs") || !hasTable("events")) {
      if (opts.id !== undefined) throw missing();
      return emptyReport();
    }
    const repo = createRepo(db);
    const ids = db
      .query<{ id: string }, []>(
        opts.id === undefined
          ? "SELECT id FROM handoffs WHERE status NOT IN ('done', 'cancelled') ORDER BY created_at ASC, id ASC"
          : "SELECT id FROM handoffs ORDER BY created_at ASC, id ASC",
      )
      .all()
      .map((r) => r.id)
      .filter((id) => opts.id === undefined || id === opts.id);
    if (opts.id !== undefined && ids.length === 0) throw missing();

    const handoffs: HandoffStats[] = [];
    for (const id of ids) {
      const h = repo.get(id);
      if (h === null) continue;
      const events = repo.events(id);
      const v = latestVerification(events);
      handoffs.push({
        id,
        status: h.status,
        rounds: events.filter((e) => e.type === "verified" || e.type === "changes_requested").length,
        payloads: {
          get: size(getPayload(h, events, "brief")),
          get_full: size(getPayload(h, events, "full")),
          claim: size(claimPayload(h, events, opts.leaseMinutes)),
          verify: v === null ? null : size(verifyPayload(v, "summary")),
        },
      });
    }
    const verifies = handoffs.flatMap((h) => (h.payloads.verify === null ? [] : [h.payloads.verify]));
    return {
      estimate: "tokens = ceil(chars / 4)",
      handoffs,
      total: {
        get: sum(handoffs.map((h) => h.payloads.get)),
        get_full: sum(handoffs.map((h) => h.payloads.get_full)),
        claim: sum(handoffs.map((h) => h.payloads.claim)),
        verify: sum(verifies),
      },
    };
  } finally {
    snap.cleanup();
  }
}

const cell = (s: PayloadSize | null): string => (s === null ? "-" : `${s.chars} (~${s.tokens})`);

export function formatStats(r: StatsReport): string {
  if (r.handoffs.length === 0) return "no handoffs";
  const line = (label: string, p: StatsReport["handoffs"][number]["payloads"] | StatsReport["total"]): string =>
    `${label}  get ${cell(p.get)}  get_full ${cell(p.get_full)}  claim ${cell(p.claim)}  verify ${p.verify === null ? "-" : cell(p.verify)}`;
  return [
    ...r.handoffs.map((h) => line(`${h.id}  ${h.status}  rounds ${h.rounds}`, h.payloads)),
    line("total", r.total),
    "sizes in characters; tokens ≈ chars/4 (Claude 5 counts about 2x that on JSON)",
  ].join("\n");
}
