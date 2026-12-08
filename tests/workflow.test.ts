import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile, readFile, rename, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { graphSchema, receiptSchema, type GraphNode, type Graph, type Receipt } from "../shared/contracts.ts";
import { executionGraph, feedbackFor, validateRunnableGraph } from "../server/graph.ts";
import { Jobs } from "../server/jobs.ts";
import { WorkspaceKnowledge } from "../server/knowledge.ts";
import { reserveRound } from "../server/acceptance.ts";
import { ProjectBatches } from "../server/project-batches.ts";
import { Deliveries } from "../server/deliveries.ts";
import { projectProfile } from "../server/projects.ts";
import { saveDocument, type WorkspaceScope } from "../server/storage.ts";
import { Workflows } from "../server/workflow.ts";
import { saveRole } from "../server/roles.ts";
import { changeTeam, initialTeam, teamView } from "../server/team.ts";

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
  await Promise.all([engine.start(scope, paseo, args, config), engine.start(scope, paseo, args, config)]);
  const active = await check(() => jobs.list(scope), (work) => work.length === 2 && work.some((job) => Boolean(job.pid)));
  const command = active.find((job) => job.type === "command")!;
  assert.ok(command.pid);
  const remote = active.find((job) => job.type === "external")!;
  assert.equal(remote.status, "waiting");
  const handoff = JSON.parse(await check(() => readFile(join(remote.directory, "handoff.json"), "utf8").catch(() => ""), Boolean));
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

test("receipt watchers follow outstanding jobs and replay files written while offline", async (t) => {
  const { scope, jobs } = await setup(t);
  const watchCount = () => process.getActiveResourcesInfo().filter((type) => type === "FSEventWrap").length;
  const baseline = watchCount();
  const idle = { ...scope, directory: join(scope.directory, "idle") };
  await jobs.watchReceipts(idle, () => {});
  await assert.rejects(stat(join(idle.directory, "receipts")), { code: "ENOENT" });
  assert.equal(watchCount(), baseline);

  const first = randomUUID();
  const second = randomUUID();
  const begin = (id: string) => jobs.begin(scope, {
    id, runId: randomUUID(), nodeId: "external", attempt: 1, type: "external", tool: "external",
  }, null, () => {});
  await begin(first);
  await jobs.watchReceipts(scope, () => {}, first);
  await begin(second);
  await Promise.all([jobs.watchReceipts(scope, () => {}, second), jobs.watchReceipts(scope, () => {})]);
  assert.equal(watchCount(), baseline + 1);
  await jobs.stop();
  await check(async () => watchCount(), (count) => count === baseline);

  const receipt = receiptSchema.parse({ exitCode: 0, gate: "pass", summary: "verified" });
  const path = (await jobs.get(scope, first))!.receiptFile!;
  await saveDocument(path, receipt);
  const restarted = new Jobs(() => {});
  t.after(() => restarted.stop());
  const reported: string[] = [];
  await restarted.watchReceipts(scope, ({ id }) => { reported.push(id); });
  assert.deepEqual(reported, [first]);
  assert.equal((await restarted.get(scope, first))?.status, "completed");
  assert.equal(watchCount(), baseline + 1);
  await restarted.submit(scope, second, receipt);
  await check(async () => watchCount(), (count) => count === baseline);
  await restarted.watchReceipts(scope, () => {});
  assert.equal(watchCount(), baseline);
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
  const changed: string[] = [];
  const first = new ProjectBatches((id) => { changed.push(id); });
  const resumed = new ProjectBatches();
  t.after(() => Promise.all([first.stop(), resumed.stop()]));
  await writeFile(join(scope.cwd, "config.txt"), "xc7");
  const input = { batchId: randomUUID(), label: "Independent", configuration: "xc7", members: ["rtl", "simulation", "wrapped-tool"], inputs: ["config.txt"] };
  const batch = await first.create(scope, "parent", "policy", "reports", input);
  assert.deepEqual(await first.create(scope, "parent", "policy", "reports", input), batch);
  await assert.rejects(first.create(scope, "other", "policy", "reports", input), /已绑定/);
  await assert.rejects(first.status(scope, "other", input.batchId), /没有这个轮次/);
  await saveDocument(batch.members[0].receiptFile, { exitCode: 0, gate: "pass", summary: "rtl", evidence: ["config.txt"] });
  await first.scan(scope, paseo);
  assert.equal(notifications.length, 0);
  assert.deepEqual((await first.list(scope))[0].members.map(({ result }) => result?.status), ["completed", undefined, undefined]);
  assert.deepEqual(changed, [scope.id, scope.id]);
  await first.scan(scope, paseo);
  assert.equal(changed.length, 2);
  await first.stop();
  await saveDocument(batch.members[1].receiptFile, { exitCode: 7, gate: "fail", summary: "sim", evidence: ["config.txt"], firstFailure: "config.txt" });
  await resumed.scan(scope, paseo);
  assert.equal(notifications.length, 0);
  await saveDocument(batch.members[2].receiptFile, { exitCode: null, supervisor: { exitCode: 143 }, gate: "pass", summary: "Wrapped tool" });
  await Promise.all([resumed.scan(scope, paseo), resumed.scan(scope, paseo)]);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].split("\n").length, 3);
  assert.equal(notifications[0].split("\n")[2], batch.summaryFile);
  const result = await resumed.status(scope, "parent", input.batchId);
  assert.equal(result.batch.status, "sent");
  assert.deepEqual(result.summary, { batchId: input.batchId, passed: 1, failed: 1, unknown: 1, firstFailure: "config.txt" });
  const [visible] = await resumed.list(scope);
  assert.equal(visible.recipient, "parent");
  assert.equal(visible.summaryFile, batch.summaryFile);
  assert.deepEqual(visible.members.map(({ result }) => result?.status), ["completed", "failed", "review"]);
  await saveDocument(join(scope.directory, "project-batches", `${input.batchId}.json`), { ...result.batch, progress: undefined });
  assert.deepEqual((await resumed.list(scope))[0], visible);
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

