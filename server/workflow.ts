import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { z } from "zod";
import {
  nodeIdentity, nodeMetadataKey, receiptSchema, runSchema, templateSchema,
  type Attempt, type ExecutionSettings, type Graph, type GraphNode, type NodeIdentity, type Run, type RunNode, type Template, type Receipt, type TeamOperation,
} from "../shared/contracts.ts";
import { authorize, verifyCandidate } from "./acceptance.ts";
import { effectiveReceipt, projectJob } from "../shared/receipt-outcome.ts";
import { publishCallbackSummary } from "./callback-guard.ts";
import { Deliveries, modelMatches, modelSelection } from "./deliveries.ts";
import { decisionHash } from "./decisions.ts";
import { applyRoles } from "./roles.ts";
import { changeTeam, initialTeam, teamHandoff, teamView } from "./team.ts";
import type { Jobs } from "./jobs.ts";
import { evidencePath, freeze } from "./context.ts";
import { executionGraph, feedbackFor, flowLines, isAgent, nodePrompt, orderGraph, takesEdge, validateGraph, validateRunnableGraph } from "./graph.ts";
import { documentPath, listDocuments, readDocument, saveDocument, type WorkspaceScope } from "./storage.ts";

const verdict = z.object({ verdict: z.enum(["pass", "fail"]), summary: z.string().min(1), evidence: z.array(z.string().min(1).max(512)).max(32).default([]) });
const outputSchema = {
  type: "object",
  properties: { verdict: { type: "string", enum: ["pass", "fail"] }, summary: { type: "string" }, evidence: { type: "array", items: { type: "string" } } },
  required: ["verdict", "summary", "evidence"],
  additionalProperties: false,
};
const waitingStatuses = new Set(["dispatching", "running"]);
const terminalStatuses = new Set(["passed", "failed", "skipped", "canceled"]);

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 4000);
}

function resultOf(output: string) {
  const body = output.trim().replace(/^(?:---\s*)+/, "")
    .replace(/^```(?:json)?\s*\n/i, "").replace(/\n\s*```$/, "");
  try {
    const value = verdict.safeParse(JSON.parse(body));
    return value.success ? value.data : null;
  } catch {
    return null;
  }
}

function hasRoundCallback(run: Run) {
  return Boolean(run.acceptance || run.callbackOnly || run.completionCallback || run.template.graph.delivery);
}

function modelIssue(expected: Attempt["model"], actual: Attempt["model"]) {
  if (modelMatches(expected, actual)) return;
  return actual ? `执行代理使用了 ${actual.provider}/${actual.model} ${actual.thinking ?? ""}，与派发时的模型配置不符。`
    : "无法核对执行代理的模型配置。";
}

export function nodeProvider(node: GraphNode, fallback: string) {
  const configured = node.data.provider ?? fallback;
  if (node.data.model) return `${configured.split("/")[0]}/${node.data.model}`;
  return configured === fallback.split("/")[0] ? fallback : configured;
}

export class Workflows {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly ownedRuns = new Set<string>();
  private stopping = false;

  private readonly jobs: Jobs;
  private readonly changed: (id: string) => void;
  private readonly deliveries: Deliveries;

  constructor(jobs: Jobs, changed: (id: string) => void, deliveries = new Deliveries(changed)) {
    this.jobs = jobs;
    this.changed = changed;
    this.deliveries = deliveries;
  }

  stop(): void {
    this.stopping = true;
    this.ownedRuns.clear();
  }

