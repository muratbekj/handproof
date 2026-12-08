import * as fs from "node:fs";
import * as path from "node:path";
import { loadConfig } from "../../src/config";
import { openService } from "../../src/service/open";
import { DEMO_CONFIG, criteriaFor, implementHandoffInput } from "./phase2Setup";
import { resolvePaths, AGENTS, writeConfig } from "./serviceSetup";
import { testEnv } from "./env";
import type { TmpRepo } from "./tmpRepo";

// usage: verifyStatsThrowWorker.ts <repoDir>. Runs create, claim and submit with diffStats mocked to throw.
const dir = Bun.argv[2];
if (dir === undefined) throw new Error("usage: verifyStatsThrowWorker.ts <repoDir>");
const paths = resolvePaths({ dir } as TmpRepo, testEnv());
writeConfig(paths, DEMO_CONFIG);
const config = loadConfig(paths);
const planner = openService({ paths, config, agent: AGENTS.planner });
const created = planner.service.create(
  implementHandoffInput([{ id: "ac1", description: "Auth ok file exists.", check: "test" }]),
);
if (!created.ok) throw new Error(`create failed: ${JSON.stringify(created.error)}`);
const id = created.value.handoff.id;
planner.close();
const worker = openService({ paths, config, agent: AGENTS.cursorImpl });
const claimed = worker.service.claim(id);
if (!claimed.ok) throw new Error("claim failed");
fs.mkdirSync(path.join(dir, "src", "auth"), { recursive: true });
fs.writeFileSync(path.join(dir, "src", "auth", "ok.txt"), "ok\n");
const sub = await worker.service.submit(id, { summary: "Added the auth ok marker under src/auth, inside the scope.", criteria: criteriaFor(["ac1"]) });
if (!sub.ok) throw new Error(`submit failed: ${JSON.stringify(sub.error)}`);
const v = sub.value.verification;
process.stdout.write(
  JSON.stringify({
    status: sub.value.handoff.status,
    passed: v.passed,
    base: v.scope.base,
    files: v.scope.files,
    hasStats: Object.hasOwn(v.scope, "stats"),
  }),
);
worker.close();