test("managed round is unique across checkouts and needs genuine prerequisites and human approval", async (t) => {
  const { scope, jobs, engine, paseo, notifications } = await setup(t);
  const git = (...args: string[]) => execFileSync("git", ["-C", scope.cwd, ...args], { stdio: "ignore" });
  git("init", "-q");
  await writeFile(join(scope.cwd, "candidate.tar"), "frozen");
  git("add", "candidate.tar");
  git("-c", "user.name=Test", "-c", "user.email=local@example.invalid", "commit", "-qm", "candidate");
  const checkout = join(scope.cwd, "linked");
  git("worktree", "add", "--detach", checkout);
  const stages = [node("start", "start"), node("rtl", "external"), node("verify", "external"), node("gate", "join", { notify: true }),
    node("review", "approval"), node("vivado", "external"), node("end", "end")];
  const template = { id: randomUUID(), revision: 1,
    graph: graph(stages, [link("start", "rtl"), link("start", "verify"), link("rtl", "gate"), link("verify", "gate"), link("gate", "review"),
      link("review", "vivado"), link("vivado", "end")]) };
  await mkdir(join(scope.cwd, ".paseo"));
  const runner = join(scope.cwd, ".paseo/runner.mjs");
  await writeFile(runner, `import { readFileSync, writeFileSync } from "node:fs";
    const contract = JSON.parse(readFileSync(process.argv[3], "utf8"));
    writeFileSync(contract.outputDirectory + "/result.json", JSON.stringify(contract));
  `);
  await writeFile(join(scope.cwd, ".paseo/workflow-desk.json"), JSON.stringify({
    version: 1, name: "Managed", reports: "reports", templates: [template],
    acceptance: { templateId: template.id, executor: process.execPath, runner: ".paseo/runner.mjs", configuration: { part: "xc7" },
      requiresArtifact: true, stages: {
        rtl: { mode: "rtl", evidence: ["result.json"] }, verify: { mode: "verify", evidence: ["result.json"] },
        vivado: { mode: "estimate", evidence: ["result.json"], prerequisites: ["rtl", "verify"], approval: "review" },
      } },
  }));
  const profile = (await projectProfile(scope.cwd))!;
  const linkedScope = { id: "other-workspace", cwd: checkout, directory: join(scope.cwd, "other-state") };
  const request = { roundKey: "Nexum-DDR11", artifact: "candidate.tar", parentId: "parent" };
  const [first, second] = await Promise.all([reserveRound(scope, profile, template, request),
    reserveRound(linkedScope, profile, template, { ...request, parentId: "another-chat" })]);
  assert.equal(first.id, second.id);
  assert.equal(first.workspaceId, second.workspaceId);
  const alias = await reserveRound(linkedScope, profile, template, { ...request, roundKey: "same-candidate-alias", parentId: "another-chat" });
  assert.equal(alias.id, first.id);
  assert.equal(alias.parentId, first.parentId);
  assert.equal(first.acceptance.policy.agentsCommit, undefined);
  await writeFile(join(checkout, "candidate.tar"), "changed candidate");
  await assert.rejects(reserveRound(linkedScope, profile, template, request), /已绑定/);

  const owner = first.workspaceId === scope.id ? scope : linkedScope;
  if (owner === linkedScope) await writeFile(join(checkout, "candidate.tar"), "frozen");
  const result = await engine.start(owner, paseo, { runId: first.id, templateId: template.id, parentId: first.parentId,
    revision: template.revision, inputs: first.inputs }, { maxConcurrent: 2, commands: {} }, template, first);
  const gate = await check(() => engine.getRun(owner, result.id), (value) => value?.nodes.some((stage) => stage.status === "approval") ?? false);
  assert.equal(gate?.nodes.find(({ id }) => id === "vivado")?.status, "pending");
  assert.equal(notifications.length, 0);
  const preflight = await jobs.list(owner);
  assert.equal(preflight.length, 2);
  const rtl = preflight.find((job) => job.nodeId === "rtl")!;
  assert.equal(rtl.receipt?.authorization?.roundId, first.id);
  assert.equal(rtl.receipt?.authorization?.configuration.part, "xc7");
  await assert.rejects(jobs.submit(owner, rtl.id, { gate: "pass", exitCode: 0, summary: "forged", evidence: [] }), /手动回执/);

  // Replacing an accepted receipt's evidence prevents the final process from launching.
  const evidence = join(owner.cwd, rtl.receipt!.evidence[0]);
  const original = await readFile(evidence);
  await writeFile(evidence, "tampered");
  await engine.control(owner, paseo, result.id, "approve", "review");
  const uncertain = await check(() => engine.getRun(owner, result.id), (value) => value?.status === "review");
  assert.match(uncertain?.nodes.find(({ id }) => id === "vivado")?.issue ?? "", /前置回执证据已变化/);
  assert.equal((await jobs.list(owner)).length, 2);
  await writeFile(evidence, original);
  await engine.control(owner, paseo, result.id, "retry", "vivado");
  await check(() => engine.getRun(owner, result.id), (value) => value?.notifications.round === "sent");
  const final = (await jobs.list(owner)).find(({ nodeId }) => nodeId === "vivado")!;
  assert.equal(final.receipt?.authorization?.prerequisites.length, 2);
  assert.equal(final.receipt?.authorization?.approval?.nodeId, "review");
  assert.equal(notifications.length, 1);

  const restarted = new Workflows(jobs, () => {});
  t.after(() => restarted.stop());
  await restarted.recover(owner, paseo, result.id);
  assert.equal(notifications.length, 1);
});

