import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ProtocolError } from "@modelcontextprotocol/client";
import { resolveToolProfile } from "../src/config";
import { HandoffsError } from "../src/errors";
import { HANDOFF_TOOLS, TASK_TOOLS, TOOL_PROFILES, toolsFor, type ToolProfile } from "../src/tools/profiles";
import { BUN } from "./helpers/bun";
import { testEnv } from "./helpers/env";
import { AGENTS, initRepoHandoffs } from "./helpers/serviceSetup";
import { call, openRig, titledInput, createVia, type Rig } from "./helpers/runB";
import { tmpRepo } from "./helpers/tmpRepo";

const PROJECT_ROOT = path.join(import.meta.dir, "..");
const BIN = path.join(PROJECT_ROOT, "src/bin.ts");

const HANDOFF_ORDER = [
  "handoff_create",
  "handoff_list",
  "handoff_get",
  "handoff_claim",
  "handoff_update",
  "handoff_release",
  "handoff_cancel",
  "handoff_submit",
  "handoff_verify",
  "handoff_review",
];
const TASK_ORDER = ["task_create", "task_transition", "task_get", "task_list"];
const IMPLEMENTER = [
  "handoff_claim",
  "handoff_update",
  "handoff_release",
  "handoff_submit",
  "handoff_verify",
  "handoff_get",
  "handoff_list",
];
const PLANNER = ["handoff_create", "handoff_list", "handoff_get", "handoff_cancel", "handoff_review", "handoff_verify"];

/** Property names and `required` of every tool's input schema on a2649ca (before run B). */
const A2649CA_SCHEMAS: Record<string, { props: string[]; required: string[] }> = {
  handoff_create: {
    props: ["kind", "title", "goal", "to", "priority", "context", "constraints", "scope", "task", "acceptance"],
    required: ["kind", "title", "goal", "context", "scope", "acceptance"],
  },
  handoff_list: { props: ["status", "kind", "to", "mine", "task", "limit"], required: [] },
  handoff_get: { props: ["id", "detail"], required: ["id"] },
  handoff_claim: { props: ["id"], required: [] },
  handoff_update: { props: ["id", "note"], required: ["id", "note"] },
  handoff_release: { props: ["id", "reason"], required: ["id", "reason"] },
  handoff_cancel: { props: ["id", "reason"], required: ["id"] },
  handoff_submit: { props: ["summary", "commits", "criteria", "id", "detail"], required: ["summary", "criteria", "id"] }, // run C adds next_step, open_questions (see SUBMIT_RUN_C)
  handoff_verify: { props: ["id", "detail"], required: ["id"] },
  handoff_review: { props: ["id", "decision", "reason"], required: ["id", "decision"] },
  task_create: { props: ["goal", "risk"], required: ["goal"] },
  task_transition: { props: ["id", "to", "payload"], required: ["id", "to", "payload"] },
  task_get: { props: ["id", "detail"], required: ["id"] },
  task_list: { props: ["status", "limit"], required: [] },
};

const TASK_TRANSITION_DESCRIPTION =
  "Move a task you created to its next state with the payload that move requires. The fields each move needs are listed in the README (Tasks); a payload with missing or extra fields returns validation_failed naming them. Gate states move only by a human on the CLI (handproof approve/reject).";

async function names(rig: Rig): Promise<string[]> {
  return (await rig.planner.listTools()).tools.map((t) => t.name);
}

describe("AC39: profiles register the right tools", () => {
  test("toolsFor returns the §9.3.7 order", () => {
    expect([...TOOL_PROFILES]).toEqual(["all", "handoff", "implementer", "planner"]);
    expect([...HANDOFF_TOOLS]).toEqual(HANDOFF_ORDER);
    expect([...TASK_TOOLS]).toEqual(TASK_ORDER);
    expect(toolsFor("all", true)).toEqual([...HANDOFF_ORDER, ...TASK_ORDER]);
    expect(toolsFor("all", false)).toEqual(HANDOFF_ORDER);
    expect(toolsFor("handoff", true)).toEqual(HANDOFF_ORDER);
    // Subsets keep the registration order of HANDOFF_TOOLS.
    expect(toolsFor("implementer", true)).toEqual(HANDOFF_ORDER.filter((n) => IMPLEMENTER.includes(n)));
    expect(toolsFor("planner", true)).toEqual(HANDOFF_ORDER.filter((n) => PLANNER.includes(n)));
  });

  test("createServer with tasks: unset and all → 14 names; handoff → 10; implementer → 7; planner → 6", async () => {
    const expected: [ToolProfile | undefined, string[]][] = [
      [undefined, [...HANDOFF_ORDER, ...TASK_ORDER]],
      ["all", [...HANDOFF_ORDER, ...TASK_ORDER]],
      ["handoff", HANDOFF_ORDER],
      ["implementer", IMPLEMENTER],
      ["planner", PLANNER],
    ];
    for (const [tools, want] of expected) {
      const rig = await openRig(tools === undefined ? {} : { tools });
      try {
        expect((await names(rig)).sort()).toEqual([...want].sort());
      } finally {
        await rig.close();
      }
    }
  });

  test("without tasks: all → the 10 handoff tools", async () => {
    const rig = await openRig({ tools: "all", tasks: false });
    try {
      expect((await names(rig)).sort()).toEqual([...HANDOFF_ORDER].sort());
    } finally {
      await rig.close();
    }
  });
});

