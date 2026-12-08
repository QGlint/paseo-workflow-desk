import { randomUUID } from "node:crypto";
import type { PaseoApi } from "@getpaseo/client";
import type { Graph, Run } from "../shared/contracts.ts";
import { modelSelection } from "./deliveries.ts";
import type { WorkspaceScope } from "./storage.ts";

export async function sessionDraft(scope: WorkspaceScope, paseo: PaseoApi, agentId: string, runs: Run[]): Promise<Graph> {
  const directory = (await paseo.agents.list()).entries.map(({ agent }) => agent);
  const root = directory.find(({ id, workspaceId }) => id === agentId && workspaceId === scope.id);
  if (!root || root.archivedAt) throw new Error("请选择当前工作区的可用会话。");
  const previous = runs.filter((run) => run.parentId === root.id && run.status === "completed" && !run.acceptance && !run.callbackOnly)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  const id = randomUUID();
  if (previous) return { ...previous.template.graph, id, name: `${previous.template.graph.name.slice(0, 186)} · 草稿`,
    source: { agentId, runId: previous.id }, nodes: previous.template.graph.nodes.map((node) => {
      const data = { ...node.data };
      delete data.role;
      return { ...node, data };
    }) };
  const children = directory.filter((agent) =>
    agent.labels?.["paseo.parent-agent-id"] === root.id && agent.workspaceId === scope.id && !agent.background).slice(0, 16);
  const members = children.length ? children : [root];
  const roles = await Promise.all(members.map(async (agent, index) => {
    const timeline = await paseo.agents.ref(agent.id).timeline.refetch({ direction: "tail", limit: 20 }).catch(() => null);
    const task = timeline?.entries.findLast(({ item }) => item.type === "user_message")?.item;
    const model = modelSelection(agent);
    return { id: `role-${index + 1}`, kind: "agent", position: { x: 260, y: 120 * index },
      data: { label: (agent.title || `角色 ${index + 1}`).slice(0, 200),
        content: task?.type === "user_message" ? task.text.slice(0, 2500) : undefined,
        provider: model?.provider, model: model?.model, thinkingOptionId: model?.thinking, sourceAgentId: agent.id } };
  }));
  const edge = (source: string, target: string) => ({ id: `${source}:${target}`, source, target,
    sourceHandle: "flow-out", targetHandle: "flow-in" });
  return { id, name: `${(root.title || "会话").slice(0, 186)} · 草稿`, mode: "mode1", delivery: "manual",
    source: { agentId }, nodes: [
      { id: "start", kind: "start", data: { label: "开始" }, position: { x: 30, y: 0 } },
      ...roles, { id: "end", kind: "end", data: { label: "结束" }, position: { x: 520, y: 0 } },
    ], lines: roles.flatMap(({ id }) => [edge("start", id), edge(id, "end")]) };
}