test("supervisor status stays separate from tool exit and gate status", async (t) => {
  const { scope, jobs } = await setup(t);
  const runId = randomUUID();
  const supervisor = { exitCode: 143, signal: "SIGTERM" };
  for (const [exitCode, gate, status] of [
    [null, "pass", "review"], [0, "pass", "completed"], [7, "pass", "failed"],
    [0, "fail", "failed"], [null, "unknown", "review"],
  ] as const) {
    const id = randomUUID();
    await jobs.begin(scope, { id, runId, nodeId: "tool", attempt: 1, type: "external", tool: "mock" }, null, () => {});
    const result = await jobs.submit(scope, id, { exitCode, processName: "xrun", supervisor, gate, summary: "Checked",
      evidence: [], resultSha256: "1".repeat(64) });
    assert.equal(result.status, status);
    assert.deepEqual(result.receipt?.supervisor, supervisor);
    assert.equal(result.receipt?.exitCode, exitCode);
  }
});

test("reassessment preserves the original receipt, invalidates the failed join, and never resends its callback", async (t) => {
  const { scope, engine, jobs, paseo, notifications } = await setup(t);
  await writeFile(join(scope.cwd, "acceptance.json"), '{"passed":true}');
  const template = await engine.writeTemplate(scope, graph([
    node("start", "start"), node("xrun", "external"), node("oa", "external"), node("joint", "join", { notify: true }), node("end", "end"),
  ], [link("start", "xrun"), link("start", "oa"), link("xrun", "joint"), link("oa", "joint"), link("joint", "end")]));
  const run = await engine.start(scope, paseo, { runId: randomUUID(), templateId: template.id, revision: 1, parentId: "parent" },
    { maxConcurrent: 2, commands: {} });
  const initial = await check(() => jobs.list(scope), (work) => work.length === 2);
  const xrun = initial.find((job) => job.nodeId === "xrun")!;
  const oa = initial.find((job) => job.nodeId === "oa")!;
  await jobs.submit(scope, xrun.id, { exitCode: 143, gate: "fail", summary: "Legacy wrapper exit", evidence: ["acceptance.json"] });
  await jobs.submit(scope, oa.id, { exitCode: 0, gate: "pass", summary: "Structure verified", evidence: [] });
  engine.queuePump(scope, paseo, run.id);
  await check(() => engine.getRun(scope, run.id), (state) => state?.status === "failed");
  assert.equal(notifications.length, 1);
  const correction: Receipt = { exitCode: null, processName: "xrun", gate: "pass",
    summary: "Acceptance passed; the tool exit was not observed.", evidence: ["acceptance.json"] };
  await assert.rejects(engine.reviewExternal(scope, xrun.id, correction), /原退出码/);
  correction.supervisor = { exitCode: 143, signal: "SIGTERM" };
  const corrected = await engine.reviewExternal(scope, xrun.id, correction);
  assert.equal(corrected.status, "review");
  assert.equal(corrected.nodes.find(({ id }) => id === "xrun")?.status, "review");
  assert.equal(corrected.nodes.find(({ id }) => id === "joint")?.status, "pending");
  assert.equal(corrected.nodes.find(({ id }) => id === "oa")?.status, "passed");
  assert.equal((await jobs.get(scope, xrun.id))?.receipt?.exitCode, 143);
  assert.equal(corrected.receiptReviews?.[xrun.id].receipt.supervisor?.exitCode, 143);
  assert.equal(corrected.receiptReviews?.[xrun.id].receipt.exitCode, null);
  assert.deepEqual((await engine.reviewExternal(scope, xrun.id, correction)).receiptReviews, corrected.receiptReviews);
  const restarted = new Workflows(jobs, () => {});
  t.after(() => restarted.stop());
  await restarted.recover(scope, paseo, run.id);
  const final = await restarted.reviewExternal(scope, xrun.id, { ...correction, exitCode: 0 });
  assert.equal(final.status, "completed");
  assert.equal(notifications.length, 1);
  assert.equal((await jobs.list(scope)).length, 2);
});