describe("AC40: calls outside the profile", () => {
  async function expectNotFound(p: Promise<unknown>): Promise<void> {
    let caught: unknown;
    try {
      await p;
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ProtocolError);
    expect((caught as ProtocolError).code).toBe(-32602);
    expect((caught as ProtocolError).message.toLowerCase()).toContain("not found");
  }

  test("handoff_create under implementer rejects with -32602, and the server keeps working", async () => {
    const rig = await openRig({ tools: "implementer" });
    try {
      await expectNotFound(rig.planner.callTool({ name: "handoff_create", arguments: titledInput(1) }));
      const listed = await call(rig.planner, "handoff_list");
      expect(listed.isError).toBe(false);
      expect(listed.body.total).toBe(0);
    } finally {
      await rig.close();
    }
  });

  test("task_get under handoff rejects with -32602, and the next listed call succeeds", async () => {
    const rig = await openRig({ tools: "handoff" });
    try {
      await expectNotFound(rig.planner.callTool({ name: "task_get", arguments: { id: "t_x" } }));
      await createVia(rig.planner, titledInput(1));
      expect((await call(rig.planner, "handoff_list")).body.total).toBe(1);
    } finally {
      await rig.close();
    }
  });
});

describe("AC37: input schemas", () => {
  test("no $schema key, same property names and required as a2649ca (list gains offset and detail)", async () => {
    const rig = await openRig();
    try {
      const tools = (await rig.planner.listTools()).tools;
      expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(A2649CA_SCHEMAS).sort());
      for (const t of tools) {
        const schema = t.inputSchema as { $schema?: unknown; properties?: Record<string, unknown>; required?: string[]; type?: string };
        expect(schema).not.toHaveProperty("$schema");
        expect(schema.type).toBe("object");
        const want = A2649CA_SCHEMAS[t.name];
        const extra: Record<string, string[]> = {
          handoff_list: ["offset", "detail"],
          // Run C (§10.4.3): submit gains two optional fields.
          handoff_submit: ["next_step", "open_questions"],
          task_get: ["view"],
        };
        const wantProps = [...(want?.props ?? []), ...(extra[t.name] ?? [])];
        expect(Object.keys(schema.properties ?? {}).sort()).toEqual([...wantProps].sort());
        expect([...(schema.required ?? [])].sort()).toEqual([...(want?.required ?? [])].sort());
      }
    } finally {
      await rig.close();
    }
  });

  test("bad arguments still return validation_failed", async () => {
    const rig = await openRig();
    try {
      const cases: [string, Record<string, unknown>][] = [
        ["handoff_create", { title: 5 }],
        ["handoff_update", { id: "h_x" }],
        ["handoff_list", { limit: "many" }],
        ["handoff_get", { id: "h_x", detail: "verbose" }],
        ["task_create", {}],
      ];
      for (const [name, args] of cases) {
        const r = await call(rig.planner, name, args);
        expect(r.isError).toBe(true);
        expect(r.body.error).toBe("validation_failed");
      }
    } finally {
      await rig.close();
    }
  });
});

