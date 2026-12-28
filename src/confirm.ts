import { randomInt } from "node:crypto";
import { closeSync, openSync, readSync, writeSync } from "node:fs";
import type { TaskStatus } from "./schema/task.ts";
import type { HumanAction } from "./service/task-lifecycle.ts";

export type ConfirmResult = "confirmed" | "mismatch" | "no_terminal";
export type Confirm = (action: HumanAction, taskId: string, status: TaskStatus) => ConfirmResult;

/** Asks for a random code on /dev/tty. Synchronous. */
export const confirmOnTerminal: Confirm = (action, taskId, status) => {
  let tty: number;
  try {
    tty = openSync("/dev/tty", "r+");
  } catch {
    return "no_terminal";
  }
  try {
    const code = String(randomInt(1000, 10000));
    writeSync(tty, `${action} ${taskId} (${status})? Type ${code} to confirm: `);
    const answer = Buffer.alloc(256);
    const n = readSync(tty, answer);
    return answer.toString("utf8", 0, n).trim() === code ? "confirmed" : "mismatch";
  } catch {
    return "mismatch";
  } finally {
    closeSync(tty);
  }
};