test("joint callback waits for bundled work and counts a missing tool exit as review", async (t) => {
  const { scope, engine, jobs, paseo, notifications } = await setup(t);
  const template = await engine.writeTemplate(scope, graph([
    node("start", "start"), node("a", "external"), node("b", "external"), node("joint", "join", { notify: true }), node("end", "end"),
  ], [link("start", "a"), link("start", "b"), link("a", "joint"), link("b", "joint"), link("joint", "end")]));
  const run = await engine.start(scope, paseo, { runId: randomUUID(), templateId: template.id, revision: 1, parentId: "parent" },
    { maxConcurrent: 2, commands: {} });
  const initial = await check(() => jobs.list(scope), (work) => work.length === 2);
  await jobs.submit(scope, initial[0].id, { exitCode: null, supervisor: { exitCode: 143 }, gate: "pass", summary: "Gates passed", evidence: [] });
  engine.queuePump(scope, paseo, run.id);
  await check(() => engine.getRun(scope, run.id), (value) => value?.status === "review");
  assert.equal(notifications.length, 0);
  await jobs.submit(scope, initial[1].id, { exitCode: 0, gate: "pass", summary: "Verified", evidence: [] });
  engine.queuePump(scope, paseo, run.id);
  await check(() => engine.getRun(scope, run.id), (value) => value?.notifications.joint === "sent");
  assert.equal(notifications.length, 1);
  assert.match(notifications[0], /review pass=1 fail=0 review=1/);
});

test("callback-only runs publish one terminal summary for the original chat", async (t) => {
  const { scope, engine, notifications, paseo } = await setup(t);
  paseo.agents.ref = () => ({
    refresh: async () => ({ agent: { id: "parent", workspaceId: scope.id, provider: "codebuddy-code", model: "minimax-m2.7" } }),
    send: async (message: string) => { notifications.push(message); },
  }) as unknown as ReturnType<PaseoApi["agents"]["ref"]>;
  const template = await engine.writeTemplate(scope, graph([
    node("start", "start"), node("first", "command", { command: "check" }), node("second", "command", { command: "check" }),
    node("join", "join", { notify: true }), node("end", "end"),
  ], [link("start", "first"), link("start", "second"), link("first", "join"), link("second", "join"), link("join", "end")]));
  const options = { runId: randomUUID(), templateId: template.id, parentId: "parent", revision: 1, callbackOnly: "c".repeat(64) };
  const settings = { maxConcurrent: 2, commands: {
    check: { executable: process.execPath, args: ["-e", "setTimeout(()=>{},100)"], allowNodeArgs: false },
  } };
  await engine.start(scope, paseo, options, settings);
  const summary = join(scope.cwd, ".paseo/callback-results", options.runId + ".json");
  await assert.rejects(readFile(summary), /ENOENT/);
  const ended = await check(() => engine.getRun(scope, options.runId), (value) => value?.notifications.round === "sent");
  assert.equal(ended?.status, "completed");
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].split("\n").at(-1), summary);
  const result = JSON.parse(await readFile(summary, "utf8"));
  assert.equal(result.jobs.length, 2);
  assert.equal(result.jobs[0].exitCode, 0);
  assert.equal(result.jobs[0].directory, undefined);
  await engine.start(scope, paseo, options, settings);
  assert.equal(notifications.length, 1);
  await assert.rejects(engine.start(scope, paseo, { ...options, callbackOnly: undefined }, settings), /绑定/);
});

