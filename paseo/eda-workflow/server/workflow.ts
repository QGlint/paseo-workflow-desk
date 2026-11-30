import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { z } from "zod";
import {
  nodeIdentity, nodeMetadataKey, runSchema, templateSchema,
  type Graph, type NodeIdentity, type Run, type RunNode,
} from "../shared/contracts.ts";
import type { WorkspaceEda } from "./eda.ts";
import { flowLines, isAgent, nodePrompt, orderGraph, takesEdge, validateGraph, validateRunnableGraph } from "./graph.ts";
import { documentPath, listDocuments, readDocument, saveDocument, type WorkspaceScope } from "./storage.ts";

const verdict = z.object({ verdict: z.enum(["pass", "fail"]), summary: z.string().min(1) });
const outputSchema = {
  type: "object",
  properties: { verdict: { type: "string", enum: ["pass", "fail"] }, summary: { type: "string" } },
  required: ["verdict", "summary"],
  additionalProperties: false,
};
const waitingStatuses = new Set(["dispatching", "running"]);
const terminalStatuses = new Set(["passed", "failed", "skipped"]);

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

export function isCodex(provider: string): boolean {
  return provider === "codex" || provider.startsWith("codex/");
}

export class Workflows {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly ownedRuns = new Set<string>();
  private stopping = false;

  private readonly eda: WorkspaceEda;
  private readonly changed: (id: string) => void;

  constructor(eda: WorkspaceEda, changed: (id: string) => void) {
    this.eda = eda;
    this.changed = changed;
  }

