#!/usr/bin/env bun
/**
 * Counts what happened to real handoffs, from one or more handoff databases: how many were
 * submitted, how many submissions failed verification (out of scope, or a failed check), how many
 * verified and were still rejected, and how they ended. These are the "In practice" numbers.
 *
 *   bun run measure:practice [--json] <handoffs.db>[@YYYY-MM-DD] ...
 *
 * `@date` counts only handoffs created on or after that day (UTC), e.g. to skip a trial run.
 * Each database is read from a temporary copy, so live files are never touched. A handoff that
 * appears in more than one database (an archived copy) is counted once, under the first one given.
 */
import { basename, dirname, resolve } from "node:path";
import { openSnapshot } from "../src/store/snapshot.ts";

export interface Tally {
  handoffs: number;
  submissions: number;
  failedScope: number;
  failedCheck: number;
  rejectedAfterVerify: number;
  done: number;
  cancelled: number;
  open: number;
  from: string | null;
  to: string | null;
}

interface Source {
  path: string;
  label: string;
  since: string | null;
}

const ARG_RE = /^(.+?)(?:@(\d{4}-\d{2}-\d{2}))?$/;

function emptyTally(): Tally {
  return { handoffs: 0, submissions: 0, failedScope: 0, failedCheck: 0, rejectedAfterVerify: 0, done: 0, cancelled: 0, open: 0, from: null, to: null };
}

/** Label a database by the repo it belongs to: <repo>/.handproof/handoffs.db → <repo>. */
function labelFor(path: string): string {
  const dir = dirname(path);
  return basename(dir) === ".handproof" ? basename(dirname(dir)) : `${basename(dirname(dir))}/${basename(dir)}`;
}

/** A failed verification counts as out of scope when it has any scope violation, otherwise as a failed check. */
function failureKind(data: string): "scope" | "check" {
  try {
    const v = (JSON.parse(data) as { verification?: { scope?: { violations?: unknown[] } } }).verification;
    return (v?.scope?.violations?.length ?? 0) > 0 ? "scope" : "check";
  } catch {
    return "check";
  }
}

export function tallySource(src: Source, seen: Set<string>): Tally {
  const snap = openSnapshot(src.path);
  try {
    const rows = snap.db.query<{ id: string; status: string; created_at: string }, []>("SELECT id, status, created_at FROM handoffs ORDER BY created_at").all();
    const ids = new Set<string>();
    const t = emptyTally();
    for (const h of rows) {
      if (src.since && h.created_at.slice(0, 10) < src.since) continue;
      if (seen.has(h.id)) continue;
      seen.add(h.id);
      ids.add(h.id);
      t.handoffs++;
      if (h.status === "done") t.done++;
      else if (h.status === "cancelled") t.cancelled++;
      else t.open++;
      const day = h.created_at.slice(0, 10);
      if (!t.from || day < t.from) t.from = day;
      if (!t.to || day > t.to) t.to = day;
    }
    const events = snap.db.query<{ handoff_id: string; type: string; data: string }, []>(
      "SELECT handoff_id, type, data FROM events WHERE type IN ('submitted', 'changes_requested', 'rejected')",
    );
    for (const e of events.iterate()) {
      if (!ids.has(e.handoff_id)) continue;
      if (e.type === "submitted") t.submissions++;
      else if (e.type === "rejected") t.rejectedAfterVerify++;
      else if (failureKind(e.data) === "scope") t.failedScope++;
      else t.failedCheck++;
    }
    return t;
  } finally {
    snap.cleanup();
  }
}

export function sumTallies(tallies: Tally[]): Tally {
  const total = emptyTally();
  for (const t of tallies) {
    for (const k of ["handoffs", "submissions", "failedScope", "failedCheck", "rejectedAfterVerify", "done", "cancelled", "open"] as const) total[k] += t[k];
    if (t.from && (!total.from || t.from < total.from)) total.from = t.from;
    if (t.to && (!total.to || t.to > total.to)) total.to = t.to;
  }
  return total;
}

function pct(n: number, of: number): string {
  return of === 0 ? "0%" : `${Math.round((n / of) * 100)}%`;
}

function describe(label: string, t: Tally): string {
  const failed = t.failedScope + t.failedCheck;
  return [
    `${label}: ${t.handoffs} handoffs (${t.from ?? "-"} to ${t.to ?? "-"})`,
    `  submissions             ${t.submissions}`,
    `  failed verification     ${failed} (${pct(failed, t.submissions)}): ${t.failedScope} out of scope, ${t.failedCheck} a check failed`,
    `  verified, then rejected ${t.rejectedAfterVerify}`,
    `  ended                   ${t.done} done, ${t.cancelled} cancelled, ${t.open} still open`,
  ].join("\n");
}

function main(argv: string[]): number {
  const json = argv.includes("--json");
  const args = argv.filter((a) => a !== "--json");
  if (args.length === 0 || args.some((a) => a.startsWith("-"))) {
    console.error("usage: bun run measure:practice [--json] <handoffs.db>[@YYYY-MM-DD] ...");
    return 2;
  }
  try {
    const seen = new Set<string>();
    const per = args.map((a) => {
      const m = ARG_RE.exec(a);
      const path = resolve(m?.[1] ?? a);
      const src: Source = { path, label: labelFor(path), since: m?.[2] ?? null };
      return { label: src.label, since: src.since, ...tallySource(src, seen) };
    });
    const total = sumTallies(per);
    if (json) {
      process.stdout.write(`${JSON.stringify({ sources: per, total }, null, 2)}\n`);
      return 0;
    }
    const out = per.map((p) => describe(p.since ? `${p.label} (from ${p.since})` : p.label, p));
    if (per.length > 1) out.push(describe("total", total));
    process.stdout.write(`${out.join("\n\n")}\n`);
    return 0;
  } catch (err) {
    console.error(`measure-practice: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
