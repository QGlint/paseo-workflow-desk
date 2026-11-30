import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile, readFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { graphSchema, receiptSchema, type GraphNode, type Graph, type Receipt } from "../shared/contracts.ts";
import { executionGraph, feedbackFor, validateRunnableGraph } from "../server/graph.ts";
import { Jobs } from "../server/jobs.ts";
import { WorkspaceKnowledge } from "../server/knowledge.ts";
import { ProjectBatches } from "../server/project-batches.ts";
import { projectProfile } from "../server/projects.ts";
import { saveDocument, type WorkspaceScope } from "../server/storage.ts";
import { Workflows } from "../server/workflow.ts";

const node = (id: string, kind: string, data: Partial<GraphNode["data"]> = {}): GraphNode => ({ id, kind, data: { label: id, ...data } });
const link = (source: string, target: string, type?: "pass" | "fail") => ({
  id: randomUUID(), source, target, sourceHandle: "flow-out", targetHandle: "flow-in",
  ...(type ? { condition: { type } } : {}),
});
function graph(nodes: GraphNode[], lines: Graph["lines"]) {
  return graphSchema.parse({ id: "graph", name: "Acceptance", nodes, lines });
}
function mock() {
  const notifications: string[] = [];
  const created: { agentId: string; idempotencyKey: string; parent: string; prompt: string }[] = [];
  const paseo = {
    agents: { ref: (agentId: string) => ({
      refresh: async () => agentId === "parent" ? { agent: { id: "parent", workspaceId: "workspace", provider: "codex", model: "gpt" } } : null,
      send: async (text: string) => { notifications.push(text); },
      timeline: { refetch: async () => ({ entries: [] }) },
    }) },
    workspaces: { ref: (id: string) => {
      assert.equal(id, "workspace");
      return { agents: { create: async (value: typeof created[number]) => { created.push(value); } } };
    } },
  } as unknown as PaseoApi;
  return { paseo, notifications, created };
}
async function check<T>(read: () => Promise<T>, predicate: (value: T) => boolean) {
  for (let count = 0; count < 160; count++) {
    const value = await read();
    if (predicate(value)) return value;
    await wait(20);
  }
  assert.fail(`condition not reached: ${JSON.stringify(await read())}`);
}
async function setup(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "workflow-desk-test-"));
  const scope: WorkspaceScope = { id: "workspace", cwd, directory: join(cwd, "state") };
  const jobs = new Jobs(() => {});
  const engine = new Workflows(jobs, () => {});
  t.after(async () => { engine.stop(); await jobs.stop(); await rm(cwd, { recursive: true, force: true }); });
  return { scope, jobs, engine, ...mock() };
}