test("a delegated ordinary template returns immediately and sends one outcome to its non-Codex parent", async (t) => {
  const { scope, engine, notifications, paseo } = await setup(t);
  paseo.agents.ref = () => ({
    refresh: async () => ({ agent: { id: "parent", workspaceId: scope.id, provider: "codebuddy-code", model: "minimax-m2.7" } }),
    send: async (message: string) => { notifications.push(message); },
  }) as unknown as ReturnType<PaseoApi["agents"]["ref"]>;
  const template = await engine.writeTemplate(scope, graph([
    node("start", "start"), node("approve", "approval"), node("end", "end"),
  ], [link("start", "approve"), link("approve", "end")]));
  const options = { runId: randomUUID(), templateId: template.id, parentId: "parent", revision: 1, completionCallback: true as const };
  const settings = { maxConcurrent: 1, commands: {} };
  const initial = await engine.start(scope, paseo, options, settings);
  assert.equal(initial.status, "running");
  await check(() => engine.getRun(scope, initial.id), (run) => run?.nodes[1].status === "approval");
  assert.equal(notifications.length, 0);
  await engine.control(scope, paseo, initial.id, "approve", "approve");
  await check(() => engine.getRun(scope, initial.id), (run) => run?.notifications.round === "sent");
  assert.equal((await engine.start(scope, paseo, options, settings)).status, "completed");
  assert.equal(notifications.length, 1);
  assert.ok(notifications[0].includes(initial.id));
});

test("callback-only profiles enforce dedicated worker providers and host-managed jobs", async (t) => {
  const { scope } = await setup(t);
  const { CallbackGuard, validateCallbackTemplate } = await import("../server/callback-guard.ts");
  await mkdir(join(scope.cwd, ".paseo"));
  await writeFile(join(scope.cwd, ".paseo/workflow-desk.json"), JSON.stringify({
    version: 1, name: "Callback test", callbackOnly: { protectedPaths: ["build"] },
  }));
  const profile = (await projectProfile(scope.cwd))!;
  const guard = new CallbackGuard();
  const available = (off: boolean) => ({ config: { get: async () => ({
    config: { mcp: { injectIntoAgents: true }, providers: {
      "callback-codex": { extends: "codex", paseoTools: { enabled: !off } },
    } },
  }) } }) as unknown as PaseoApi;
  await assert.rejects(guard.providerAllowed(available(false), "callback-codex"), /关闭 Paseo MCP/);
  assert.equal(await guard.providerAllowed(available(true), "callback-codex/gpt"), "codex");
  const template = { id: randomUUID(), revision: 1,
    graph: graph([node("open", "start"), node("work", "external"), node("finish", "end")],
      [link("open", "work"), link("work", "finish")]) };
  await assert.rejects(validateCallbackTemplate(scope, profile, template), /daemon 托管/);
  template.graph.nodes[1] = node("work", "command", { command: "check", evidence: ["outputs.txt"] });
  await assert.rejects(validateCallbackTemplate(scope, profile, template), /证据须写到受保护/);
  template.graph.nodes[1] = node("work", "command", { command: "check", evidence: ["build/outputs.txt"] });
  await validateCallbackTemplate(scope, profile, template);
  template.graph.nodes[1] = node("work", "agent");
  await assert.rejects(validateCallbackTemplate(scope, profile, template), /指定独立的 provider/);
  template.graph.nodes[1] = node("work", "agent", { provider: "callback-codex" });
  await assert.rejects(validateCallbackTemplate(scope, profile, template), /指定模型/);
  template.graph.nodes[1] = node("work", "agent", { provider: "callback-codex", model: "gpt" });
  await validateCallbackTemplate(scope, profile, template);
});

test("a CodeBuddy workbench run can deliver one explicit join decision to its worker", async (t) => {
  const { scope, engine, jobs, created, paseo } = await setup(t);
  const received: string[] = [];
  const identity = { workspaceId: scope.id, runId: randomUUID(), nodeId: "worker", attempt: 1 };
  const turnId = "worker-initial";
  paseo.agents.ref = (agentId) => ({
    refresh: async () => ({ agent: { id: agentId, workspaceId: scope.id, provider: "codebuddy-code", model: "minimax-m2.7" } }),
    send: async () => { received.push(typeof agentId === "string" ? agentId : agentId.id); },
    timeline: { refetch: async () => ({ entries: [{ turnId, item: { type: "assistant_message",
      text: JSON.stringify({ verdict: "pass", summary: "ready", evidence: [] }) } }] }) },
  }) as unknown as ReturnType<PaseoApi["agents"]["ref"]>;
  const visibleGraph = graph([
    node("start", "start"), node("worker", "agent", { content: "Verify" }), node("job", "external"),
    node("join", "join", { decisionRecipient: "worker" }), node("end", "end"),
  ], [link("start", "worker"), link("start", "job"), link("worker", "join"), link("job", "join"), link("join", "end")]);
  const template = await engine.writeTemplate(scope, visibleGraph);
  await engine.start(scope, paseo, { runId: identity.runId, templateId: template.id, revision: 1, parentId: "parent" },
    { maxConcurrent: 2, commands: {} });
  const [job] = await check(() => jobs.list(scope), (work) => work.length === 1);
  const [worker] = created;
  assert.ok(worker);
  await engine.turnStarted(scope, identity, worker.agentId, turnId);
  await engine.turnEnded(scope, paseo, identity, worker.agentId, turnId, "completed");
  assert.deepEqual(received, []);
  await jobs.submit(scope, job.id, receiptSchema.parse({ exitCode: 0, gate: "pass", summary: "passed" }));
  engine.queuePump(scope, paseo, identity.runId);
  await check(() => engine.getRun(scope, identity.runId), (run) => run?.status === "completed");
  assert.deepEqual(received, [worker.agentId]);
  const [delivery] = await new Deliveries().list(scope);
  assert.equal(delivery.decision, "gate:join");
  assert.equal(delivery.expected?.model, "minimax-m2.7");
});

