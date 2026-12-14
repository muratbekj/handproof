import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { dlopen, ptr } from "bun:ffi";

/** The process that ran `handoff_submit`, as recorded in the `submitted` event. */
export interface Verifier {
  pid: number;
  host: string;
  startedAt: string;
}

export type Liveness = "alive" | "gone";

let hostCache: { value: string | null } | undefined;

function hostDigest(raw: string): string {
  return createHmac("sha256", "handproof-host-id-v1").update(raw).digest("hex").slice(0, 32);
}

/**
 * "darwin:<32 hex>" | "linux:<32 hex>" | null. The hex is the first 32 chars of
 * HMAC-SHA256 (key "handproof-host-id-v1") of the raw IOPlatformUUID / machine-id;
 * the raw id is never stored, returned or logged. Cached per process.
 */
export function platformHostId(): string | null {
  if (hostCache !== undefined) return hostCache.value;
  let value: string | null = null;
  try {
    if (process.platform === "darwin") {
      const res = Bun.spawnSync(["/usr/sbin/ioreg", "-rd1", "-c", "IOPlatformExpertDevice"]);
      const m = /"IOPlatformUUID"\s*=\s*"([0-9A-Fa-f-]+)"/.exec(res.stdout.toString());
      if (m?.[1] !== undefined) value = `darwin:${hostDigest(m[1])}`;
    } else if (process.platform === "linux") {
      for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
        try {
          const id = readFileSync(file, "utf8").trim();
          if (id !== "") {
            value = `linux:${hostDigest(id)}`;
            break;
          }
        } catch {
          // try the next file
        }
      }
    }
  } catch {
    value = null;
  }
  hostCache = { value };
  return value;
}

/** /proc/<pid>/stat → { state, startTicks } | null. Pure. */
export function parseProcStat(text: string): { state: string; startTicks: string } | null {
  const close = text.lastIndexOf(")");
  if (close < 0) return null;
  const tokens = text.slice(close + 1).trim().split(" ");
  if (tokens.length < 20) return null;
  const state = tokens[0];
  const startTicks = tokens[19];
  if (state === undefined || state === "" || startTicks === undefined || !/^[0-9]+$/.test(startTicks)) return null;
  return { state, startTicks };
}

const PROC_PIDTBSDINFO = 3;
const BSDINFO_SIZE = 136;

type ProcPidInfo = (pid: number, flavor: number, arg: bigint, buf: NodeJS.TypedArray, size: number) => number;
let darwinProcPidInfo: ProcPidInfo | null | undefined;

function loadProcPidInfo(): ProcPidInfo | null {
  if (darwinProcPidInfo !== undefined) return darwinProcPidInfo;
  try {
    const lib = dlopen("/usr/lib/libSystem.B.dylib", {
      proc_pidinfo: { args: ["i32", "i32", "u64", "ptr", "i32"], returns: "i32" },
    });
    darwinProcPidInfo = (pid, flavor, arg, buf, size) => lib.symbols.proc_pidinfo(pid, flavor, arg, ptr(buf), size);
  } catch {
    darwinProcPidInfo = null;
  }
  return darwinProcPidInfo;
}

function darwinToken(pid: number): string | null {
  const fn = loadProcPidInfo();
  if (fn === null) return null;
  const buf = new Uint8Array(BSDINFO_SIZE);
  const n = fn(pid, PROC_PIDTBSDINFO, 0n, buf, BSDINFO_SIZE);
  if (n !== BSDINFO_SIZE) return null;
  const view = new DataView(buf.buffer);
  if (view.getUint32(12, true) !== pid) return null;
  return `darwin:${view.getBigUint64(120, true)}.${view.getBigUint64(128, true)}`;
}

function linuxToken(pid: number): string | null {
  const parsed = parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
  if (parsed === null || parsed.state === "Z") return null;
  return `linux:${parsed.startTicks}`;
}

/** "darwin:<sec>.<usec>" | "linux:<ticks>" | null (unreadable, gone, zombie, unsupported OS). */
export function startToken(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === "darwin") return darwinToken(pid);
    if (process.platform === "linux") return linuxToken(pid);
  } catch {
    return null;
  }
  return null;
}

/** Strict: pid a safe integer > 1, host and startedAt non-empty strings; anything else → null. */
export function parseVerifier(value: unknown): Verifier | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const { pid, host, startedAt } = v;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1) return null;
  if (typeof host !== "string" || host === "") return null;
  if (typeof startedAt !== "string" || startedAt === "") return null;
  return { pid, host, startedAt };
}

let ownToken: { value: string | null } | undefined;

/** { pid: process.pid, host, startedAt: startToken(process.pid) }, or null when host or token is null. */
export function currentVerifier(host: string | null): Verifier | null {
  if (host === null) return null;
  ownToken ??= { value: startToken(process.pid) };
  if (ownToken.value === null) return null;
  return { pid: process.pid, host, startedAt: ownToken.value };
}

/** True when the process is confirmed a zombie or vanished though signal 0 succeeded. */
function confirmedDead(pid: number): boolean {
  if (process.platform === "darwin") {
    const res = Bun.spawnSync(["/bin/ps", "-o", "stat=", "-p", String(pid)]);
    const stat = res.stdout.toString().trim();
    return stat === "" || stat.startsWith("Z");
  }
  if (process.platform === "linux") {
    try {
      const parsed = parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
      return parsed !== null && parsed.state === "Z";
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT";
    }
  }
  return false;
}

/** The decision table in notes/PLAN.md. Sends only signal 0 to the stored pid. Never throws. */
export function verifierLiveness(v: Verifier, host: string | null): Liveness {
  try {
    if (host === null || v.host !== host) return "alive";
    try {
      process.kill(v.pid, 0);
    } catch (err) {
      return (err as NodeJS.ErrnoException | undefined)?.code === "ESRCH" ? "gone" : "alive";
    }
    const token = startToken(v.pid);
    if (token === null) return confirmedDead(v.pid) ? "gone" : "alive";
    return token === v.startedAt ? "alive" : "gone";
  } catch {
    return "alive";
  }
}