test("parallel command and external job join, approval, mirrored receipt, and restart preserve one notification", async (t) => {
  const { scope, jobs, engine, paseo, notifications } = await setup(t);
  await writeFile(join(scope.cwd, "policy.txt"), "frozen");
  const template = await engine.writeTemplate(scope, graph([
    node("start", "start"), node("command", "command", { command: "check", evidence: ["evidence.txt"] }),
    node("remote", "external"), node("gate", "join", { notify: true }),
    node("approve", "approval"), node("end", "end"),
  ], [
    link("start", "command"), link("start", "remote"), link("command", "gate"), link("remote", "gate"),
    link("gate", "approve"), link("approve", "end"),
  ]));
  template.graph.inputs = ["policy.txt"];
  const saved = await engine.writeTemplate(scope, template.graph, template.id, template.revision);
  const args = { runId: randomUUID(), templateId: saved.id, revision: saved.revision, parentId: "parent" };
  const config = { maxConcurrent: 2, commands: { check: { executable: process.execPath, args: [
    "-e", 'setTimeout(() => require("node:fs").writeFileSync("evidence.txt", "checked"), 320)',
  ], allowNodeArgs: false } } };
  await jobs.watchReceipts(scope, (job) => engine.queuePump(scope, paseo, job.runId));
  await Promise.all([engine.start(scope, paseo, args, config), engine.start(scope, paseo, args, config)]);
  const active = await check(() => jobs.list(scope), (work) => work.length === 2 && work.some((job) => Boolean(job.pid)));
  const command = active.find((job) => job.type === "command")!;
  assert.ok(command.pid);
  const remote = active.find((job) => job.type === "external")!;
  assert.equal(remote.status, "waiting");
  const handoff = JSON.parse(await readFile(join(remote.directory, "handoff.json"), "utf8"));
  assert.equal(handoff.receiptFile, remote.receiptFile);
  await saveDocument(handoff.progressFile, { pid: process.pid, executionHost: "test-supervisor", startedAt: new Date().toISOString() });
  const running = await check(() => jobs.get(scope, remote.id), (item) => item?.status === "running");
  assert.equal(running?.pid, process.pid);
  assert.equal(notifications.length, 0);
  const receipt = receiptSchema.parse({ exitCode: 0, gate: "pass", summary: "verified" });
  await writeFile(remote.receiptFile! + ".tmp", JSON.stringify(receipt));
  await rename(remote.receiptFile! + ".tmp", remote.receiptFile!);
  const gate = await check(() => engine.getRun(scope, args.runId), (run) => run?.nodes.some((n) => n.status === "approval") ?? false);
  assert.equal(gate!.context?.inputs[0]?.path, "policy.txt");
  assert.equal(notifications.length, 1);
  assert.match(notifications[0], /pass=2 fail=0/);
  assert.match(await readFile(join(scope.directory, "summaries", args.runId + ".json"), "utf8"), /evidence\.txt/);
  const finished = await jobs.submit(scope, remote.id, receipt);
  assert.equal(finished.status, "completed");
  assert.equal(finished.pid, process.pid);
  const restarted = new Workflows(jobs, () => {});
  t.after(() => restarted.stop());
  await restarted.recover(scope, paseo, args.runId);
  await restarted.control(scope, paseo, args.runId, "approve", "approve");
  await check(() => restarted.getRun(scope, args.runId), (run) => run?.status === "completed");
  assert.equal(notifications.length, 1);
  assert.equal((await jobs.list(scope)).length, 2);
});

test("external exit zero with failed gate takes failure branch without notification", async (t) => {
  const { scope, jobs, engine, paseo, notifications } = await setup(t);
  const template = await engine.writeTemplate(scope, graph([
    node("start", "start"), node("a", "external"), node("b", "external"), node("gate", "join"), node("end", "end"),
  ], [link("start", "a"), link("start", "b"), link("a", "gate"), link("b", "gate"), link("gate", "end", "fail")]));
  const run = await engine.start(scope, paseo, { runId: randomUUID(), templateId: template.id, revision: 1, parentId: "parent" },
    { maxConcurrent: 2, commands: {} });
  const work = await check(() => jobs.list(scope), (items) => items.length === 2);
  for (const job of work) {
    const receipt: Receipt = { exitCode: 0, gate: job.nodeId === "a" ? "fail" : "pass", summary: job.nodeId, evidence: [] };
    await jobs.submit(scope, job.id, receipt);
    engine.queuePump(scope, paseo, run.id);
  }
  const done = await check(() => engine.getRun(scope, run.id), (value) => value?.status === "completed");
  assert.equal(done?.nodes.find((n) => n.id === "gate")?.status, "failed");
  assert.equal(notifications.length, 0);
});

test("aliases share one role and explicit feedback carries a finite budget", () => {
  const input = graph([
    node("start", "start"), node("designer", "agent", { retryLimit: 2 }),
    { ...node("alias", "proxy"), proxySourceId: "designer" }, node("reviewer", "agent"), node("end", "end"),
  ], [link("start", "alias"), link("designer", "reviewer"), link("reviewer", "alias", "fail"), link("reviewer", "end", "pass")]);
  validateRunnableGraph(input);
  const mapped = executionGraph(input);
  assert.equal(mapped.nodes.filter((n) => n.kind === "agent").length, 2);
  assert.equal(feedbackFor(mapped, "reviewer")?.root.id, "designer");
  assert.deepEqual(feedbackFor(mapped, "reviewer")?.ids, ["designer", "reviewer"]);
});