describe("AC38: descriptions", () => {
  test("task_transition description (§2.8, < 300 chars) and payload property", async () => {
    const rig = await openRig();
    try {
      const t = (await rig.planner.listTools()).tools.find((x) => x.name === "task_transition");
      expect(t?.description).toBe(TASK_TRANSITION_DESCRIPTION);
      expect(TASK_TRANSITION_DESCRIPTION.length).toBeLessThan(300);
      const props = (t?.inputSchema as { properties: Record<string, { description?: string }> }).properties;
      expect(props.payload?.description).toBe("The fields this move requires");
    } finally {
      await rig.close();
    }
  });

  test("tier 1 and tier 2 strings of §9.3.6, character for character", async () => {
    const rig = await openRig();
    try {
      const tools = (await rig.planner.listTools()).tools;
      const tool = (n: string) => tools.find((t) => t.name === n);
      const prop = (n: string, p: string): string | undefined =>
        (tool(n)?.inputSchema as { properties: Record<string, { description?: string }> }).properties[p]?.description;

      expect(tool("handoff_get")?.description).toBe(
        'Get one handoff as { id, status, markdown }, the brief with everything an agent needs. detail: "full" adds the document and every event.',
      );
      expect(tool("task_get")?.description).toBe(
        'Get one task as { id, status, markdown }: timeline, payloads and linked handoffs. detail: "full" adds the task, events and handoffs.',
      );
      expect(tool("handoff_submit")?.description).toBe(
        // Run C (§10.4.7): the `detail` sentence is cut; the property states it.
        "Submit your work on a handoff you hold. Runs the checks and a scope diff (may take minutes); the handoff ends verified or changes_requested. Full check logs are at logPath.",
      );
      expect(tool("handoff_verify")?.description).toBe(
        // Run C (§10.4.7): same cut.
        "Re-run a handoff's checks and scope diff without changing its status (claimant, creator or human); may take minutes.",
      );
      expect(tool("handoff_list")?.description).toBe(
        "List handoffs oldest first as { handoffs, total }, filtered by status, kind, recipient, task or your involvement.",
      );
      expect(prop("handoff_list", "offset")).toBe("Rows to skip (default 0)");
      expect(prop("handoff_list", "detail")).toBe('"brief" (default: id, title, status, to, claimBy) or "full"');
      for (const n of ["handoff_get", "handoff_update", "handoff_release", "handoff_cancel", "handoff_verify", "handoff_submit"]) {
        expect(prop(n, "id")).toBe("Handoff id");
      }
      for (const n of ["task_transition", "task_get"]) expect(prop(n, "id")).toBe("Task id");

      // tier 2 (MJ kept the 10,872 baseline)
      expect(tool("handoff_claim")?.description).toBe(
        "Claim an open handoff and take a lease. Returns { id, status, leaseUntil, markdown }: the brief, working rules and the handoff_submit call to make.",
      );
      expect(tool("handoff_review")?.description).toBe(
        "Accept or reject a verified handoff you created (humans may review any). Reject records the attempt in context.tried.",
      );
      expect(tool("task_create")?.description).toBe("Create a task, one per goal, tracked from research to done.");
      expect(prop("handoff_list", "status")).toBe("Default: all but done and cancelled");
      expect(prop("task_list", "status")).toBe("Default: all but done and cancelled");
      expect(prop("handoff_list", "to")).toBe('Recipient agent name or "any"');
      expect(prop("handoff_list", "mine")).toBe("Created or held by you");
      expect(prop("handoff_list", "task")).toBe("Linked task id (t_…)");
      expect(prop("handoff_get", "detail")).toBe('"brief" (default) or "full"');
      expect(prop("task_get", "detail")).toBe('"brief" (default) or "full"');
      expect(prop("task_get", "view")).toBe('"full" (default) or "resume": short, for a new lead');
      expect(prop("handoff_submit", "criteria")).toBe("One entry per acceptance criterion id");
      expect(prop("handoff_submit", "commits")).toBe("Commit shas");
      expect(prop("task_create", "risk")).toBeDefined();

      // annotations: the 10 write tools drop readOnlyHint:false, every other hint stays
      const writeTools = ["handoff_create", "handoff_claim", "handoff_update", "handoff_release", "handoff_cancel", "handoff_submit", "handoff_verify", "handoff_review", "task_create", "task_transition"];
      for (const n of writeTools) {
        const a = (tool(n) as { annotations?: Record<string, unknown> }).annotations ?? {};
        expect(a).not.toHaveProperty("readOnlyHint");
      }
      for (const n of ["handoff_list", "handoff_get", "task_get", "task_list"]) {
        expect((tool(n) as { annotations?: Record<string, unknown> }).annotations?.readOnlyHint).toBe(true);
      }
    } finally {
      await rig.close();
    }
  });
});

