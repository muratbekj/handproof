import { lstatSync, openSync, readSync, closeSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { gitEnv } from "../config.ts";

export interface FileStat {
  path: string;
  added: number | null;
  removed: number | null;
}

export const UNTRACKED_READ_MAX = 1024 * 1024;

const BASE_RE = /^[0-9a-f]{7,64}$/;
const NUL_SCAN_BYTES = 8000;

function tracked(cwd: string, base: string): Map<string, FileStat> {
  let proc;
  try {
    proc = Bun.spawnSync(["git", "diff", "--numstat", "--no-renames", "--no-ext-diff", "--no-textconv", "-z", base], {
      cwd,
      env: gitEnv(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (err) {
    throw new Error("could not run git", { cause: err });
  }
  if (proc.exitCode !== 0) throw new Error(`git diff --numstat failed: ${proc.stderr.toString().trim()}`);
  const out = new Map<string, FileStat>();
  for (const rec of proc.stdout.toString("utf8").split("\0")) {
    if (rec === "") continue;
    const m = /^([^\t]*)\t([^\t]*)\t([\s\S]*)$/.exec(rec);
    if (m === null) continue;
    const [, a, r, path] = m;
    if (path === undefined || path === "") continue;
    const num = (s: string | undefined): number | null => (s === undefined || s === "-" || !/^\d+$/.test(s) ? null : Number(s));
    out.set(path, { path, added: num(a), removed: num(r) });
  }
  return out;
}

function untracked(cwd: string, path: string): FileStat {
  const none: FileStat = { path, added: null, removed: null };
  if (isAbsolute(path) || path.split(/[\\/]/).includes("..")) return none;
  const full = join(cwd, path);
  try {
    const st = lstatSync(full);
    if (!st.isFile() || st.size > UNTRACKED_READ_MAX) return none;
    const head = Buffer.alloc(Math.min(st.size, NUL_SCAN_BYTES));
    const fd = openSync(full, "r");
    try {
      readSync(fd, head, 0, head.length, 0);
    } finally {
      closeSync(fd);
    }
    if (head.includes(0)) return none;
    const text = readFileSync(full).toString("utf8");
    let lines = 0;
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
    if (text !== "" && !text.endsWith("\n")) lines++;
    return { path, added: lines, removed: 0 };
  } catch {
    return none;
  }
}

/** One row per entry of `files`, in `files` order. Throws on git failure (caller catches). */
export function diffStats(opts: { cwd: string; base: string; files: string[] }): FileStat[] {
  if (!BASE_RE.test(opts.base)) return [];
  const known = tracked(opts.cwd, opts.base);
  return opts.files.map((p) => known.get(p) ?? untracked(opts.cwd, p));
}
