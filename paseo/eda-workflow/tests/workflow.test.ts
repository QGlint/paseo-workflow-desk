import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { nodeIdentity, nodeMetadataKey, type Graph } from "../shared/contracts.ts";
import { generateProject, importProject, WorkspaceEda } from "../server/eda.ts";
import { validateRunnableGraph } from "../server/graph.ts";
import { WorkspaceKnowledge } from "../server/knowledge.ts";
import type { WorkspaceScope } from "../server/storage.ts";
import { Workflows } from "../server/workflow.ts";

async function workspace(): Promise<WorkspaceScope> {
  const root = await mkdtemp(join(tmpdir(), "paseo-workflow-test-"));
  const cwd = join(root, "workspace");
  await mkdir(cwd);
  return { id: randomUUID(), cwd, directory: join(root, "data") };
}

async function eventually(check: () => Promise<boolean>): Promise<void> {
  for (let count = 0; count < 150; count++) {
    if (await check()) return;
    await delay(25);
  }
  throw new Error("Condition did not settle");
}

const flow = {
  id: "flow-fixture", name: "Test graph", mode: "mode1",
  nodes: [
    { id: "start", kind: "start", data: { label: "启动" } },
    { id: "inspect", kind: "agent", data: { label: "Inspect" } },
    { id: "repair", kind: "agent", data: { label: "Repair" } },
    { id: "end", kind: "end", data: { label: "结束" } },
  ],
  lines: [
    { id: "a", source: "start", target: "inspect" },
    { id: "b", source: "inspect", target: "repair", condition: { type: "fail" } },
    { id: "c", source: "inspect", target: "end", condition: { type: "pass" } },
    { id: "d", source: "repair", target: "end" },
  ].map((line) => ({ ...line, sourceHandle: "flow-out", targetHandle: "flow-in" })),
} satisfies Graph;

test("graph rejects unsupported scheduling while keeping DSH topology", () => {
  validateRunnableGraph(flow);
  assert.throws(() => validateRunnableGraph({
    ...flow,
    lines: [...flow.lines, { id: "cycle", source: "repair", target: "inspect", sourceHandle: "flow-out", targetHandle: "flow-in" }],
  }), /无环/);
});

test("one dispatch per attempt, pause between nodes, fail branch survives restart", async (t) => {
  const scope = await workspace();
  t.after(() => rm(join(scope.cwd, ".."), { recursive: true, force: true }));
  const eda = new WorkspaceEda();
  const templates = new Workflows(eda, () => {});
  const template = await templates.writeTemplate(scope, flow);
  await assert.rejects(templates.writeTemplate(scope, flow, template.id, 0), /模板已被修改/);
  const creates: Parameters<ReturnType<PaseoApi["workspaces"]["ref"]>["agents"]["create"]>[0][] = [];
  const results = new Map<string, string>();
  const pase = {
    agents: {
      ref: (id: string) => id === "parent" ? { refresh: async () => ({ agent: {
        id, model: "test", provider: "codex", workspaceId: scope.id,
      } }) } : {
        refresh: async () => ({ agent: { id, status: "idle", workspaceId: scope.id } }),
        timeline: { refetch: async () => ({ entries: [{
          turnId: id, item: { type: "assistant_message", text: results.get(id) },
        }] }) },
      },
    },
    workspaces: { ref: (id: string) => ({ agents: { create: async (options: typeof creates[number]) => {
      assert.equal(id, scope.id);
      assert.equal(options.parent, "parent");
      assert.equal(options.background, false);
      creates.push(options);
    } } }) },
  } as unknown as PaseoApi;
  const args = { runId: randomUUID(), templateId: template.id, revision: 1, parentId: "parent" };
  await Promise.all([templates.start(scope, pase, args), templates.start(scope, pase, args)]);
  await eventually(async () => creates.length === 1 && (await templates.listRuns(scope))[0].nodes[1].status === "running");
  const inspection = creates[0];
  assert.equal(inspection.idempotencyKey, `${args.runId}/inspect/1`);
  await templates.control(scope, pase, args.runId, "pause");
  results.set(inspection.agentId!, '\n\n---\n\n{"verdict":"fail","summary":"repair requested"}');
  await templates.turnEnded(scope, pase, nodeIdentity.parse(inspection.metadata?.[nodeMetadataKey]), inspection.agentId!, inspection.agentId!, "completed");
  await eventually(async () => (await templates.listRuns(scope))[0].nodes[1].status === "failed");
  assert.equal(creates.length, 1);
  templates.stop();
  const restarted = new Workflows(eda, () => {});
  await restarted.control(scope, pase, args.runId, "resume");
  await eventually(async () => creates.length === 2 && (await restarted.listRuns(scope))[0].nodes[2].status === "running");
  const repair = creates[1];
  assert.match(repair.prompt ?? "", /repair requested/);
  results.set(repair.agentId!, '{"verdict":"pass","summary":"fixed"}');
  await restarted.turnEnded(scope, pase, nodeIdentity.parse(repair.metadata?.[nodeMetadataKey]), repair.agentId!, repair.agentId!, "completed");
  await eventually(async () => (await restarted.listRuns(scope))[0].status === "completed");
  assert.equal(creates.length, 2);
});