describe("AC41: resolveToolProfile", () => {
  test("unset, empty and blank → all; trimmed value accepted", () => {
    expect(resolveToolProfile({})).toBe("all");
    expect(resolveToolProfile({ HANDPROOF_TOOLS: "" })).toBe("all");
    expect(resolveToolProfile({ HANDPROOF_TOOLS: "  " })).toBe("all");
    expect(resolveToolProfile({ HANDPROOF_TOOLS: " implementer " })).toBe("implementer");
    for (const p of TOOL_PROFILES) expect(resolveToolProfile({ HANDPROOF_TOOLS: p })).toBe(p);
  });

  test("case-sensitive; unknown values throw invalid_env with the raw value", () => {
    for (const raw of ["Implementer", "bogus"]) {
      let caught: unknown;
      try {
        resolveToolProfile({ HANDPROOF_TOOLS: raw });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HandoffsError);
      expect((caught as HandoffsError).code).toBe("invalid_env");
      expect((caught as HandoffsError).message).toBe(
        `HANDPROOF_TOOLS=${raw} is not a tool profile; use one of: all, handoff, implementer, planner`,
      );
    }
  });

  test("serve with HANDPROOF_TOOLS=bogus exits 1 with the exact stderr and creates no database", async () => {
    const repo = tmpRepo();
    try {
      const paths = initRepoHandoffs(repo);
      fs.rmSync(paths.dbPath, { force: true });
      const proc = Bun.spawn([BUN, BIN, "serve"], {
        cwd: PROJECT_ROOT,
        env: testEnv({
          HANDPROOF_REPO: repo.dir,
          HANDPROOF_AGENT: AGENTS.cursorImpl.name,
          HANDPROOF_HARNESS: AGENTS.cursorImpl.harness,
          HANDPROOF_TOOLS: "bogus",
        }),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(code).toBe(1);
      expect(out).toBe("");
      expect(err.trim()).toBe(
        "handproof: invalid_env: HANDPROOF_TOOLS=bogus is not a tool profile; use one of: all, handoff, implementer, planner",
      );
      expect(fs.existsSync(path.join(repo.dir, ".handproof", "handoffs.db"))).toBe(false);
    } finally {
      repo.cleanup();
    }
  });
});

describe("AC42: resources are the same in every profile", () => {
  test("resources and templates listed are identical; task://{id} reads under implementer", async () => {
    const seen: string[] = [];
    for (const tools of TOOL_PROFILES) {
      const rig = await openRig({ tools });
      try {
        const res = (await rig.planner.listResources()).resources.map((r) => r.uri).sort();
        const tpl = (await rig.planner.listResourceTemplates()).resourceTemplates.map((t) => t.uriTemplate).sort();
        expect(res).toContain("handoff://inbox");
        expect(tpl).toEqual(["handoff://{id}", "task://{id}"]);
        seen.push(JSON.stringify([res, tpl]));
        if (tools === "implementer") {
          // The task is created by a full-profile client on the same repo (implementer has no task tools).
          const made = rig.plannerSvc.tasks.create({ goal: "Add rate limiting to POST /login" });
          const id = made.ok ? made.value.id : undefined;
          expect(id).toBeDefined();
          const read = await rig.planner.readResource({ uri: `task://${id}` });
          expect((read.contents[0] as { text: string }).text).toContain(`# Task ${id}`);
        }
      } finally {
        await rig.close();
      }
    }
    expect(new Set(seen).size).toBe(1);
  });
});

describe("AC43: prompts follow the profile (D9)", () => {
  test("registered prompt names per profile", async () => {
    const want: Record<ToolProfile, string[]> = {
      all: ["create", "pickup", "review"],
      handoff: ["create", "pickup", "review"],
      implementer: ["pickup"],
      planner: ["create", "review"],
    };
    for (const [tools, prompts] of Object.entries(want) as [ToolProfile, string[]][]) {
      const rig = await openRig({ tools });
      try {
        const listed = (await rig.planner.listPrompts()).prompts.map((p) => p.name).sort();
        expect(listed).toEqual(prompts);
      } finally {
        await rig.close();
      }
    }
  });
});

describe("AC45a: a failing HANDPROOF_LOG_SIZES probe does not stop serve", () => {
  test("serve logs the failure to stderr and still answers tools/list", async () => {
    const repo = tmpRepo();
    try {
      initRepoHandoffs(repo);
      const proc = Bun.spawn([BUN, "--preload", path.join(import.meta.dir, "preload/size-throws.ts"), BIN, "serve"], {
        cwd: PROJECT_ROOT,
        env: testEnv({
          HANDPROOF_REPO: repo.dir,
          HANDPROOF_AGENT: AGENTS.cursorImpl.name,
          HANDPROOF_HARNESS: AGENTS.cursorImpl.harness,
          HANDPROOF_LOG_SIZES: "1",
        }),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      const rpc = (id: number, method: string, params: unknown): string => `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
      const send = (text: string): void => {
        void proc.stdin.write(text);
      };
      send(rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } }));
      send(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      send(rpc(2, "tools/list", {}));
      void proc.stdin.flush();
      const timer = setTimeout(() => {
        proc.kill();
      }, 20_000);
      // Wait until both responses are on stdout, then close stdin so serve exits.
      const reader = proc.stdout.getReader();
      let out = "";
      while (!out.includes('"id":2')) {
        const { value, done } = await reader.read();
        if (done) break;
        out += new TextDecoder().decode(value);
      }
      void proc.stdin.end();
      const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      clearTimeout(timer);
      expect(out).toContain('"id":2');
      expect(out).toContain("handoff_create");
      expect(err).toContain("handproof: could not measure tool list: probe exploded\n");
      expect(err).not.toContain("tool list is");
      expect(code).toBe(0);
    } finally {
      repo.cleanup();
    }
  }, 30_000);
});