test("a registered external decision is shared across worktrees and sends only after all members arrive", async (t) => {
  const { scope, paseo, notifications } = await setup(t);
  const git = (...args: string[]) => execFileSync("git", ["-C", scope.cwd, ...args], { stdio: "ignore" });
  git("init", "-q");
  await writeFile(join(scope.cwd, "config.txt"), "frozen input");
  git("add", "config.txt");
  git("-c", "user.name=Test", "-c", "user.email=local@example.invalid", "commit", "-qm", "frozen");
  const checkout = join(scope.cwd, "linked");
  git("worktree", "add", "--detach", checkout);
  const linked = { id: "linked", cwd: checkout, directory: join(scope.cwd, "linked-state") };
  const batches = new ProjectBatches();
  t.after(() => batches.stop());
  const input = { batchId: randomUUID(), label: "Check", designScope: "design", configuration: "target=one", members: ["one", "two"], inputs: ["config.txt"] };
  const options = { projectRoot: scope.cwd };
  const original = await batches.create(scope, "parent", "policy", "reports", input, options);
  const alias = await batches.create(linked, "another", "policy", "reports", { ...input, batchId: randomUUID(), label: "Alias" }, options);
  assert.equal(alias.batchId, original.batchId);
  assert.equal(alias.recipient, "parent");
  assert.equal(alias.ownerScope?.id, scope.id);
  await assert.rejects(batches.create(linked, "another", "policy", "reports", { ...input, batchId: randomUUID(), members: ["two"] }, options), /不同的成员清单/);
  const different = await batches.create(linked, "another", "policy", "reports", { ...input, batchId: randomUUID(), configuration: "target=two" }, options);
  assert.notEqual(different.batchId, original.batchId);

  await saveDocument(original.members[0].receiptFile, { exitCode: 0, gate: "pass", summary: "one" });
  await batches.scan(scope, paseo);
  assert.equal(notifications.length, 0);
  await saveDocument(original.members[1].receiptFile, { exitCode: 0, gate: "pass", summary: "two" });
  await batches.scan(scope, paseo);
  await new ProjectBatches().scan(scope, paseo);
  assert.equal(notifications.length, 1);
});