test("an uncertain dispatch is held for operator review after restart", async (t) => {
  const scope = await workspace();
  t.after(() => rm(join(scope.cwd, ".."), { recursive: true, force: true }));
  const eda = new WorkspaceEda();
  const engine = new Workflows(eda, () => {});
  const template = await engine.writeTemplate(scope, flow);
  let dispatches = 0;
  const pase = {
    agents: { ref: (id: string) => ({ refresh: async () => id === "parent" ? { agent: {
      id, model: "test", provider: "codex", workspaceId: scope.id,
    } } : null }) },
    workspaces: { ref: () => ({ agents: { create: async () => { dispatches++; } } }) },
  } as unknown as PaseoApi;
  const run = await engine.start(scope, pase, { runId: randomUUID(), templateId: template.id, revision: 1, parentId: "parent" });
  await eventually(async () => (await engine.listRuns(scope))[0].nodes[1].status === "running");
  engine.stop();
  const restarted = new Workflows(eda, () => {});
  await restarted.recover(scope, pase, run.id);
  assert.equal((await restarted.listRuns(scope))[0].nodes[1].status, "review");
  assert.equal(dispatches, 1);
});

test("EDA process evidence, artifact hash, exit and confirmed cancellation", { skip: process.platform === "win32" }, async (t) => {
  const scope = await workspace();
  t.after(() => rm(join(scope.cwd, ".."), { recursive: true, force: true }));
  const eda = new WorkspaceEda();
  t.after(() => eda.stop());
  const exec = join(scope.directory, "..", "mock");
  await writeFile(exec, '#!/bin/sh\nprintf "%s\\n" "$$"\nsleep "$1"\nprintf "fixture\\n" > report.txt\n', { mode: 0o700 });
  eda.setSettings({ commands: { iverilog: exec }, maxConcurrent: 1 });
  const controller = new AbortController();
  const job = await eda.run(scope, "agent-1", { tool: "iverilog", args: ["0.3"], expectedArtifacts: ["report.txt"] },
    false, controller.signal, () => {});
  const live = await eda.get(scope, job.id);
  assert.ok(live.pid);
  assert.doesNotThrow(() => process.kill(live.pid!, 0));
  await assert.rejects(eda.run(scope, "agent-1", { tool: "iverilog", args: ["1"] },
    false, controller.signal, () => {}), /并发上限/);
  await eventually(async () => (await eda.get(scope, job.id)).status === "completed");
  const done = await eda.get(scope, job.id);
  assert.equal(done.artifacts[0].sha256, createHash("sha256").update("fixture\n").digest("hex"));
  assert.equal(done.exitCode, 0);
  assert.equal(done.acceptance.passed, true);
  assert.equal((await eda.read(scope, job.id, "stdout.log", 0)).text.trim(), String(live.pid));
  await assert.rejects(eda.read(scope, job.id, "../../outside", 0));
  const running = await eda.run(scope, "agent-1", { tool: "iverilog", args: ["8"] },
    false, controller.signal, () => {});
  const canceled = await eda.cancel(scope, running.id);
  assert.equal(canceled.status, "cancelled");
  assert.ok(canceled.finishedAt);
});

test("original EDA generator snapshots real fixture inputs and hashes", async (t) => {
  const scope = await workspace();
  t.after(() => rm(join(scope.cwd, ".."), { recursive: true, force: true }));
  await writeFile(join(scope.cwd, "top.sv"), "module top(input clk); endmodule\n");
  await writeFile(join(scope.cwd, "fixture.db"), "test fixture; no EDA tool consumes this\n");
  await importProject(scope, {
    name: "EDA fixture", root: scope.cwd, top: "top",
    metadata: { dft_execution: { source_files: ["top.sv"], target_libraries: ["fixture.db"], clock: "clk", clock_period_ns: 10 } },
  });
  const result = await generateProject(scope, { flowStage: "synthesis" }) as { flowDirectory: string; files: { file: string; sha256: string }[] };
  assert.ok(result.files.length > 3);
  for (const file of result.files) {
    assert.equal(createHash("sha256").update(await readFile(file.file)).digest("hex"), file.sha256);
  }
  const manifest = JSON.parse(await readFile(join(result.flowDirectory, "manifest.json"), "utf8"));
  assert.equal(manifest.schemaVersion, 1);
});

test("workspace knowledge preserves skills, merges lessons and supports Chinese search", async (t) => {
  const scope = await workspace();
  t.after(() => rm(join(scope.cwd, ".."), { recursive: true, force: true }));
  const kb = new WorkspaceKnowledge();
  await kb.capture(scope, { kind: "workflow_skill", name: "eda-check", description: "先检查时序约束", content: "# 查看约束" }, "fixture");
  const lesson = { kind: "error_lesson", problem: "时序约束为空", rootCause: "未读约束", resolution: "添加有效约束" } as const;
  await kb.capture(scope, lesson, "fixture");
  await kb.capture(scope, lesson, "fixture");
  const search = await kb.recall(scope, { action: "recall", query: "时序约束" });
  assert.equal(search.hits?.length, 2);
  assert.equal(search.hits?.find((hit) => hit.kind === "error_lesson")?.occurrences, 2);
  const readback = await new WorkspaceKnowledge().recall(scope, { action: "read", ids: ["wf-eda-check"] });
  assert.match(String(readback.entries?.[0].content), /# 查看约束$/);
});
