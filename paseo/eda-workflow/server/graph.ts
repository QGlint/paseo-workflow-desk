import type { Graph, GraphLine, GraphNode, RunNode } from "../shared/contracts.ts";
import { NODE_KINDS } from "./vendor/graph/model.js";
import { validateFlow as validateDshGraph } from "./vendor/graph/validate.js";

export function isAgent(node: GraphNode): boolean {
  return node.kind === "agent" || node.kind === "parent";
}

export function validateGraph(graph: Graph): void {
  const unknown = graph.nodes.find((node) => !NODE_KINDS.includes(node.kind));
  if (unknown) throw new Error(`未知的 DSH 节点类型：${unknown.kind}。`);
  const lines = new Set(graph.lines.map((line) => line.id));
  if (lines.size !== graph.lines.length) throw new Error("连线 ID 重复。");
  const issues = validateDshGraph(graph);
  if (issues.length) throw new Error(issues.map((issue: { message: string }) => issue.message).join("\n"));
}

export function flowLines(graph: Graph): GraphLine[] {
  return graph.lines.filter((line) => line.sourceHandle === "flow-out" && line.targetHandle === "flow-in");
}

export function orderGraph(graph: Graph): GraphNode[] {
  const edges = flowLines(graph);
  const indegree = new Map(graph.nodes.map((node) => [node.id, 0]));
  for (const edge of edges) indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1);
  const ready = graph.nodes.filter((node) => indegree.get(node.id) === 0);
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  for (let index = 0; index < ready.length; index++) {
    for (const edge of edges.filter((line) => line.source === ready[index].id)) {
      const remaining = (indegree.get(edge.target) ?? 0) - 1;
      indegree.set(edge.target, remaining);
      const node = nodes.get(edge.target);
      if (remaining === 0 && node) ready.push(node);
    }
  }
  if (ready.length !== graph.nodes.length) throw new Error("首版可运行流程必须是无环图。");
  return ready;
}

export function validateRunnableGraph(graph: Graph): void {
  validateGraph(graph);
  for (const node of graph.nodes) {
    if (!isAgent(node) && !["start", "end", "task", "step"].includes(node.kind)) {
      throw new Error(`节点 ${node.data.label} 的类型 ${node.kind} 暂未接入 Codex 执行。`);
    }
    if (node.data.groupId) throw new Error("Team 成员暂未接入 Codex 执行。");
  }
  for (const line of graph.lines) {
    if (line.sourceHandle === "db-out" || line.condition?.type === "content") {
      throw new Error("首版支持流程、上下文及通过／失败分支。此图包含尚未接入的连线。");
    }
  }
  const start = graph.nodes.find((node) => node.kind === "start");
  if (!start || !graph.nodes.some((node) => node.kind === "end")) throw new Error("流程需要启动和结束节点。");
  if (!graph.nodes.some(isAgent)) throw new Error("流程至少需要一个角色节点。");
  const edges = flowLines(graph);
  const ordered = orderGraph(graph);
  const reached = new Set([start.id]);
  for (const node of ordered) {
    if (!reached.has(node.id) && node.kind !== "task") throw new Error(`节点 ${node.data.label} 无法从启动节点到达。`);
    const outgoing = edges.filter((edge) => edge.source === node.id);
    if (!outgoing.length && node.kind !== "end" && node.kind !== "task") throw new Error(`节点 ${node.data.label} 需要后继节点。`);
    if (outgoing.some((edge) => edge.condition) && !isAgent(node)) throw new Error("通过／失败条件只能接在角色节点后。");
    if (reached.has(node.id)) for (const edge of outgoing) reached.add(edge.target);
  }
}

export function takesEdge(edge: GraphLine, source: RunNode): boolean {
  return source.status === "passed" && edge.condition?.type !== "fail"
    || source.status === "failed" && edge.condition?.type === "fail";
}

export function nodePrompt(graph: Graph, node: GraphNode, states: Map<string, RunNode>): string {
  const inputs = graph.lines.flatMap((line) => {
    if (line.target !== node.id) return [];
    const source = states.get(line.source);
    if (!source || (line.sourceHandle === "flow-out" && !takesEdge(line, source))) return [];
    const sourceNode = graph.nodes.find((candidate) => candidate.id === line.source);
    const content = source.output ?? (sourceNode?.kind === "task" || sourceNode?.kind === "start" ? sourceNode.data.content : undefined);
    return content ? [{ label: sourceNode?.data.label ?? source.id, content: content.slice(0, 12_000) }] : [];
  });
  const task = node.data.content || node.data.systemPrompt || node.data.label;
  return [
    task,
    "Use the supplied inputs as task context. If you submit an EDA job, wait for its result and inspect the logs before concluding.",
    inputs.length ? `Upstream results and context:\n${JSON.stringify(inputs).slice(0, 48_000)}` : "",
    'Return a final JSON object with "verdict" ("pass" or "fail") and "summary".',
  ].filter(Boolean).join("\n\n");
}