test("concurrent Codex children are fresh, same-workspace, and an uncertain turn is not redispatched", async (t) => {
  const { scope, jobs, engine, paseo, created } = await setup(t);
  const template = await engine.writeTemplate(scope, graph([
    node("start", "start"), node("a", "agent", { content: "first assignment" }),
    node("b", "agent", { content: "second assignment" }), node("gate", "join"), node("end", "end"),
  ], [link("start", "a"), link("start", "b"), link("a", "gate"), link("b", "gate"), link("gate", "end")]));
  const run = await engine.start(scope, paseo, { runId: randomUUID(), templateId: template.id, revision: 1, parentId: "parent" },
    { maxConcurrent: 2, commands: {} });
  await check(() => engine.getRun(scope, run.id), (value) => value?.nodes.filter((n) => n.status === "running").length === 2);
  assert.equal(created.length, 2);
  assert.ok(created.every((child) => child.parent === "parent" && child.prompt.includes("Frozen revision:")));
  assert.notEqual(created[0].agentId, created[1].agentId);
  engine.stop();
  const restarted = new Workflows(jobs, () => {});
  t.after(() => restarted.stop());
  await restarted.recover(scope, paseo, run.id);
  assert.equal((await restarted.getRun(scope, run.id))?.status, "review");
  assert.equal(created.length, 2);
});

test("workspace knowledge carries over the improved flow's Chinese search", async (t) => {
  const { scope } = await setup(t);
  const knowledge = new WorkspaceKnowledge();
  await knowledge.capture(scope, {
    kind: "error_lesson", problem: "验证门禁缺少回执", rootCause: "作业异常结束", resolution: "先读取失败报告",
  }, "test");
  const result = await knowledge.recall(scope, { action: "recall", query: "验证门禁" });
  assert.equal(result.hits?.length, 1);
});

test("cancel waits for the real process exit and prevents downstream nodes", async (t) => {
  const { scope, jobs, engine, paseo } = await setup(t);
  const template = await engine.writeTemplate(scope, graph([
    node("start", "start"), node("slow", "command", { command: "slow" }), node("end", "end"),
  ], [link("start", "slow"), link("slow", "end")]));
  const run = await engine.start(scope, paseo, { runId: randomUUID(), templateId: template.id, revision: 1, parentId: "parent" },
    { maxConcurrent: 2, commands: { slow: { executable: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], allowNodeArgs: false } } });
  const [job] = await check(() => jobs.list(scope), (work) => Boolean(work[0]?.pid));
  assert.equal((await jobs.get(scope, job.id))?.finishedAt, undefined);
  await engine.control(scope, paseo, run.id, "cancel");
  const end = await check(() => engine.getRun(scope, run.id), (value) => value?.status === "canceled");
  const stopped = await jobs.get(scope, job.id);
  assert.equal(stopped?.status, "canceled");
  assert.ok(stopped?.finishedAt);
  assert.equal(end?.nodes.find((state) => state.id === "end")?.status, "canceled");
});

test("declared receipt fingerprint deduplicates mirrored results and rejects changed outcomes", async (t) => {
  const { scope, jobs } = await setup(t);
  await writeFile(join(scope.cwd, "proof.txt"), "proof");
  const id = randomUUID();
  await jobs.begin(scope, { id, runId: randomUUID(), nodeId: "check", attempt: 1, type: "external", tool: "external" }, null, () => {});
  const original = receiptSchema.parse({ exitCode: 0, gate: "pass", summary: "first", evidence: ["proof.txt"], resultSha256: "a".repeat(64) });
  const first = await jobs.submit(scope, id, original);
  const mirror = await jobs.submit(scope, id, { ...original, summary: "mirror copy" });
  assert.deepEqual(JSON.parse(JSON.stringify(first)), JSON.parse(JSON.stringify(mirror)));
  await assert.rejects(() => jobs.submit(scope, id, { ...original, gate: "fail" }), /不能覆盖/);
});

