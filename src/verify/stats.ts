import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import { gitEnv } from "../config.ts";

export interface FileStat {
  path: string;
  added: number | null;
  removed: number | null;
}

export const UNTRACKED_READ_MAX = 1024 * 1024;
/** Budget for one diffStats call: past either limit, untracked files get null counts. */
export const UNTRACKED_FILES_MAX = 200;
export const UNTRACKED_TOTAL_MAX = 16 * 1024 * 1024;

const BASE_RE = /^[0-9a-f]{7,64}$/;
const NUL_SCAN_BYTES = 8000;

function tracked(cwd: string, base: string): Map<string, FileStat> {
  let proc;
  try {
    proc = Bun.spawnSync(["git", "diff", "--numstat", "--no-renames", "--no-ext-diff", "--no-textconv", "-z", base, "--"], {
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

interface Budget {
  files: number;
  bytes: number;
}

/** Opens without following a final symlink or blocking on a FIFO, checks the open file, and reads it once. */
function untracked(cwd: string, path: string, budget: Budget): FileStat {
  const none: FileStat = { path, added: null, removed: null };
  if (isAbsolute(path) || path.split(/[\\/]/).includes("..")) return none;
  if (budget.files >= UNTRACKED_FILES_MAX || budget.bytes >= UNTRACKED_TOTAL_MAX) return none;
  const full = join(cwd, path);
  let fd: number | null = null;
  try {
    // A symlinked parent directory could point outside the worktree.
    const root = realpathSync(cwd);
    if (!realpathSync(full).startsWith(root + sep)) return none;
    fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > UNTRACKED_READ_MAX || budget.bytes + st.size > UNTRACKED_TOTAL_MAX) return none;
    budget.files++;
    budget.bytes += st.size;
    const buf = Buffer.alloc(st.size);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, got);
      if (n === 0) break;
      got += n;
    }
    const data = buf.subarray(0, got);
    if (data.subarray(0, NUL_SCAN_BYTES).includes(0)) return none;
    let lines = 0;
    for (const b of data) if (b === 10) lines++;
    if (data.length > 0 && data[data.length - 1] !== 10) lines++;
    return { path, added: lines, removed: 0 };
  } catch {
    return none;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** One row per entry of `files`, in `files` order. Throws on git failure (caller catches). */
export function diffStats(opts: { cwd: string; base: string; files: string[] }): FileStat[] {
  if (!BASE_RE.test(opts.base)) return [];
  const known = tracked(opts.cwd, opts.base);
  const budget: Budget = { files: 0, bytes: 0 };
  return opts.files.map((p) => known.get(p) ?? untracked(opts.cwd, p, budget));
}