  private async serialize<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key);
    const next = (previous ?? Promise.resolve()).catch(() => {}).then(action);
    this.queues.set(key, next);
    try {
      return await next;
    } finally {
      if (this.queues.get(key) === next) this.queues.delete(key);
    }
  }

  listTemplates(scope: WorkspaceScope) {
    return listDocuments(join(scope.directory, "templates"), templateSchema);
  }

  listRuns(scope: WorkspaceScope) {
    return listDocuments(join(scope.directory, "runs"), runSchema);
  }

  async writeTemplate(scope: WorkspaceScope, graph: Graph, id?: string, revision?: number, draft?: true) {
    validateGraph(graph);
    const templateId = id ?? randomUUID();
    const path = documentPath(scope, "templates", templateId);
    return this.serialize(path, async () => {
      const current = await readDocument(path, templateSchema);
      if (id && (!current || revision !== current.revision)) throw new Error("模板已被修改。请重新打开模板后再保存。");
      if (current?.draft && !draft) validateRunnableGraph(graph);
      const updated = { id: templateId, revision: (current?.revision ?? 0) + 1, graph, draft };
      await saveDocument(path, updated);
      this.changed(scope.id);
      return updated;
    });
  }

  getRun(scope: WorkspaceScope, id: string) {
    return readDocument(documentPath(scope, "runs", id), runSchema);
  }

  team(scope: WorkspaceScope, runId: string, operation: TeamOperation,
    actor?: { id: string; workspaceId: string | null; metadata: Readonly<Record<string, unknown>> }) {
    return this.serialize(documentPath(scope, "runs", runId), async () => {
      const run = await this.getRun(scope, runId);
      if (!run) throw new Error("当前工作区没有该运行。");
      const context = actor && await this.resolveAttempt(scope, actor);
      if (actor && (!context || context.run.id !== runId || run.callbackOnly)) throw new Error("当前会话不能操作该团队。");
      if (operation.action !== "status") {
        changeTeam(run, operation, context?.node.id);
        await this.putRun(scope, run);
      }
      return teamView(run, context?.node.id);
    });
  }

  private async putRun(scope: WorkspaceScope, run: Run) {
    run.updatedAt = new Date().toISOString();
    const path = documentPath(scope, "runs", run.id);
    await saveDocument(path, run);
    if (["completed", "failed", "canceled", "historical"].includes(run.status)) this.ownedRuns.delete(path);
    this.changed(scope.id);
  }

  watchReceipts(scope: WorkspaceScope, paseo: PaseoApi, jobId?: string) {
    return this.jobs.watchReceipts(scope, (job) => {
      if (this.stopping) return;
      void this.recover(scope, paseo, job.runId).then(() => this.queuePump(scope, paseo, job.runId))
        .catch((error) => console.error("workflow-desk: could not reconcile receipt", error));
    }, jobId);
  }

  async start(scope: WorkspaceScope, paseo: PaseoApi, options: { runId: string; templateId: string; revision: number; parentId: string | null; inputs?: string[]; callbackOnly?: Run["callbackOnly"]; completionCallback?: true }, settings: ExecutionSettings, projectTemplate?: Template,
    frozen?: { context: NonNullable<Run["context"]>; acceptance: NonNullable<Run["acceptance"]> }) {
    const key = documentPath(scope, "runs", options.runId);
    const requestedInputs = [...new Set(options.inputs ?? [])];
    const run = await this.serialize(key, async () => {
      const existing = await this.getRun(scope, options.runId);
      if (existing) {
        if (existing.parentId !== options.parentId || existing.template.id !== options.templateId || existing.callbackOnly !== options.callbackOnly
          || existing.completionCallback !== options.completionCallback
          || existing.template.revision !== options.revision || JSON.stringify(existing.requestedInputs) !== JSON.stringify(requestedInputs)) throw new Error("运行请求 ID 已绑定到另一份请求。");
        return existing;
      }
      const saved = projectTemplate ?? await readDocument(documentPath(scope, "templates", options.templateId), templateSchema);
      if (!saved || saved.revision !== options.revision) throw new Error("模板版本已变化，请重新选择模板。");
      if (saved.draft) throw new Error("请先在模板编辑器审核并保存草稿。");
      const template = { ...saved, graph: await applyRoles(scope, saved.graph) };
      validateRunnableGraph(template.graph);
      if (!options.parentId && template.graph.nodes.some(isAgent)) throw new Error("启动包含执行代理的流程前，请选择派发父代理。");
      if (options.callbackOnly && template.graph.nodes.some(({ data }) => data.reuseFrom)) {
        throw new Error("隔离执行节点须使用独立会话。");
      }
      const commandProfiles = Object.fromEntries(template.graph.nodes.flatMap((node) => {
        if (node.kind !== "command") return [];
        const name = node.data.command!;
        const profile = Object.hasOwn(settings.commands, name) && settings.commands[name];
        if (!profile || (node.data.args?.length && !profile.allowNodeArgs)) {
          throw new Error(`命令配置 ${name} 未授权该节点的执行参数。`);
        }
        return [[name, profile]];
      }));
      const inputs = [...new Set([...(template.graph.inputs ?? []), ...requestedInputs])];
      if (inputs.length > 32) throw new Error("一轮最多可冻结 32 个输入文件。");
      const context = frozen?.context ?? await freeze(scope.cwd, { ...template.graph, inputs });
      const agent = options.parentId ? (await paseo.agents.ref(options.parentId).refresh())?.agent : null;
      if ((options.parentId || options.callbackOnly || options.completionCallback)
        && (!agent || agent.workspaceId !== scope.id || agent.archivedAt)) {
        throw new Error("请选择当前工作区的有效会话。");
      }
      const callbackModel = modelSelection(agent);
      const provider = callbackModel ? `${callbackModel.provider}/${callbackModel.model}` : "";
      if (template.graph.nodes.some((node) => isAgent(node) && !/^[^/]+\/.+$/.test(nodeProvider(node, provider)))) {
        throw new Error("请为执行代理指定 provider 和模型，或使用主会话已选定的模型。");
      }
      const timestamp = new Date().toISOString();
      const newRun: Run = {
        id: options.runId, parentId: options.parentId, workspaceId: scope.id, acceptance: frozen?.acceptance, callbackOnly: options.callbackOnly,
        completionCallback: options.completionCallback, provider, modeId: agent?.currentModeId ?? undefined,
        thinkingOptionId: callbackModel?.thinking, callbackModel,
        template, status: "running", createdAt: timestamp, updatedAt: timestamp,
        context, requestedInputs, commandProfiles, parallelism: settings.maxConcurrent, notifications: {},
        team: template.graph.teamTasks?.length ? initialTeam(template.graph) : undefined,
        nodes: executionGraph(template.graph).nodes.map((node) => ({ id: node.id, status: "pending", attempts: [], evidence: [] })),
      };
      await this.putRun(scope, newRun);
      this.ownedRuns.add(key);
      return newRun;
    });
    if (this.ownedRuns.has(key)) this.queuePump(scope, paseo, run.id);
    return run;
  }

  async control(scope: WorkspaceScope, paseo: PaseoApi, id: string,
    action: "pause" | "resume" | "retry" | "cancel" | "approve" | "reject", nodeId?: string) {
    await this.recover(scope, paseo, id);
    const run = await this.serialize(documentPath(scope, "runs", id), async () => {
      const current = await this.getRun(scope, id);
      if (!current) throw new Error("当前工作区没有该运行。");
      if (["historical", "completed", "canceled"].includes(current.status)) throw new Error("该运行已结算。");
      const node = current.nodes.find((candidate) => candidate.id === nodeId);
      if (action === "pause" && current.status === "running") current.status = "paused";
      if (action === "resume" && current.status === "paused") current.status = "running";
      if (action === "approve" || action === "reject") {
        if (node?.status !== "approval") throw new Error("该节点未等待人工决定。");
        if (current.acceptance && action === "approve") {
          await verifyCandidate(scope, current);
          node.approvedAt = new Date().toISOString();
        }
        node.status = action === "approve" ? "passed" : "failed";
        node.output = action === "approve" ? "人工批准" : "人工拒绝";
      }
      if (action === "retry") {
        if (!node || !["review", "failed"].includes(node.status)) throw new Error("请选择失败或待核对节点。");
        if (current.status !== "review") throw new Error("只有待核对运行可以从指定节点重试。");
        const retryLimit = current.template.graph.nodes.find(({ id }) => id === nodeId)?.data.retryLimit;
        if (retryLimit !== undefined && node.attempts.length > retryLimit) throw new Error("此节点已用完计划中的重试次数。");
        const previous = node.attempts.at(-1);
        if (previous?.agentId) {
          const agent = (await paseo.agents.ref(previous.agentId).refresh())?.agent;
          if (agent?.status === "running" || agent?.status === "initializing") throw new Error("上一轮 Agent 仍在运行。");
        }
        if (previous?.jobId) {
          const job = await this.jobs.get(scope, previous.jobId);
          if (job && (["starting", "running", "waiting"].includes(job.status) || (job.pid && !job.finishedAt))) {
            throw new Error("请先确认上一轮作业已退出。");
          }
        }
        this.reset(node);
        current.status = "running";
      }
      if (action === "cancel") {
        current.status = "canceling";
        for (const state of current.nodes) {
          if (["pending", "approval"].includes(state.status)) state.status = "canceled";
        }
      }
      await this.putRun(scope, current);
      return current;
    });
    this.queuePump(scope, paseo, id);
    return run;
  }

  async reviewExternal(scope: WorkspaceScope, jobId: string, input: Receipt) {
    const raw = await this.jobs.get(scope, jobId);
    if (!raw || raw.type !== "external" || raw.authorization || input.authorization || !raw.receipt
      || !["failed", "review"].includes(raw.status)) throw new Error("只有失败或待核对的普通外部作业支持复核。");
    const original = raw.receipt;
    return this.serialize(documentPath(scope, "runs", raw.runId), async () => {
      const run = await this.getRun(scope, raw.runId);
      const state = run?.nodes.find(({ id }) => id === raw.nodeId);
      if (!run || run.acceptance || state?.attempts.at(-1)?.jobId !== jobId) {
        throw new Error("只能复核普通流程当前尝试的原始回执。");
      }
      if (original.supervisor) {
        if (original.supervisor.exitCode !== input.supervisor?.exitCode || original.supervisor.signal !== input.supervisor.signal) {
          throw new Error("复核须保留原外层执行器退出记录。");
        }
      } else if ((original.exitCode !== null && original.exitCode !== input.exitCode)
        || (original.signal && original.signal !== input.signal)) {
        if (!input.supervisor || (original.exitCode !== null && input.supervisor.exitCode !== original.exitCode)
          || (original.signal && input.supervisor.signal !== original.signal)) {
          throw new Error("重新归属退出结果时，须把原退出码或信号保留在外层执行器记录。");
        }
      }
      if (!input.evidence.length) throw new Error("复核须提供可访问的证据。");
      const { firstFailure, ...reported } = input;
      const receipt = receiptSchema.parse({
        ...reported, evidence: [...new Set(await Promise.all(input.evidence.map((path) => evidencePath(scope.cwd, path))))],
        ...(firstFailure ? { firstFailure: await evidencePath(scope.cwd, firstFailure) } : {}),
      });
      if (JSON.stringify(run.receiptReviews?.[jobId]?.receipt) === JSON.stringify(receipt)) return run;
      if (!["failed", "review", "paused"].includes(run.status)) throw new Error("当前运行状态不支持复核此回执。");
      const graph = executionGraph(run.template.graph);
      const edges = flowLines(graph);
      const downstream = new Set<string>();
      const queue = [state.id];
      for (const source of queue) {
        for (const edge of edges) {
          if (edge.source !== source || downstream.has(edge.target)) continue;
          downstream.add(edge.target);
          queue.push(edge.target);
        }
      }
      const states = new Map(run.nodes.map((node) => [node.id, node]));
      for (const node of graph.nodes.filter(({ id }) => downstream.has(id))) {
        const target = states.get(node.id)!;
        if (target.attempts.length || (["approval", "pause"].includes(node.kind) && ["passed", "failed"].includes(target.status))) {
          throw new Error("后继节点已有执行或审批记录，请保留原流程历史并独立记录本次复核。");
        }
      }
      run.receiptReviews = { ...run.receiptReviews, [jobId]: { receipt, reviewedAt: new Date().toISOString() } };
      await this.settle(scope, run, state);
      for (const node of orderGraph(graph).filter(({ id }) => downstream.has(id))) {
        const target = states.get(node.id)!;
        this.reset(target);
        const incoming = edges.filter((edge) => edge.target === node.id);
        const sources = incoming.map((edge) => states.get(edge.source)!);
        if (sources.some((source) => !terminalStatuses.has(source.status))) continue;
        const eligible = incoming.filter((edge, index) => takesEdge(edge, sources[index]));
        if (node.kind === "join" && sources.some((source) => source.status !== "skipped")) {
          this.setJoin(target, sources, eligible.length, incoming.length);
        } else if (incoming.length && !eligible.length) target.status = "skipped";
        else if (node.kind === "approval" || node.kind === "pause") target.status = "approval";
        else if (!["command", "external"].includes(node.kind) && !isAgent(node)) target.status = "passed";
      }
      run.status = run.nodes.some(({ status }) => status === "review") ? "review"
        : this.terminalStatus(run, graph, states) ?? "paused";
      await this.putRun(scope, run);
      return run;
    });
  }

  async recover(scope: WorkspaceScope, paseo: PaseoApi, id: string) {
    const key = documentPath(scope, "runs", id);
    if (this.stopping || this.ownedRuns.has(key)) return;
    await this.serialize(key, async () => {
      if (this.stopping || this.ownedRuns.has(key)) return;
      const run = await this.getRun(scope, id);
      if (!run) return;
      if (!["running", "paused", "review", "canceling"].includes(run.status)) {
        if (hasRoundCallback(run) && run.notifications.round === "sending") {
          run.notifications.round = "review";
          await this.putRun(scope, run);
        } else if (hasRoundCallback(run) && ["completed", "failed", "canceled"].includes(run.status)) {
          await this.notifyRound(scope, paseo, run);
        }
        return;
      }
      for (const [nodeId, status] of Object.entries(run.notifications)) {
        if (status === "sending") run.notifications[nodeId] = "review";
      }
      for (const node of run.nodes.filter((candidate) => waitingStatuses.has(candidate.status))) {
        const attempt = node.attempts.at(-1);
        if (attempt?.jobId) await this.jobs.recover(scope, attempt.jobId);
        else if (!attempt?.result && attempt?.agentId) {
          const agent = (await paseo.agents.ref(attempt.agentId).refresh().catch(() => null))?.agent;
          if (agent?.workspaceId === scope.id && (agent.status === "running" || agent.status === "initializing")) continue;
          if (attempt.turnId) {
            const output = await this.readTurn(paseo, attempt.agentId, attempt.turnId).catch(() => "");
            const issue = modelIssue(attempt.model, modelSelection(agent));
            if (!issue && resultOf(output)) {
              attempt.result = { outcome: "completed", output };
              continue;
            }
            node.issue = issue;
          }
          node.status = "review";
          node.issue ??= "上次派发缺少可核实的轮次结果。";
          if (run.status !== "canceling") run.status = "review";
        }
      }
      if (this.stopping) return;
      this.ownedRuns.add(key);
      await this.putRun(scope, run);
    });
    if (this.ownedRuns.has(key)) this.queuePump(scope, paseo, id);
  }

  private async readTurn(paseo: PaseoApi, agentId: string, turnId: string) {
    const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 4, wholeTurns: true });
    return page.entries.flatMap(({ turnId: id, item }) =>
      id === turnId && item.type === "assistant_message" ? [item.text] : []).at(-1) ?? "";
  }

  async resolveAttempt(scope: WorkspaceScope, input: { id: string; workspaceId: string | null; metadata: Readonly<Record<string, unknown>> }, includeSettled = false) {
    if (input.workspaceId !== scope.id) return null;
    const identity = nodeIdentity.safeParse(input.metadata[nodeMetadataKey]);
    if (!identity.success || identity.data.workspaceId !== scope.id) return null;
    const run = await this.getRun(scope, identity.data.runId);
    const state = run?.nodes.find((node) => node.id === identity.data.nodeId);
    const attempt = includeSettled ? state?.attempts.find(({ number }) => number === identity.data.attempt) : state?.attempts.at(-1);
    const node = run?.template.graph.nodes.find((value) => value.id === identity.data.nodeId);
    if (!run || !state || !attempt || !node || (!includeSettled && !waitingStatuses.has(state.status))
      || attempt.number !== identity.data.attempt || attempt.agentId !== input.id) return null;
    return { run, state, attempt, node };
  }

  async turnStarted(scope: WorkspaceScope, identity: NodeIdentity, agentId: string, turnId: string | null) {
    await this.updateAttempt(scope, identity, agentId, (node) => {
      const attempt = node.attempts.at(-1)!;
      if (attempt.turnId && attempt.turnId !== turnId) return false;
      attempt.turnId = turnId ?? attempt.turnId;
      node.status = "running";
      return true;
    });
  }

  async turnEnded(scope: WorkspaceScope, paseo: PaseoApi, identity: NodeIdentity, agentId: string, turnId: string | null,
    outcome: "completed" | "failed" | "canceled", detail = "") {
    const actual = modelSelection((await paseo.agents.ref(agentId).refresh().catch(() => null))?.agent);
    let output = detail;
    if (turnId && outcome === "completed") {
      try {
        output = await this.readTurn(paseo, agentId, turnId);
      } catch (error) {
        console.error("eda-workflow: could not read the completed turn", error);
      }
    }
    const updated = await this.updateAttempt(scope, identity, agentId, (node) => {
      const attempt = node.attempts.at(-1)!;
      if (attempt.result || (attempt.turnId && attempt.turnId !== turnId)) return false;
      attempt.turnId = turnId ?? attempt.turnId;
      attempt.result = { outcome, output: output.slice(0, 40_000) };
      const issue = modelIssue(attempt.model, actual);
      if (issue) {
        node.status = "review";
        node.issue = issue;
      }
      return true;
    });
    if (updated) this.queuePump(scope, paseo, identity.runId);
  }

  private async updateAttempt(scope: WorkspaceScope, identity: NodeIdentity, agentId: string, update: (node: RunNode) => boolean) {
    const key = documentPath(scope, "runs", identity.runId);
    return this.serialize(key, async () => {
      const run = await this.getRun(scope, identity.runId);
      const node = run?.nodes.find((candidate) => candidate.id === identity.nodeId);
      const attempt = node?.attempts.at(-1);
      if (!run || !node || attempt?.agentId !== agentId || attempt.number !== identity.attempt
        || !waitingStatuses.has(node.status) || !update(node)) return false;
      await this.putRun(scope, run);
      return true;
    });
  }

  queuePump(scope: WorkspaceScope, paseo: PaseoApi, id: string) {
    if (this.stopping) return;
    const key = documentPath(scope, "runs", id);
    void this.serialize(key, async () => {
      if (this.stopping) return;
      const run = await this.getRun(scope, id);
      if (run) await this.pump(scope, paseo, run);
    }).catch((error) => console.error("eda-workflow: scheduler failed", error));
  }


  private reset(node: RunNode) {
    node.status = "pending";
    node.evidence = [];
    delete node.output;
    delete node.issue;
  }

  private async settle(scope: WorkspaceScope, run: Run, state: RunNode) {
    const attempt = state.attempts.at(-1);
    if (!attempt) return;
    if (attempt.jobId) {
      const raw = await this.jobs.get(scope, attempt.jobId);
      const job = raw && projectJob(raw, run);
      const receipt = effectiveReceipt(job ?? undefined);
      if (job && ["running", "starting", "waiting"].includes(job.status)) return;
      state.status = job?.status === "completed" ? "passed" : job?.status === "canceled" ? "canceled"
        : job?.status === "review" || !job ? "review" : "failed";
      state.output = receipt?.summary;
      state.issue = state.status === "review" ? (receipt?.gate === "pass" && receipt.exitCode === null
        ? `验收门禁通过，${receipt.processName ?? "工具"}退出码待核对。`
        : receipt?.summary ?? "原作业进程或收据待核对。") : undefined;
      state.evidence = receipt ? [...new Set([...receipt.evidence, ...(receipt.firstFailure ? [receipt.firstFailure] : [])])] : [];
      return;
    }
    if (!attempt.result) return;
    const result = resultOf(attempt.result.output);
    state.output = result?.summary ?? attempt.result.output;
    state.status = attempt.result.outcome === "canceled" ? "canceled" : attempt.result.outcome !== "completed" ? "failed"
      : result?.verdict === "pass" ? "passed" : result ? "failed" : "review";
    if (result) {
      try {
        state.evidence = await Promise.all(result.evidence.map((path) => evidencePath(scope.cwd, path)));
      } catch (error) {
        state.status = "review";
        state.issue = errorMessage(error);
      }
    }
    if (state.status === "review" && !state.issue) state.issue = "Agent 没有返回可验证的结论。";
  }

  private async notifyGate(scope: WorkspaceScope, paseo: PaseoApi, run: Run, state: RunNode, sources: RunNode[], target?: string) {
    const worker = target && target !== "owner" ? sources.find(({ id }) => id === target)?.attempts.at(-1) : undefined;
    const recipient = target && target !== "owner" ? worker?.agentId : run.parentId;
    if (run.notifications[state.id] || !recipient) return;
    const summary = {
      runId: run.id, nodeId: state.id, context: run.context, verdict: state.status,
      members: sources.map((source) => ({ id: source.id, status: source.status, summary: source.output, evidence: source.evidence })),
    };
    const report = documentPath(scope, hasRoundCallback(run) ? "gate-summaries" : "summaries", run.id);
    const existing = await readDocument(report, z.record(z.string(), z.unknown())) ?? {};
    await saveDocument(report, { ...existing, [state.id]: summary });
    const passed = sources.filter((source) => source.status === "passed").length;
    const failed = sources.filter((source) => source.status === "failed" || source.status === "canceled").length;
    const review = sources.filter((source) => source.status === "review").length;
    const guarded = Boolean(worker && run.callbackOnly);
    const summaryFile = guarded ? await publishCallbackSummary(scope, decisionHash([run.id, state.id]).slice(0, 32), summary) : report;
    const delivery = await this.deliveries.request(scope, paseo, {
      source: "run", sourceId: run.id, decision: `gate:${state.id}`, recipient, expected: worker ? worker.model : run.callbackModel, summaryFile,
    }, [`模板 ${run.template.id}@${run.template.revision}`,
      `流程 ${run.id} / ${state.id} ${state.status} pass=${passed} fail=${failed}${review ? ` review=${review}` : ""}`], {
      title: run.template.graph.name, outcome: state.status, revision: run.context?.revision, inputFingerprint: run.context?.inputFingerprint,
      pending: "核对门禁结果和首个失败证据，给出下一步决策。", results: summary.members.map((member) => ({ name: member.id, ...member })),
    }, { protected: guarded, manual: run.template.graph.delivery === "manual" });
    run.notifications[state.id] = ["submitted", "started", "finished"].includes(delivery.status) ? "sent" : "review";
  }

  private async notifyRound(scope: WorkspaceScope, paseo: PaseoApi, run: Run) {
    const decision = run.status === "review" ? "evidence-review" : "round";
    if (!hasRoundCallback(run) || run.notifications[decision]) return;
    const work = (await this.jobs.list(scope)).filter((job) => job.runId === run.id);
    const report = documentPath(scope, decision === "round" ? "summaries" : "review-summaries", run.id);
    const jobs = work.map(({ id, nodeId, status, receipt, directory }) => ({ id, nodeId, status, receipt, directory }));
    await saveDocument(report, { roundId: run.id, roundKey: run.acceptance?.key, context: run.context,
      policy: run.acceptance?.policy, configuration: run.acceptance?.definition.configuration, status: run.status, nodes: run.nodes, jobs });
    try {
      if (run.parentId) {
        const executed = run.nodes.filter(({ attempts }) => attempts.length);
        const passed = executed.filter(({ status }) => status === "passed").length;
        const failures = executed.filter(({ status }) => status === "failed").length;
        const policy = run.acceptance?.policy.agentsCommit ? `AGENTS.md ${run.acceptance.policy.agentsCommit}`
          : run.acceptance ? `策略 ${run.acceptance.policy.fingerprint}` : "Workflow Desk";
        const unknown = executed.filter(({ status }) => status === "review").length;
        const published = run.callbackOnly ? await publishCallbackSummary(scope,
          decision === "round" ? run.id : decisionHash([run.id, decision]).slice(0, 32), {
          runId: run.id, roundKey: run.acceptance?.key, policy: run.acceptance?.policy, revision: run.context?.revision, status: run.status,
          nodes: run.nodes.map(({ id, status, issue, output }) => ({ id, status, issue, summary: output })),
          jobs: work.map(({ nodeId, status, receipt }) => ({ nodeId, status, gate: receipt?.gate, exitCode: receipt?.exitCode, summary: receipt?.summary })),
        }) : report;
        const delivery = await this.deliveries.request(scope, paseo, { source: "run", sourceId: run.id, decision, recipient: run.parentId,
          expected: run.callbackModel, summaryFile: published }, [`${policy} · 候选 ${run.context?.revision ?? "—"}`,
          `轮次 ${run.acceptance?.key ?? run.template.graph.name} ${run.id} ${run.status} pass=${passed} fail=${failures}${unknown ? ` review=${unknown}` : ""}`], {
          title: run.template.graph.name, outcome: run.status, revision: run.context?.revision, inputFingerprint: run.context?.inputFingerprint,
          firstFailure: work.find((job) => job.receipt?.firstFailure)?.receipt?.firstFailure,
          pending: "核对结论和证据，按结果决定下一轮工作。", results: executed.map((node) => ({ name: node.id, status: node.status,
            summary: node.issue ?? node.output, evidence: node.evidence })),
        }, { manual: run.template.graph.delivery === "manual" || run.status === "review" });
        run.notifications[decision] = ["submitted", "started", "finished"].includes(delivery.status) ? "sent" : "review";
      } else {
        run.notifications[decision] = "sent";
      }
    } catch (error) {
      run.notifications[decision] = "review";
      console.error("workflow-desk: round notification could not be confirmed", error);
    }
    await this.putRun(scope, run);
  }

  private async dispatch(scope: WorkspaceScope, paseo: PaseoApi, run: Run, graph: Graph, node: GraphNode,
    state: RunNode, states: Map<string, RunNode>) {
    const agent = isAgent(node);
    const previous = node.data.reuseFrom ? states.get(node.data.reuseFrom)?.attempts.at(-1)?.agentId : undefined;
    const attempt: Attempt = { number: state.attempts.length + 1, ...(agent ? { agentId: randomUUID() } : { jobId: randomUUID() }),
      turnId: null, dispatchTime: new Date().toISOString() };
    state.attempts.push(attempt);
    state.status = "dispatching";
    await this.putRun(scope, run);
    try {
      if (attempt.agentId) {
        if (run.acceptance) await verifyCandidate(scope, run);
        const context = run.context;
        const handoff = context
          ? `Frozen revision: ${context.revision ?? "none"}; input fingerprint: ${context.inputFingerprint}.`
          : "";
        const provider = nodeProvider(node, run.provider);
        const [providerId, model] = provider.split(/\/(.*)/s);
        const thinking = node.data.thinkingOptionId ?? (provider === run.provider ? run.thinkingOptionId : undefined);
        attempt.model = { provider: providerId, model, thinking };
        const identity = { workspaceId: scope.id, runId: run.id, nodeId: node.id, attempt: attempt.number };
        const stage = node.data.reuseFrom && node.data.systemPrompt ? `Stage guidance: ${node.data.systemPrompt.slice(0, 8000)}` : "";
        const prompt = nodePrompt(graph, node, states, [handoff, stage, teamHandoff(run, node.id)].filter(Boolean).join("\n\n"));
        if (node.data.reuseFrom) {
          if (!previous) throw new Error("上游没有可复用的会话。");
          const handle = paseo.agents.ref(previous);
          const snapshot = (await handle.refresh())?.agent;
          if (!snapshot || snapshot.status !== "idle" || snapshot.archivedAt || snapshot.workspaceId !== scope.id
            || snapshot.activeTurn || snapshot.pendingPermissions?.length || !modelMatches(attempt.model, modelSelection(snapshot))) {
            throw new Error("复用会话未空闲，或会话模型与本节点配置不一致。");
          }
          attempt.agentId = previous;
          await this.putRun(scope, run);
          await handle.setMetadata({ [nodeMetadataKey]: identity });
          await handle.send(prompt, { messageId: `${run.id}:${attempt.number}:${decisionHash(node.id).slice(0, 24)}`,
            sourceAgentId: previous, activeTurnBehavior: "queue" });
        } else {
          await this.putRun(scope, run);
          await paseo.workspaces.ref(scope.id).agents.create({
          idempotencyKey: `${run.id}/${node.id}/${attempt.number}`,
          agentId: attempt.agentId, parent: run.parentId ?? undefined, background: false,
          config: { provider, modeId: !run.callbackOnly && providerId === run.provider.split("/")[0] ? run.modeId : undefined,
            thinkingOptionId: thinking },
          title: `${graph.name} · ${node.data.label}`.slice(0, 160),
          prompt,
          outputSchema: run.callbackOnly || run.completionCallback ? undefined : outputSchema,
          labels: { "workflow-desk-run": run.id },
          metadata: { [nodeMetadataKey]: identity },
          });
        }
      } else if (run.acceptance) {
        const { authorization, expected, timeoutSeconds } = await authorize(scope, this.jobs, run, node, state, states);
        await this.jobs.begin(scope, {
          id: attempt.jobId!, runId: run.id, nodeId: node.id, attempt: attempt.number, type: "command", tool: node.data.label,
        }, { profile: { executable: run.acceptance.definition.executor, args: [run.acceptance.runner], allowNodeArgs: false },
          args: [], evidence: expected, authorization, timeoutSeconds }, () => this.queuePump(scope, paseo, run.id));
      } else {
        await this.jobs.begin(scope, {
          id: attempt.jobId!, runId: run.id, nodeId: node.id, attempt: attempt.number,
          type: node.kind === "external" ? "external" : "command", tool: node.data.command ?? node.data.label,
        }, node.kind === "external" ? null : { profile: run.commandProfiles[node.data.command!],
          args: (node.data.args ?? []).filter(Boolean), evidence: (node.data.evidence ?? []).filter(Boolean), timeoutSeconds: node.data.timeoutSeconds },
        () => this.queuePump(scope, paseo, run.id));
        if (node.kind === "external") {
          await this.watchReceipts(scope, paseo, attempt.jobId!);
          const job = await this.jobs.get(scope, attempt.jobId!);
          if (job?.receiptFile) await saveDocument(join(job.directory, "handoff.json"), {
            version: 1, cwd: scope.cwd, runId: run.id, jobId: job.id, nodeId: node.id, receiptFile: job.receiptFile,
            progressFile: job.progressFile, context: run.context,
          });
        }
      }
      state.status = "running";
    } catch (error) {
      state.status = "review";
      state.issue = `派发结果待核对：${errorMessage(error)}`;
      run.status = "review";
    }
    await this.putRun(scope, run);
  }

  private setJoin(state: RunNode, sources: RunNode[], passed: number, expected: number) {
    state.status = passed === expected ? "passed" : "failed";
    state.output = `${passed}/${expected} 个必需节点通过`;
    state.evidence = [...new Set(sources.flatMap((source) => source.evidence))];
  }

  private terminalStatus(run: Run, graph: Graph, states: Map<string, RunNode>): "completed" | "failed" | null {
    if (!run.nodes.every(({ status }) => terminalStatuses.has(status))) return null;
    const edges = flowLines(graph);
    const failed = run.nodes.some((state) => state.status === "failed" && !edges.some((edge) =>
      edge.source === state.id && (edge.condition?.type === "fail" || graph.nodes.find((node) => node.id === edge.target)?.kind === "join")
      && ["passed", "failed"].includes(states.get(edge.target)!.status)));
    return !failed && graph.nodes.some((node) => node.kind === "end" && states.get(node.id)?.status === "passed") ? "completed" : "failed";
  }

  private async notifyReviewJoins(scope: WorkspaceScope, paseo: PaseoApi, run: Run, graph: Graph, states: Map<string, RunNode>) {
    const edges = flowLines(graph);
    for (const node of graph.nodes.filter((node) => node.kind === "join" && node.data.notify)) {
      const target = states.get(node.id)!;
      if (target.status !== "pending" || run.notifications[node.id]) continue;
      const sources = edges.filter((edge) => edge.target === node.id).map((edge) => states.get(edge.source)!);
      const review = sources.filter((source) => source.status === "review");
      if (!review.length || sources.some((source) => source.status !== "review" && !terminalStatuses.has(source.status))) continue;
      const jobs = await Promise.all(review.map((source) => {
        const jobId = source.attempts.at(-1)?.jobId;
        return jobId ? this.jobs.get(scope, jobId) : undefined;
      }));
      if (jobs.some((job) => !job?.receipt)) continue;
      await this.notifyGate(scope, paseo, run, { ...target, status: "review" }, sources);
    }
  }

  private async pump(scope: WorkspaceScope, paseo: PaseoApi, run: Run) {
    if (!["running", "paused", "review", "canceling"].includes(run.status)) return;
    const graph = executionGraph(run.template.graph);
    const edges = flowLines(graph);
    const states = new Map(run.nodes.map((node) => [node.id, node]));
    for (const active of run.nodes.filter((node) => waitingStatuses.has(node.status))) {
      await this.settle(scope, run, active);
      if (run.status === "canceling" && waitingStatuses.has(active.status)) {
        const attempt = active.attempts.at(-1);
        if (attempt?.jobId) {
          const job = await this.jobs.get(scope, attempt.jobId);
          if (job?.type === "command") await this.jobs.cancel(scope, job.id).catch((error) => { active.issue = errorMessage(error); });
          await this.settle(scope, run, active);
        } else if (attempt?.agentId) {
          const handle = paseo.agents.ref(attempt.agentId);
          try {
            await handle.archive();
            const stopped = await handle.waitForFinish(2500);
            if (stopped.status === "idle" || stopped.status === "error") active.status = "canceled";
            else active.issue = "等待 Agent 确认停止。";
          } catch {
            active.issue = "Agent 退出结果待核对。";
          }
        }
      }
    }
    if (run.status === "canceling") {
      if (!run.nodes.some((node) => waitingStatuses.has(node.status) || node.status === "review")) run.status = "canceled";
      await this.putRun(scope, run);
      if (run.status === "canceled" && hasRoundCallback(run)) await this.notifyRound(scope, paseo, run);
      return;
    }
    if (run.nodes.some((node) => node.status === "review")) run.status = "review";
    if (run.status === "review" && !this.stopping) {
      if (hasRoundCallback(run) && !run.nodes.some((node) => waitingStatuses.has(node.status))) await this.notifyRound(scope, paseo, run);
      else if (!hasRoundCallback(run)) await this.notifyReviewJoins(scope, paseo, run, graph, states);
    }
    if (this.stopping || run.status !== "running") {
      await this.putRun(scope, run);
      return;
    }
    for (const state of run.nodes.filter((node) => node.status === "failed")) {
      const feedback = feedbackFor(graph, state.id);
      if (feedback && states.get(feedback.root.id)!.attempts.length <= (feedback.root.data.retryLimit ?? 0)) {
        for (const id of feedback.ids) this.reset(states.get(id)!);
      }
    }
    let slots = run.parallelism - run.nodes.filter((node) => waitingStatuses.has(node.status)).length;
    for (const node of orderGraph(graph)) {
      const state = states.get(node.id)!;
      if (state.status !== "pending") continue;
      const incoming = edges.filter((edge) => edge.target === node.id);
      const sources = incoming.map((edge) => states.get(edge.source)!);
      if (sources.some((source) => !terminalStatuses.has(source.status))) continue;
      const eligible = incoming.filter((edge, index) => takesEdge(edge, sources[index]));
      if (node.kind === "join" && sources.some((source) => source.status !== "skipped")) {
        this.setJoin(state, sources, eligible.length, incoming.length);
        if (node.data.decisionRecipient || (node.data.notify && !hasRoundCallback(run))) {
          await this.notifyGate(scope, paseo, run, state, sources, node.data.decisionRecipient);
        }
      } else if (incoming.length && !eligible.length) state.status = "skipped";
      else if (node.kind === "approval" || node.kind === "pause") state.status = "approval";
      else if (!["command", "external"].includes(node.kind) && !isAgent(node)) state.status = "passed";
      else if (slots > 0) {
        await this.dispatch(scope, paseo, run, graph, node, state, states);
        slots--;
        if (run.status !== "running") break;
      }
    }
    const terminal = run.status === "running" && this.terminalStatus(run, graph, states);
    if (terminal) run.status = terminal;
    await this.putRun(scope, run);
    if (hasRoundCallback(run) && (run.status === "completed" || run.status === "failed")) await this.notifyRound(scope, paseo, run);
  }
}
