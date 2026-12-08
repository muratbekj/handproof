import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { main } from "../src/bin";
import { captureStdoutStderr } from "./helpers/cliCapture";
import { testEnv } from "./helpers/env";

const README = fs.readFileSync(path.join(import.meta.dir, "..", "README.md"), "utf8");

function section(md: string, titleRe: RegExp): string | null {
  const lines = md.split("\n");
  const start = lines.findIndex((l) => /^#{1,6}\s/.test(l) && titleRe.test(l));
  if (start < 0) return null;
  const level = (/^(#+)/.exec(lines[start] ?? "")?.[1] ?? "#").length;
  const body: string[] = [];
  for (const l of lines.slice(start + 1)) {
    const m = /^(#+)\s/.exec(l);
    if (m !== null && (m[1]?.length ?? 99) <= level) break;
    body.push(l);
  }
  return body.join("\n");
}

describe("docs and help for token measurement (AC13)", () => {
  test("README has a 'Measuring token cost' section naming the script, stats, env var and chars/4", () => {
    const body = section(README, /Measuring token cost/i);
    expect(body).not.toBeNull();
    expect(body).toContain("bun run measure:tokens");
    expect(body).toContain("handproof stats");
    expect(body).toContain("HANDPROOF_LOG_SIZES");
    expect(body).toContain("chars/4");
  });

  test("README env table has a HANDPROOF_LOG_SIZES row", () => {
    const row = README.split("\n").find((l) => l.startsWith("|") && l.includes("HANDPROOF_LOG_SIZES"));
    expect(row).toBeDefined();
  });

  test("handproof --help lists stats with its --json flag", async () => {
    const r = await captureStdoutStderr(() => main(["--help"], testEnv(), process.cwd()));
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^\s+stats \[<id>\]/m);
    expect(r.out).toContain("--json");
  });

  test("package.json has the measure:tokens script", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(import.meta.dir, "..", "package.json"), "utf8"),
    ) as { scripts: Record<string, string> };
    expect(pkg.scripts["measure:tokens"]).toBe("bun scripts/measure-tokens.ts");
  });
});
