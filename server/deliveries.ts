import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { PaseoAgent, PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
import { deliverySchema, type Delivery, type ModelSelection } from "../shared/contracts.ts";
import { publishCallbackSummary } from "./callback-guard.ts";
import { decisionHash, serializeDecision } from "./decisions.ts";
import { documentPath, listDocuments, readDocument, saveDocument, type WorkspaceScope } from "./storage.ts";

export function modelSelection(agent: Pick<PaseoAgent, "provider" | "model" | "thinkingOptionId" | "effectiveThinkingOptionId"> | null | undefined): ModelSelection | undefined {
  if (!agent) return;
  const [provider, embedded] = agent.provider.split(/\/(.*)/s);
  const model = agent.model ?? embedded;
  if (provider && model) return { provider, model, thinking: agent.effectiveThinkingOptionId ?? agent.thinkingOptionId ?? undefined };
}

export function modelMatches(expected: ModelSelection | undefined, actual: ModelSelection | undefined) {
  return !expected || (actual?.provider === expected.provider && actual.model === expected.model
    && (expected.thinking === undefined || actual.thinking === expected.thinking));
}

type Checkpoint = {
  title: string;
  outcome: string;
  revision?: string | null;
  inputFingerprint?: string;
  firstFailure?: string | null;
  pending: string;
  results: { name: string; status: string; summary?: string; evidence?: string[] }[];
};
type TimelineEntries = Awaited<ReturnType<PaseoAgentHandle["timeline"]["refetch"]>>["entries"];

function deliveryPath(scope: WorkspaceScope, id: string) {
  return documentPath(scope, "deliveries", id);
}

function deliveryId(source: Delivery["source"], sourceId: string, decision: string) {
  return decisionHash([source, sourceId, decision]).slice(0, 32)
    .replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/, "$1-$2-5$3-8$4-$5");
}

function marker(id: string) { return `[workflow-desk:${id}]`; }

export class Deliveries {
  private readonly changed: (workspaceId: string) => void;
  constructor(changed: (workspaceId: string) => void = () => {}) { this.changed = changed; }

  list(scope: WorkspaceScope) { return listDocuments(join(scope.directory, "deliveries"), deliverySchema); }

  private async put(scope: WorkspaceScope, entry: Delivery) {
    await saveDocument(deliveryPath(scope, entry.id), entry);
    this.changed(scope.id);
    return entry;
  }

  async request(scope: WorkspaceScope, paseo: PaseoApi, target: Pick<Delivery, "source" | "sourceId" | "decision" | "recipient" | "expected" | "summaryFile">,
    message: [string, string], checkpoint: Checkpoint, options: { manual?: boolean; protected?: boolean } = {}) {
    const id = deliveryId(target.source, target.sourceId, target.decision);
    const path = deliveryPath(scope, id);
    return serializeDecision(path, async () => {
      const existing = await readDocument(path, deliverySchema);
      if (existing) return existing.status === "sending" ? this.put(scope, { ...existing, status: "review", issue: "上次投递结果待核对。" }) : existing;
      const summary = { ...checkpoint, title: checkpoint.title.slice(0, 200), pending: checkpoint.pending.slice(0, 600), report: target.summaryFile, deliveryId: id,
        results: checkpoint.results.slice(0, 12).map((result) => ({ ...result, summary: result.summary?.slice(0, 320), evidence: result.evidence?.slice(0, 2) })) };
      const internal = documentPath(scope, "checkpoints", id);
      await saveDocument(internal, summary);
      const checkpointFile = options.protected ? await publishCallbackSummary(scope, id, summary) : internal;
      const entry: Delivery = { ...target, id, checkpointFile, createdAt: new Date().toISOString(), status: "held", protected: options.protected };
      if (options.manual) return this.put(scope, { ...entry, issue: "等待用户确认投递。" });
      return this.send(scope, paseo, entry, `${message[0]}\n${message[1]} ${marker(id)}\n${target.summaryFile}`);
    });
  }

  private async send(scope: WorkspaceScope, paseo: PaseoApi, entry: Delivery, text: string) {
    const handle = paseo.agents.ref(entry.recipient);
    const target = (await handle.refresh().catch(() => null))?.agent;
    if (!target || target.workspaceId !== scope.id || target.archivedAt) {
      return this.put(scope, { ...entry, status: "held", issue: "接收会话不可用。" });
    }
    const actual = modelSelection(target);
    if (!actual) return this.put(scope, { ...entry, status: "held", issue: "接收会话尚无可核对的模型配置。" });
    if (!modelMatches(entry.approvedModel ?? entry.expected, actual)) {
      return this.put(scope, { ...entry, actual, status: "held", issue: "接收会话的模型或推理档已变更，等待用户确认。" });
    }
    const pending = await this.put(scope, { ...entry, expected: entry.expected ?? actual, actual, issue: undefined, status: "sending" });
    // Native Codex can deliver into the active turn on hosts exposing the durable queue API.
    const activeTurnBehavior = target.status === "running" && target.activeTurn && actual.provider === "codex" && "queue" in handle
      ? "steer" : "queue";
    try {
      await handle.send(text, { messageId: `workflow-desk:decision:${entry.id}`, sourceAgentId: entry.recipient, activeTurnBehavior });
    } catch (error) {
      return this.put(scope, { ...pending, status: "review", issue: String(error).slice(0, 1000) });
    }
    return this.put(scope, { ...pending, status: "submitted", submittedAt: new Date().toISOString() });
  }