test("delivery holds model changes, confirms a matched turn, and never retries an uncertain submit", async (t) => {
  const { scope, paseo, notifications } = await setup(t);
  const deliveries = new Deliveries();
  const planned = { provider: "codex", model: "sol", thinking: "high" };
  let timeline: unknown[] = [];
  paseo.agents.ref = () => ({
    refresh: async () => ({ agent: { workspaceId: scope.id, provider: "codex", model: "astra", effectiveThinkingOptionId: "xhigh",
      lastUsage: { inputTokens: 500, cachedInputTokens: 400, outputTokens: 20 } } }),
    timeline: { refetch: async () => ({ entries: timeline }) },
    send: async (text: string) => { notifications.push(text); },
  }) as unknown as ReturnType<PaseoApi["agents"]["ref"]>;
  const target = { source: "run" as const, sourceId: randomUUID(), decision: "round", recipient: "parent", expected: planned, summaryFile: "/reports/result.json" };
  const checkpoint = { title: "candidate", outcome: "completed", pending: "Check results", results: [{ name: "verify", status: "passed", summary: "x".repeat(1000) }] };
  const held = await deliveries.request(scope, paseo, target, ["candidate", "result"], checkpoint);
  assert.equal(held.status, "held");
  assert.equal(held.actual?.thinking, "xhigh");
  assert.equal(notifications.length, 0);
  assert.equal(JSON.parse(await readFile(held.checkpointFile, "utf8")).results[0].summary.length, 320);
  const sent = await deliveries.control(scope, paseo, held.id, "handoff", "next-owner");
  assert.equal(sent.status, "submitted");
  assert.equal(sent.previousRecipient, "parent");
  assert.equal(sent.expected?.model, "sol");
  assert.equal(sent.approvedModel?.model, "astra");
  await deliveries.recordTurn(scope, paseo, "next-owner", "unrelated", "completed");
  assert.equal((await deliveries.list(scope))[0].status, "submitted");
  timeline = [{ turnId: "confirmed", timestamp: new Date().toISOString(), item: { type: "user_message", text: notifications[0] } }];
  await deliveries.recordTurn(scope, paseo, "next-owner", "confirmed");
  assert.equal((await deliveries.list(scope))[0].status, "started");
  await deliveries.recordTurn(scope, paseo, "next-owner", "confirmed", "completed");
  assert.equal((await deliveries.list(scope))[0].usage?.cachedInputTokens, 400);
  const queued = await deliveries.request(scope, paseo, { ...target, sourceId: randomUUID() }, ["candidate", "other"], checkpoint, { manual: true });
  await saveDocument(join(scope.directory, "deliveries", `${queued.id}.json`), { ...queued, status: "sending" });
  const restarted = new Deliveries();
  await restarted.recover(scope);
  assert.equal((await restarted.list(scope)).find(({ id }) => id === queued.id)?.status, "review");
  await assert.rejects(restarted.control(scope, paseo, queued.id, "approve"), /不可确认/);
  assert.equal(notifications.length, 1);
});

test("active native Codex callbacks can steer, while other recipients queue and keep one delivery", async (t) => {
  const { scope, paseo } = await setup(t);
  const deliveries = new Deliveries();
  const sent: { text: string; activeTurnBehavior: string }[] = [];
  let timeline: unknown[] = [];
  let provider = "codex";
  let supportsQueue = true;
  paseo.agents.ref = () => ({
    ...(supportsQueue && { queue: {} }),
    refresh: async () => ({ agent: { workspaceId: scope.id, provider, model: "model", status: "running", activeTurn: { id: "active" } } }),
    timeline: { refetch: async () => ({ entries: timeline }) },
    send: async (text: string, { activeTurnBehavior }: { activeTurnBehavior: string }) => { sent.push({ text, activeTurnBehavior }); },
  }) as unknown as ReturnType<PaseoApi["agents"]["ref"]>;
  const request = (sourceId: string) => deliveries.request(scope, paseo, { source: "run", sourceId, decision: "round",
    recipient: "parent", expected: { provider, model: "model" }, summaryFile: "/reports/result.json" }, ["candidate", "result"],
    { title: "test", outcome: "completed", pending: "Check results", results: [] });
  const source = randomUUID();
  const active = await request(source);
  assert.equal(sent[0].activeTurnBehavior, "steer");
  assert.equal(active.status, "submitted");
  timeline = [{ turnId: "active", timestamp: new Date().toISOString(), item: { type: "tool_call", name: "agent_message",
    detail: { type: "plain_text", text: sent[0].text } } }];
  await deliveries.reconcile(scope, paseo);
  assert.equal((await request(source)).status, "started");
  assert.equal(sent.length, 1);
  await deliveries.recordTurn(scope, paseo, "parent", "active", "completed");
  assert.equal((await request(source)).status, "finished");
  supportsQueue = false;
  await request(randomUUID());
  supportsQueue = true;
  provider = "codebuddy-code";
  await request(randomUUID());
  assert.deepEqual(sent.map(({ activeTurnBehavior }) => activeTurnBehavior), ["steer", "queue", "queue"]);
});

test("planning drafts require approval and launch pinned roles under the dispatch parent", async (t) => {
  const { scope, engine, paseo, created } = await setup(t);
  const old = await saveRole(scope, { name: "Reviewer", instructions: "Original", model: { provider: "codebuddy-code", model: "minimax-m2.7" } });
  await saveRole(scope, { name: old.name, instructions: "Revised", model: old.model }, old.id, old.revision);
  const plan = graph([node("start", "start"), node("role", "agent", { role: { id: old.id, revision: 1 }, prompt: "Review this stage" }),
    node("end", "end")], [link("start", "role"), link("role", "end")]);
  const draft = await engine.writeTemplate(scope, plan, undefined, undefined, true);
  const request = { runId: randomUUID(), templateId: draft.id, revision: draft.revision, parentId: null };
  await assert.rejects(engine.start(scope, paseo, request, { maxConcurrent: 1, commands: {} }), /审核/);
  const template = await engine.writeTemplate(scope, draft.graph, draft.id, draft.revision);
  await assert.rejects(engine.start(scope, paseo, { ...request, revision: template.revision }, { maxConcurrent: 1, commands: {} }), /派发父代理/);
  const run = await engine.start(scope, paseo, { ...request, revision: template.revision, parentId: "parent" }, { maxConcurrent: 1, commands: {} });
  await check(() => engine.getRun(scope, run.id), (current) => current?.nodes.find(({ id }) => id === "role")?.status === "running");
  assert.equal(run.template.graph.nodes[1].data.systemPrompt, "Original");
  assert.match(created[0].prompt, /Review this stage/);
  assert.equal(created[0].parent, "parent");
});