  stop(): void {
    this.stopping = true;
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

  async writeTemplate(scope: WorkspaceScope, graph: Graph, id?: string, revision?: number) {
    validateGraph(graph);
    const templateId = id ?? randomUUID();
    const path = documentPath(scope, "templates", templateId);
    return this.serialize(path, async () => {
      const current = await readDocument(path, templateSchema);
      if (id && (!current || revision !== current.revision)) throw new Error("模板已被修改。请重新打开模板后再保存。");
      const updated = { id: templateId, revision: (current?.revision ?? 0) + 1, graph };
      await saveDocument(path, updated);
      this.changed(scope.id);
      return updated;
    });
  }

  private getRun(scope: WorkspaceScope, id: string) {
    return readDocument(documentPath(scope, "runs", id), runSchema);
  }

  private async putRun(scope: WorkspaceScope, run: Run) {
    run.updatedAt = new Date().toISOString();
    await saveDocument(documentPath(scope, "runs", run.id), run);
    this.changed(scope.id);
  }

  async start(scope: WorkspaceScope, paseo: PaseoApi, options: { runId: string; templateId: string; revision: number; parentId: string }) {
    const key = documentPath(scope, "runs", options.runId);
    const run = await this.serialize(key, async () => {
      const existing = await this.getRun(scope, options.runId);
      if (existing) {
        if (existing.parentId !== options.parentId || existing.template.id !== options.templateId
          || existing.template.revision !== options.revision) throw new Error("运行请求 ID 已绑定到另一份请求。");
        return existing;
      }
      const template = await readDocument(documentPath(scope, "templates", options.templateId), templateSchema);
      if (!template || template.revision !== options.revision) throw new Error("模板版本已变化，请重新选择模板。");
      validateRunnableGraph(template.graph);
      const agent = (await paseo.agents.ref(options.parentId).refresh())?.agent;
      if (!agent || agent.workspaceId !== scope.id || agent.archivedAt || !isCodex(agent.provider)) {
        throw new Error("请选择当前工作区的 Codex 父 Agent。");
      }
      const provider = agent.provider.includes("/") ? agent.provider : agent.model ? `${agent.provider}/${agent.model}` : null;
      if (!provider) throw new Error("父 Agent 尚无已知模型。请先在原生会话中选定模型。");
      const timestamp = new Date().toISOString();
      const newRun: Run = {
        id: options.runId, parentId: agent.id, provider, modeId: agent.currentModeId ?? undefined,
        thinkingOptionId: agent.thinkingOptionId ?? undefined, template, status: "running", createdAt: timestamp, updatedAt: timestamp,
        nodes: template.graph.nodes.map((node) => ({ id: node.id, status: "pending", attempts: [] })),
      };
      await this.putRun(scope, newRun);
      this.ownedRuns.add(key);
      return newRun;
    });
    if (this.ownedRuns.has(key)) this.queuePump(scope, paseo, run.id);
    return run;
  }

  async control(scope: WorkspaceScope, paseo: PaseoApi, id: string, action: "pause" | "resume" | "retry", nodeId?: string) {
    await this.recover(scope, paseo, id);
    const key = documentPath(scope, "runs", id);
    const run = await this.serialize(key, async () => {
      const current = await this.getRun(scope, id);
      if (!current) throw new Error("当前工作区没有该运行。");
      if (action === "pause" && current.status === "running") current.status = "paused";
      if (action === "resume" && current.status === "paused") current.status = "running";
      if (action === "retry") {
        const node = current.nodes.find((candidate) => candidate.id === nodeId);
        if (!node || node.status !== "review") throw new Error("只能重试待核对的节点。");
        const previousId = node.attempts.at(-1)?.agentId;
        if (previousId) {
          const previous = (await paseo.agents.ref(previousId).refresh())?.agent;
          if (previous?.status === "running" || previous?.status === "initializing") throw new Error("上一轮 Agent 仍在运行。");
          const jobs = (await this.eda.list(scope)).filter((job) => job.ownerSessionId === previousId);
          if (jobs.some((job) => ["running", "unobserved"].includes(job.status))) throw new Error("请先确认上一轮 EDA 作业已退出。");
        }
        node.status = "pending";
        delete node.issue;
        delete node.output;
        current.status = "running";
      }
      this.ownedRuns.add(key);
      await this.putRun(scope, current);
      return current;
    });
    this.queuePump(scope, paseo, id);
    return run;
  }

  async recover(scope: WorkspaceScope, paseo: PaseoApi, id: string) {
    const key = documentPath(scope, "runs", id);
    if (this.ownedRuns.has(key)) return;
    await this.serialize(key, async () => {
      if (this.ownedRuns.has(key)) return;
      const run = await this.getRun(scope, id);
      if (!run || !["running", "paused"].includes(run.status)) return;
      const jobs = await this.eda.list(scope);
      let changed = false;
      for (const node of run.nodes.filter((candidate) => waitingStatuses.has(candidate.status))) {
        const attempt = node.attempts.at(-1);
        if (!attempt) continue;
        const jobList = jobs.filter((job) => job.ownerSessionId === attempt.agentId);
        if (attempt.result && !jobList.some((job) => job.status === "running")) {
          this.settleNode(run, node, jobList);
          changed = true;
          continue;
        }
        const agent = (await paseo.agents.ref(attempt.agentId).refresh())?.agent;
        if (agent?.workspaceId === scope.id && agent.status === "running"
          && (!attempt.turnId || attempt.turnId === agent.activeTurn?.turnId)) continue;
        node.status = "review";
        node.issue = "上次派发缺少可核实的轮次结果。请检查子 Agent 和作业后决定是否重试。";
        run.status = "review";
        changed = true;
      }
      if (run.status === "running" && !run.nodes.some((node) => waitingStatuses.has(node.status))) {
        run.status = "paused";
        changed = true;
      }
      if (changed) await this.putRun(scope, run);
    });
  }

  async resolveAttempt(scope: WorkspaceScope, input: { id: string; workspaceId: string | null; provider: string; metadata: Readonly<Record<string, unknown>> }) {
    if (input.workspaceId !== scope.id || !isCodex(input.provider)) return null;
    const identity = nodeIdentity.safeParse(input.metadata[nodeMetadataKey]);
    if (!identity.success || identity.data.workspaceId !== scope.id) return null;
    const run = await this.getRun(scope, identity.data.runId);
    const state = run?.nodes.find((node) => node.id === identity.data.nodeId);
    const attempt = state?.attempts.at(-1);
    const node = run?.template.graph.nodes.find((value) => value.id === identity.data.nodeId);
    if (!run || !state || !attempt || !node || !waitingStatuses.has(state.status)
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
    let output = detail;
    if (turnId && outcome === "completed") {
      try {
        const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
        const messages = page.entries.flatMap(({ turnId: id, item }) =>
          id === turnId && item.type === "assistant_message" ? [item.text] : []);
        output = messages.at(-1) ?? "";
      } catch (error) {
        console.error("eda-workflow: could not read the completed turn", error);
      }
    }
    const updated = await this.updateAttempt(scope, identity, agentId, (node) => {
      const attempt = node.attempts.at(-1)!;
      if (attempt.result || (attempt.turnId && attempt.turnId !== turnId)) return false;
      attempt.turnId = turnId ?? attempt.turnId;
      attempt.result = { outcome, output: output.slice(0, 40_000) };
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

  private settleNode(run: Run, node: RunNode, jobs: Awaited<ReturnType<WorkspaceEda["list"]>>) {
    const result = node.attempts.at(-1)?.result;
    if (!result || jobs.some((job) => job.status === "running")) return false;
    const structured = resultOf(result.output);
    node.output = structured?.summary || result.output;
    if (jobs.some((job) => ["unobserved", "interrupted"].includes(job.status))
      || (result.outcome === "completed" && !structured)) {
      node.status = "review";
      node.issue = "Agent 没有返回可验证的结论，或有作业退出状态待核对。";
      run.status = "review";
    } else {
      const failedJob = jobs.find((job) => job.status !== "completed");
      node.status = result.outcome === "completed" && structured?.verdict === "pass" && !failedJob ? "passed" : "failed";
      if (failedJob) node.issue = `EDA 作业 ${failedJob.id} 结束于 ${failedJob.status}。`;
    }
    return true;
  }

  private async pump(scope: WorkspaceScope, paseo: PaseoApi, run: Run) {
    if (!["running", "paused"].includes(run.status)) return;
    const graph = run.template.graph;
    const edges = flowLines(graph);
    const states = new Map(run.nodes.map((node) => [node.id, node]));
    const active = run.nodes.find((node) => waitingStatuses.has(node.status));
    if (active) {
      const attempt = active.attempts.at(-1);
      if (!attempt?.result) return;
      const jobs = (await this.eda.list(scope)).filter((job) => job.ownerSessionId === attempt.agentId);
      if (!this.settleNode(run, active, jobs)) return;
      await this.putRun(scope, run);
    }
    if (this.stopping || run.status !== "running") return;
    for (const node of orderGraph(graph)) {
      const state = states.get(node.id)!;
      if (state.status !== "pending") continue;
      const incoming = edges.filter((edge) => edge.target === node.id);
      if (incoming.some((edge) => !terminalStatuses.has(states.get(edge.source)!.status))) continue;
      if (incoming.length && !incoming.some((edge) => takesEdge(edge, states.get(edge.source)!))) {
        state.status = "skipped";
        continue;
      }
      if (!isAgent(node)) {
        state.status = "passed";
        continue;
      }
      const attempt = { number: state.attempts.length + 1, agentId: randomUUID(), turnId: null, dispatchTime: new Date().toISOString() };
      state.attempts.push(attempt);
      state.status = "dispatching";
      await this.putRun(scope, run);
      try {
        await paseo.workspaces.ref(scope.id).agents.create({
          idempotencyKey: `${run.id}/${node.id}/${attempt.number}`,
          agentId: attempt.agentId,
          parent: run.parentId,
          background: false,
          config: { provider: run.provider, modeId: run.modeId, thinkingOptionId: run.thinkingOptionId },
          title: `${run.template.graph.name} · ${node.data.label}`.slice(0, 160),
          prompt: nodePrompt(graph, node, states),
          outputSchema,
          labels: { "eda-workflow-run": run.id },
          metadata: { [nodeMetadataKey]: { workspaceId: scope.id, runId: run.id, nodeId: node.id, attempt: attempt.number } },
        });
        state.status = "running";
      } catch (error) {
        state.status = "review";
        state.issue = `派发结果待核对：${errorMessage(error)}`;
        run.status = "review";
      }
      await this.putRun(scope, run);
      return;
    }
    const unresolvedFailure = run.nodes.some((node) => node.status === "failed"
      && !edges.some((edge) => edge.source === node.id && edge.condition?.type === "fail"
        && states.get(edge.target)?.status === "passed"));
    const reachedEnd = graph.nodes.some((node) => node.kind === "end" && states.get(node.id)?.status === "passed");
    run.status = reachedEnd && !unresolvedFailure ? "completed" : "failed";
    await this.putRun(scope, run);
    this.ownedRuns.delete(documentPath(scope, "runs", run.id));
  }
}