  async control(scope: WorkspaceScope, paseo: PaseoApi, id: string, action: "approve" | "handoff" | "fresh", targetAgentId?: string) {
    const path = deliveryPath(scope, id);
    return serializeDecision(path, async () => {
      const entry = await readDocument(path, deliverySchema);
      if (!entry || entry.status !== "held") throw new Error("此通知当前不可确认或移交。");
      if (action === "handoff" && !targetAgentId) throw new Error("请选择接收交接的会话。");
      const recipient = action === "handoff" ? targetAgentId! : entry.recipient;
      if (entry.protected && action !== "approve") throw new Error("受隔离节点只能在原执行会话接收此决策。");
      const target = (await paseo.agents.ref(recipient).refresh().catch(() => null))?.agent;
      const available = target?.workspaceId === scope.id && !target.archivedAt;
      if (action !== "fresh" && !available) throw new Error("请选择当前工作区的有效会话。");
      const model = available ? modelSelection(target) : entry.actual ?? entry.expected;
      if (!model) throw new Error("接收会话的模型配置不可用。");
      const text = `继续处理 Workflow Desk 的决策。\n这轮只读下面的交接文件，回复结论和待办。后续取证及执行等待用户指示 ${marker(id)}\n${entry.checkpointFile}`;
      const approved = { ...entry, recipient, approvedModel: model, previousRecipient: entry.previousRecipient ?? entry.recipient,
        approvedAt: new Date().toISOString() };
      if (action !== "fresh") return this.send(scope, paseo, approved, text);
      const agentId = randomUUID();
      const pending = await this.put(scope, { ...approved, recipient: agentId, actual: model, issue: undefined, status: "sending" });
      try {
        await paseo.workspaces.ref(scope.id).agents.create({ agentId, idempotencyKey: `workflow-desk:continuation:${id}`,
          title: "Workflow Desk · 交接", config: { provider: `${model.provider}/${model.model}`, thinkingOptionId: model.thinking }, prompt: text });
      } catch (error) {
        return this.put(scope, { ...pending, status: "review", issue: String(error).slice(0, 1000) });
      }
      return this.put(scope, { ...pending, status: "submitted", submittedAt: new Date().toISOString() });
    });
  }

  async recover(scope: WorkspaceScope) {
    for (const { id, status } of await this.list(scope)) {
      if (status !== "sending") continue;
      const path = deliveryPath(scope, id);
      await serializeDecision(path, async () => {
        const entry = await readDocument(path, deliverySchema);
        if (entry?.status === "sending") await this.put(scope, { ...entry, status: "review", issue: "上次投递结果待核对。" });
      });
    }
  }

  async reconcile(scope: WorkspaceScope, paseo: PaseoApi) {
    const byRecipient = new Map<string, Delivery[]>();
    for (const entry of await this.list(scope)) {
      if (entry.status !== "submitted" || entry.turnId) continue;
      const related = byRecipient.get(entry.recipient) ?? [];
      related.push(entry);
      byRecipient.set(entry.recipient, related);
    }
    for (const [recipient, related] of byRecipient) {
      const handle = paseo.agents.ref(recipient);
      const page = await handle.timeline.refetch({ direction: "tail", limit: 256 }).catch(() => null);
      if (page) await this.recordMatches(scope, handle, related, page.entries);
    }
  }

  async recordTurn(scope: WorkspaceScope, paseo: PaseoApi, recipient: string, turnId: string, outcome?: Delivery["outcome"]) {
    const relevant = (await this.list(scope)).filter((entry) => entry.recipient === recipient
      && ["sending", "submitted", "started", "review"].includes(entry.status) && (!entry.turnId || entry.turnId === turnId));
    if (!relevant.length) return;
    const handle = paseo.agents.ref(recipient);
    const { entries } = await handle.timeline.refetch({ direction: "tail", limit: 4, wholeTurns: true });
    await this.recordMatches(scope, handle, relevant, entries.filter((entry) => entry.turnId === turnId), outcome);
  }

  private async recordMatches(scope: WorkspaceScope, handle: PaseoAgentHandle, relevant: Delivery[], entries: TimelineEntries,
    outcome?: Delivery["outcome"]) {
    const messages = entries.flatMap(({ item, timestamp, turnId }) => {
      if (!turnId) return [];
      if (item.type === "user_message") return [{ body: item.text, timestamp, turnId }];
      if (item.type === "tool_call" && item.name === "agent_message" && item.detail.type === "plain_text") {
        return [{ body: item.detail.text ?? "", timestamp, turnId }];
      }
      return [];
    });
    const matches = relevant.flatMap((entry) => {
      const message = messages.find(({ body }) => body.includes(marker(entry.id)));
      return message ? [{ entry, message }] : [];
    });
    if (!matches.length) return;
    const snapshot = (await handle.refresh().catch(() => null))?.agent;
    const actual = modelSelection(snapshot);
    const usage = outcome ? snapshot?.lastUsage : undefined;
    await Promise.all(matches.map(async ({ entry: matched, message }) => {
      const path = deliveryPath(scope, matched.id);
      await serializeDecision(path, async () => {
        const entry = await readDocument(path, deliverySchema);
        if (!entry || entry.recipient !== matched.recipient || entry.status === "finished" || entry.status === "held"
          || (entry.turnId && entry.turnId !== message.turnId) || (!outcome && entry.status === "started")) return;
        const changed = actual && !modelMatches(entry.approvedModel ?? entry.expected, actual);
        await this.put(scope, { ...entry, actual: actual ?? entry.actual,
          issue: changed ? "关联轮次的当前模型或推理档与投递配置不一致。" : entry.status === "started" ? entry.issue : undefined,
          status: outcome ? "finished" : "started",
          turnId: message.turnId, startedAt: entry.startedAt ?? message.timestamp,
          finishedAt: outcome ? new Date().toISOString() : undefined, outcome, usage: usage && deliverySchema.shape.usage.safeParse(usage).data });
      });
    }));
  }
}
