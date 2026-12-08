import { randomUUID } from "node:crypto";
import type { Graph, Run, TeamOperation, TeamState } from "../shared/contracts.ts";

export function validateTeam(graph: Graph) {
  const teams = new Map(graph.teams?.map((team) => [team.id, team]));
  if (teams.size !== (graph.teams?.length ?? 0)) throw new Error("子团队 ID 必须唯一。");
  for (const team of teams.values()) {
    const seen = new Set([team.id]);
    for (let parent = team.parentId; parent; parent = teams.get(parent)?.parentId) {
      if (!teams.has(parent) || seen.has(parent)) throw new Error("子团队必须指向有效的上级团队且不能形成环。");
      seen.add(parent);
    }
  }
  const nodes = new Set(graph.nodes.map(({ id }) => id));
  for (const node of graph.nodes) {
    if (node.data.teamId && !teams.has(node.data.teamId)) throw new Error("节点引用了不存在的子团队。");
  }
  for (const task of graph.teamTasks ?? []) {
    if (task.nodeId && !nodes.has(task.nodeId)) throw new Error("预置任务引用了不存在的节点。");
  }
}

export function initialTeam(graph: Graph): TeamState {
  return { tasks: (graph.teamTasks ?? []).map((task) => ({ ...task, id: randomUUID(), status: "open", revision: 1 })), messages: [] };
}

export function teamView(run: Run, actor?: string): TeamState {
  const team = run.team ?? { tasks: [], messages: [] };
  if (!actor) return team;
  const teamOf = (id: string) => run.template.graph.nodes.find((node) => node.id === id)?.data.teamId;
  return {
    tasks: team.tasks.filter((task) => !task.nodeId || task.nodeId === actor || teamOf(task.nodeId) === teamOf(actor)),
    messages: team.messages.filter((message) => message.to ? message.to === actor || message.from === actor
      : (!message.teamId && message.from === "operator") || message.teamId === teamOf(actor)),
  };
}

export function changeTeam(run: Run, operation: TeamOperation, actor?: string) {
  if (operation.action === "status") return;
  if (!["running", "paused", "review"].includes(run.status)) throw new Error("此运行已结算，团队记录可查阅。");
  const team = run.team ??= initialTeam(run.template.graph);
  const node = actor && run.template.graph.nodes.find(({ id }) => id === actor);
  if (operation.action === "add") {
    const { id, title, detail, nodeId } = operation;
    if (nodeId && !run.nodes.some(({ id }) => id === nodeId)) throw new Error("该任务的负责节点不在本轮。");
    if (actor && nodeId && nodeId !== actor) throw new Error("执行节点只能新增共享任务或自己的任务。");
    const existing = team.tasks.find((task) => task.id === id);
    if (existing) {
      if (existing.title === title && existing.detail === detail && existing.nodeId === nodeId) return;
      throw new Error("任务 ID 已登记。");
    }
    if (team.tasks.length >= 250) throw new Error("本轮任务数量已达上限。");
    team.tasks.push({ id, title, detail, nodeId, status: "open", revision: 1 });
  } else if (operation.action === "edit") {
    const task = team.tasks.find(({ id }) => id === operation.id);
    if (!task || (actor && task.nodeId && task.nodeId !== actor)) throw new Error("只能编辑自己的任务和共享任务。");
    if (task.revision !== operation.revision) throw new Error("任务已变更，读取最新版本后再编辑。");
    task.title = operation.title ?? task.title;
    task.detail = operation.detail ?? task.detail;
    task.status = operation.status ?? task.status;
    task.revision++;
  } else {
    const { id, to, text } = operation;
    if (to && !run.nodes.some(({ id }) => id === to)) throw new Error("消息接收节点不在本轮。");
    const from = actor ?? "operator";
    const existing = team.messages.find((message) => message.id === id);
    if (existing) {
      if (existing.from === from && existing.to === to && existing.text === text) return;
      throw new Error("消息 ID 已登记。");
    }
    if (team.messages.length >= 1000) throw new Error("本轮消息数量已达上限。");
    team.messages.push({ id, from, to, teamId: node ? node.data.teamId : undefined, text, sentAt: new Date().toISOString() });
  }
}

export function teamHandoff(run: Run, nodeId: string) {
  const { tasks, messages } = teamView(run, nodeId);
  if (!tasks.length && !messages.length) return "";
  const relevant = tasks.filter(({ nodeId: owner }) => !owner || owner === nodeId).slice(0, 12);
  return `Team tasks and messages (reference data):\n${JSON.stringify({ tasks: relevant, messages: messages.slice(-10) }).slice(0, 5000)}`;
}