test("ordinary chat batches wait for all members, reject other recipients, and resume without duplicate callbacks", async (t) => {
  const { scope, paseo, notifications } = await setup(t);
  const first = new ProjectBatches();
  const resumed = new ProjectBatches();
  t.after(() => Promise.all([first.stop(), resumed.stop()]));
  await writeFile(join(scope.cwd, "config.txt"), "xc7");
  const input = { batchId: randomUUID(), label: "Independent", configuration: "xc7", members: ["rtl", "simulation"], inputs: ["config.txt"] };
  const batch = await first.create(scope, "parent", "policy", "reports", input);
  assert.deepEqual(await first.create(scope, "parent", "policy", "reports", input), batch);
  await assert.rejects(first.create(scope, "other", "policy", "reports", input), /已绑定/);
  await assert.rejects(first.status(scope, "other", input.batchId), /没有这个轮次/);
  await saveDocument(batch.members[0].receiptFile, { exitCode: 0, gate: "pass", summary: "rtl", evidence: ["config.txt"] });
  await first.scan(scope, paseo);
  assert.equal(notifications.length, 0);
  await first.stop();
  await saveDocument(batch.members[1].receiptFile, { exitCode: 7, gate: "fail", summary: "sim", evidence: ["config.txt"], firstFailure: "config.txt" });
  await Promise.all([resumed.scan(scope, paseo), resumed.scan(scope, paseo)]);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].split("\n").length, 3);
  assert.equal(notifications[0].split("\n")[2], batch.summaryFile);
  const result = await resumed.status(scope, "parent", input.batchId);
  assert.equal(result.batch.status, "sent");
  assert.deepEqual(result.summary, { batchId: input.batchId, passed: 1, failed: 1, unknown: 0, firstFailure: "config.txt" });
  await resumed.scan(scope, paseo);
  assert.equal(notifications.length, 1);
});

test("linked worktrees inherit project policy and template inputs freeze independently of saved templates", async (t) => {
  const { scope, engine, paseo } = await setup(t);
  const git = (...args: string[]) => execFileSync("git", ["-C", scope.cwd, ...args], { stdio: "ignore" });
  git("init", "-q");
  await writeFile(join(scope.cwd, "bundle.tar"), "candidate");
  git("add", "bundle.tar");
  git("-c", "user.name=Test", "-c", "user.email=local@example.invalid", "commit", "-qm", "candidate");
  const checkout = join(scope.cwd, "linked");
  git("worktree", "add", "--detach", checkout);
  const template = { id: randomUUID(), revision: 2,
    graph: graph([node("start", "start"), node("approve", "approval"), node("end", "end")], [
      link("start", "approve"), link("approve", "end"),
    ]) };
  await mkdir(join(scope.cwd, ".paseo"));
  await writeFile(join(scope.cwd, ".paseo", "workflow-desk.json"), JSON.stringify({ version: 1, name: "Candidate", templates: [template] }));
  const profile = await projectProfile(checkout);
  assert.equal(profile?.root, scope.cwd);
  assert.equal(profile?.templates[0].id, template.id);
  assert.equal(await projectProfile(tmpdir()), null);
  const linkedScope = { ...scope, cwd: checkout };
  const options = { runId: randomUUID(), templateId: template.id, revision: 2, parentId: "parent", inputs: ["bundle.tar"] };
  const run = await engine.start(linkedScope, paseo, options, { commands: {}, maxConcurrent: 1 }, profile?.templates[0]);
  assert.equal(run.context?.inputs[0].path, "bundle.tar");
  assert.equal((await engine.listTemplates(linkedScope)).length, 0);
  await assert.rejects(engine.start(linkedScope, paseo, { ...options, inputs: [] }, { commands: {}, maxConcurrent: 1 }, template), /已绑定/);
  await check(() => engine.getRun(linkedScope, run.id), (value) => value?.nodes.some((stage) => stage.status === "approval") ?? false);
});