test("shared tasks are versioned and group messages remain separate from node outcomes", async () => {
  const plan = graph([node("start", "start"), node("a", "agent", { teamId: "left" }), node("b", "agent", { teamId: "right" }),
    node("end", "end")], [link("start", "a"), link("start", "b"), link("a", "end"), link("b", "end")]);
  plan.teams = [{ id: "left", name: "Develop" }, { id: "right", name: "Review" }];
  plan.teamTasks = [{ title: "Work", detail: "", nodeId: "a" }];
  const run = { template: { graph: plan }, status: "running", nodes: [{ id: "a", status: "running" }, { id: "b", status: "pending" }],
    team: initialTeam(plan) } as Awaited<ReturnType<Workflows["start"]>>;
  const task = run.team!.tasks[0];
  changeTeam(run, { action: "edit", id: task.id, revision: 1, status: "done" }, "a");
  assert.equal(task.revision, 2);
  assert.equal(run.nodes[0].status, "running");
  assert.throws(() => changeTeam(run, { action: "edit", id: task.id, revision: 1, status: "open" }, "a"), /变更/);
  assert.throws(() => changeTeam(run, { action: "edit", id: task.id, revision: 2, status: "open" }, "b"), /自己/);
  const message = { action: "message", id: randomUUID(), text: "Local result" } as const;
  changeTeam(run, message, "a");
  changeTeam(run, message, "a");
  assert.equal(teamView(run, "a").messages.length, 1);
  assert.equal(teamView(run, "b").messages.length, 0);
  changeTeam(run, { action: "message", id: randomUUID(), to: "b", text: "Ready for review" }, "a");
  assert.equal(teamView(run, "b").messages[0].text, "Ready for review");
});

test("a downstream stage uses the original agent and its own prompt", async (t) => {
  const { engine, scope, paseo, created } = await setup(t);
  let turn = "first-turn";
  const sent: { id: string; content: string }[] = [];
  const metadata: unknown[] = [];
  paseo.agents.ref = (reference) => {
    const id = typeof reference === "string" ? reference : reference.id;
    return {
      refresh: async () => ({ agent: { id, workspaceId: scope.id, status: "idle", provider: "codex", model: "gpt" } }),
      timeline: { refetch: async () => ({ entries: [{ turnId: turn, item: { type: "assistant_message", text: '{"verdict":"pass","summary":"ok"}' } }] }) },
      setMetadata: async (identity: unknown) => { metadata.push(identity); },
      send: async (content: string) => { sent.push({ id, content }); },
    } as unknown as ReturnType<PaseoApi["agents"]["ref"]>;
  };
  const plan = graph([node("start", "start"), node("a", "agent", { prompt: "Implement" }),
    node("b", "agent", { reuseFrom: "a", prompt: "Review your original implementation" }), node("end", "end")],
  [link("start", "a"), link("a", "b", "pass"), link("b", "end")]);
  const template = await engine.writeTemplate(scope, plan);
  const run = await engine.start(scope, paseo, { runId: randomUUID(), templateId: template.id, revision: 1, parentId: "parent" }, { maxConcurrent: 1, commands: {} });
  const first = await check(() => engine.getRun(scope, run.id), (current) => current?.nodes.find(({ id }) => id === "a")?.status === "running");
  const agentId = first!.nodes.find(({ id }) => id === "a")!.attempts[0].agentId!;
  const identity = { workspaceId: scope.id, runId: run.id, nodeId: "a", attempt: 1 };
  await engine.turnStarted(scope, identity, agentId, turn);
  await engine.turnEnded(scope, paseo, identity, agentId, turn, "completed");
  await check(() => engine.getRun(scope, run.id), (current) => current?.nodes.find(({ id }) => id === "b")?.status === "running");
  assert.equal(created.length, 1);
  assert.equal(sent[0].id, agentId);
  assert.match(sent[0].content, /Review your original implementation/);
  assert.deepEqual(metadata, [{ "workflow-desk.node": { ...identity, nodeId: "b" } }]);
  turn = "second-turn";
  await engine.turnStarted(scope, { ...identity, nodeId: "b" }, agentId, turn);
  await engine.turnEnded(scope, paseo, { ...identity, nodeId: "b" }, agentId, turn, "completed");
  await check(() => engine.getRun(scope, run.id), (current) => current?.status === "completed");
});
