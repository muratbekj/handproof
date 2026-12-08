import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.join(import.meta.dir, "..");
const read = (p: string): string => fs.readFileSync(path.join(ROOT, p), "utf8");
const README = read("README.md");

/** Text from the heading `## <title>` (or `### `) to the next heading of the same or higher level. */
function section(title: string): string {
  const lines = README.split("\n");
  const start = lines.findIndex((l) => /^#{2,3} /.test(l) && l.replace(/^#+ /, "") === title);
  if (start < 0) return "";
  const level = (lines[start] ?? "").match(/^#+/)?.[0].length ?? 2;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = (lines[i] ?? "").match(/^(#+) /);
    if (m && (m[1]?.length ?? 9) <= level) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

/** The table row whose FIRST cell is `first` (other rows may merely mention it). */
function rowStarting(text: string, first: string): string {
  return text.split("\n").find((l) => l.startsWith(`| ${first} |`)) ?? "";
}

describe("AC38: README Tasks section keeps each move's fields", () => {
  const tasks = section("Tasks");
  test("every lead move still lists its payload fields", () => {
    expect(tasks).not.toBe("");
    for (const field of [
      "goal",
      "questions[]",
      "skip_reason",
      "research_file",
      "unverified[]",
      "plan_file",
      "acceptance_criteria",
      "security_sensitive[]",
      "depends_on_unverified[]",
      "diff_lines",
      "blocking[{file, line, problem, fix}]",
      "message_to_builder",
      "review_verdict",
      "security_verdict",
      "low_findings[]",
    ]) {
      expect(tasks).toContain(field);
    }
  });
});

describe("AC44: HANDPROOF_TOOLS documentation", () => {
  test("env table row names the four values, the exact tool sets and 'not access control'", () => {
    const row = README.split("\n").find((l) => l.startsWith("| `HANDPROOF_TOOLS`")) ?? "";
    expect(row).not.toBe("");
    for (const v of ["all", "handoff", "implementer", "planner"]) expect(row).toContain(v);
    for (const t of [
      "handoff_claim",
      "handoff_update",
      "handoff_release",
      "handoff_submit",
      "handoff_verify",
      "handoff_get",
      "handoff_list",
      "handoff_create",
      "handoff_cancel",
      "handoff_review",
    ]) {
      expect(row).toContain(t);
    }
    expect(row.toLowerCase()).toContain("not access control");
  });

  test("Prompts section says which profiles register each prompt and what each Cursor command needs", () => {
    const prompts = section("Prompts");
    expect(prompts).not.toBe("");
    for (const profile of ["implementer", "planner", "handoff"]) expect(prompts).toContain(profile);
    // Run B REVIEW #5: assert each prompt's own profile row (first table), not the whole section.
    const want: Record<string, { in: string[]; out: string[]; tools: string[] }> = {
      create: { in: ["all", "handoff", "planner"], out: ["implementer"], tools: ["handoff_create"] },
      pickup: { in: ["all", "handoff", "implementer"], out: ["planner"], tools: ["handoff_claim", "handoff_submit"] },
      review: { in: ["all", "handoff", "planner"], out: ["implementer"], tools: ["handoff_list", "handoff_get", "handoff_review"] },
    };
    for (const [p, w] of Object.entries(want)) {
      const r = rowStarting(prompts, `\`${p}\``);
      expect(r).not.toBe("");
      const cells = r.split("|").map((c) => c.trim());
      const registered = cells[2] ?? "";
      for (const prof of w.in) expect(registered).toContain(`\`${prof}\``);
      for (const prof of w.out) expect(registered).not.toContain(`\`${prof}\``);
      for (const t of w.tools) expect(cells[3] ?? "").toContain(t);
    }
    for (const cmd of ["/handproof-create", "/handproof-pickup", "/handproof-review"]) expect(prompts).toContain(cmd);
    for (const tool of ["handoff_create", "handoff_claim", "handoff_submit", "handoff_list", "handoff_get", "handoff_review"]) {
      expect(prompts).toContain(tool);
    }
  });

  test("examples mention HANDPROOF_TOOLS=implementer (codex may use the TOML form)", () => {
    expect(read("examples/claude-code.md")).toContain("HANDPROOF_TOOLS=implementer");
    const codex = read("examples/codex.md");
    expect(codex.includes("HANDPROOF_TOOLS=implementer") || codex.includes('HANDPROOF_TOOLS = "implementer"')).toBe(true);
  });

  test("examples/cursor.mcp.json is unchanged from a2649ca", () => {
    const hash = new Bun.CryptoHasher("sha256").update(read("examples/cursor.mcp.json")).digest("hex");
    expect(hash).toBe(CURSOR_MCP_SHA256);
    expect(read("examples/cursor.mcp.json")).not.toContain("HANDPROOF_TOOLS");
  });
});

describe("AC44b: upgrade section and tool rows", () => {
  test("Upgrading from 0.2 names list, total, offset, update, create and the compact text copy", () => {
    const up = section("Upgrading from 0.2");
    expect(up).not.toBe("");
    for (const needle of ["handoff_list", "total", "offset", "handoff_update", "handoff_create"]) {
      expect(up).toContain(needle);
    }
    expect(up.toLowerCase()).toContain("compact");
    // Run A's bullets are still there.
    for (const needle of ["handoff_get", "task_get", "handoff_submit", "handoff_claim"]) expect(up).toContain(needle);
  });

  test("Tools rows of list, update, release, cancel, review and create describe the new responses", () => {
    const tools = section("Tools");
    expect(tools).not.toBe("");
    const row = (t: string): string => rowStarting(tools, `\`${t}\``);
    const list = row("handoff_list");
    expect(list).toContain("total");
    expect(list).toContain("offset");
    expect(list).toContain("detail");
    expect(list).toContain("claimBy");
    expect(row("handoff_update")).toContain("leaseUntil");
    for (const t of ["handoff_release", "handoff_cancel", "handoff_review"]) {
      expect(row(t)).toContain("id");
      expect(row(t)).toContain("status");
      expect(row(t)).toMatch(/\{ ?id, status ?\}/);
    }
    const create = row("handoff_create");
    for (const k of ["id", "title", "status", "warnings", "preexisting"]) expect(create).toContain(k);
  });
});

const CURSOR_MCP_SHA256 = "66f5629c12c9956659ff4fb9930675aff3352a6858b091cdee91f259f3b30c76";
