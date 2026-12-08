import type { Graph, GraphLine, GraphNode, RunNode } from "../shared/contracts.ts";
import { validateTeam } from "./team.ts";
import { NODE_KINDS } from "./vendor/graph/model.js";
import { validateFlow } from "./vendor/graph/validate.js";

const nativeKinds = new Set(["command", "external", "join", "approval"]);
const supported = new Set(["start", "end", "task", "step", "agent", "parent", "proxy", "pause", ...nativeKinds]);

export function isAgent(node: GraphNode): boolean {
  return node.kind === "agent" || node.kind === "parent";
}

export function validateGraph(graph: Graph): void {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  if (nodes.size !== graph.nodes.length) throw new Error("节点 ID 重复。");
  if (new Set(graph.lines.map((line) => line.id)).size !== graph.lines.length) throw new Error("连线 ID 重复。");
  for (const node of nodes.values()) {
    if (!nativeKinds.has(node.kind) && !NODE_KINDS.includes(node.kind)) throw new Error(`未知节点类型：${node.kind}`);
    if (node.kind === "proxy" && !isAgent(nodes.get(node.proxySourceId ?? "") ?? node)) {
      throw new Error(`别名 ${node.data.label} 必须引用一个角色。`);
    }
  }
  for (const line of graph.lines) {
    if (!nodes.has(line.source) || !nodes.has(line.target)) throw new Error("连线引用了不存在的节点。");
    if (!["flow", "ctx", "db"].some((channel) =>
      line.sourceHandle === `${channel}-out` && line.targetHandle === `${channel}-in`)) {
      throw new Error("连线端口类型不匹配。");
    }
    if (line.condition && (!["pass", "fail", "content"].includes(line.condition.type) || line.sourceHandle !== "flow-out")) {
      throw new Error("连线条件无效。");
    }
  }
  if (!graph.nodes.some((node) => nativeKinds.has(node.kind))) {
    const { issues } = validateFlow(graph);
    const structural = issues.filter((issue: { code: string }) => issue.code !== "stageLabelLocked");
    if (structural.length) throw new Error(structural.map((issue: { message: string }) => issue.message).join("\n"));
  }
}

export function executionGraph(graph: Graph): Graph {
  const aliases = new Map(graph.nodes.filter((node) => node.kind === "proxy").map((node) => [node.id, node.proxySourceId!]));
  const unique = new Set<string>();
  const lines = graph.lines.flatMap((edge) => {
    const source = aliases.get(edge.source) ?? edge.source;
    const target = aliases.get(edge.target) ?? edge.target;
    const key = JSON.stringify([source, target, edge.sourceHandle, edge.targetHandle, edge.condition?.type]);
    if (unique.has(key)) return [];
    unique.add(key);
    return [{ ...edge, source, target }];
  });
  return { ...graph, lines, nodes: graph.nodes.filter((node) => node.kind !== "proxy") };
}

function flowOnly(graph: Graph): GraphLine[] {
  return graph.lines.filter((edge) => edge.sourceHandle === "flow-out");
}

function reachable(start: string, edges: GraphLine[]): Set<string> {
  const queue = [start];
  const found = new Set(queue);
  for (let index = 0; index < queue.length; index++) {
    for (const { source, target } of edges) {
      if (source !== queue[index] || found.has(target)) continue;
      found.add(target);
      queue.push(target);
    }
  }
  return found;
}

export function flowLines(graph: Graph): GraphLine[] {
  const edges = flowOnly(graph);
  const forward = edges.filter((edge) => edge.condition?.type !== "fail");
  return edges.filter((edge) => edge.condition?.type !== "fail" || !reachable(edge.target, forward).has(edge.source));
}

export function feedbackFor(graph: Graph, id: string): { root: GraphNode; ids: string[] } | null {
  const forward = flowLines(graph);
  const forwardIds = new Set(forward.map((edge) => edge.id));
  const edge = flowOnly(graph).find((line) => line.source === id && !forwardIds.has(line.id));
  if (!edge) return null;
  const root = graph.nodes.find((node) => node.id === edge.target)!;
  const ids = [...reachable(root.id, forward)].filter((candidate) => reachable(candidate, forward).has(id));
  return { root, ids };
}

export function orderGraph(graph: Graph): GraphNode[] {
  const edges = flowLines(graph);
  const indegree = new Map(graph.nodes.map((node) => [node.id, 0]));
  for (const edge of edges) indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1);
  const ordered = graph.nodes.filter((node) => indegree.get(node.id) === 0);
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  for (let index = 0; index < ordered.length; index++) {
    for (const edge of edges.filter((line) => line.source === ordered[index].id)) {
      const count = indegree.get(edge.target)! - 1;
      indegree.set(edge.target, count);
      if (count === 0) ordered.push(nodes.get(edge.target)!);
    }
  }
  if (ordered.length !== graph.nodes.length) throw new Error("流程包含普通依赖环。");
  return ordered;
}

export function validateRunnableGraph(input: Graph): void {
  validateGraph(input);
  const graph = executionGraph(input);
  validateTeam(graph);
  for (const node of graph.nodes) {
    if (!supported.has(node.kind) || node.data.groupId || node.data.eda === true) {
      throw new Error(`节点 ${node.data.label}（${node.kind}）需要迁移后才能运行。`);
    }
    if (node.kind === "command" && !node.data.command) throw new Error(`节点 ${node.data.label} 缺少命令配置名。`);
  }
  for (const line of graph.lines) {
    if (line.sourceHandle === "db-out" || line.condition?.type === "content") throw new Error("请迁移数据库或自由文本条件连线。");
  }
  const start = graph.nodes.filter((node) => node.kind === "start");
  if (start.length !== 1 || !graph.nodes.some((node) => node.kind === "end")) {
    throw new Error("流程需要一个启动节点和至少一个结束节点。");
  }
  const forward = flowLines(graph);
  const reused = new Set<string>();
  const reached = reachable(start[0].id, forward);
  for (const node of orderGraph(graph)) {
    const incoming = forward.filter((edge) => edge.target === node.id);
    const outgoing = forward.filter((edge) => edge.source === node.id);
    const previous = node.data.reuseFrom;
    if (previous) {
      const source = graph.nodes.find(({ id }) => id === previous);
      if (!isAgent(node) || !source || !isAgent(source) || source.id === node.id || reused.has(previous)
        || !incoming.some((line) => line.source === previous && line.condition?.type !== "fail")) {
        throw new Error("复用会话必须指定直接通过的上游角色，且一个角色只能将会话交给一个后继。");
      }
      reused.add(previous);
    }
    if (node.kind === "start" && incoming.length) throw new Error("启动节点不能有前置节点。");
    if (node.kind === "end" && outgoing.length) throw new Error("结束节点不能有后续节点。");
    if (!reached.has(node.id) && node.kind !== "task") throw new Error(`节点 ${node.data.label} 无法从启动节点到达。`);
    if (!outgoing.length && !["end", "task"].includes(node.kind)) throw new Error(`节点 ${node.data.label} 需要后继节点。`);
    if (node.kind === "join" && (incoming.length < 2 || incoming.some((line) => line.condition?.type === "fail"))) {
      throw new Error("汇合节点需要至少两条普通或通过的入边。");
    }
    const recipient = node.data.decisionRecipient;
    if (recipient && (node.kind !== "join" || (recipient !== "owner" && (!incoming.some(({ source }) => source === recipient)
      || !graph.nodes.some((source) => source.id === recipient && isAgent(source)))))) {
      throw new Error("汇合决策的接收者必须是流程发起会话或直接上游角色。");
    }
    const feedback = feedbackFor(graph, node.id);
    if (feedback) {
      const members = new Set(feedback.ids);
      const feedbackEdges = flowOnly(graph).filter((edge) => edge.source === node.id && !forward.includes(edge));
      if (feedbackEdges.length !== 1 || !isAgent(feedback.root) || !feedback.root.data.retryLimit || !isAgent(node)
        || forward.some((edge) => members.has(edge.source) && edge.source !== node.id && !members.has(edge.target))
        || graph.nodes.some((value) => members.has(value.id) && !isAgent(value))) {
        throw new Error("复审回流需要一个有重试预算的目标角色，且回流区间只能包含角色并从审查节点出线。");
      }
    }
  }
}

export function takesEdge(edge: GraphLine, source: RunNode): boolean {
  return source.status === "passed" && edge.condition?.type !== "fail"
    || source.status === "failed" && edge.condition?.type === "fail";
}

export function nodePrompt(graph: Graph, node: GraphNode, states: Map<string, RunNode>, context: string): string {
  const inputs = graph.lines.flatMap((line) => {
    if (line.target !== node.id) return [];
    const source = states.get(line.source);
    if (!source || (line.sourceHandle === "flow-out" && !takesEdge(line, source))) return [];
    const sourceNode = graph.nodes.find((candidate) => candidate.id === line.source);
    const content = source.output ?? (sourceNode?.kind === "task" || sourceNode?.kind === "step" ? sourceNode.data.content : undefined);
    return content ? [{ label: sourceNode?.data.label ?? source.id, summary: content.slice(0, 1500), evidence: source.evidence }] : [];
  });
  return [
    node.data.content || node.data.systemPrompt || node.data.label,
    node.data.prompt?.trim(),
    context,
    inputs.length ? `Upstream summaries and evidence:\n${JSON.stringify(inputs).slice(0, 6000)}` : "",
    'Return a JSON object with verdict ("pass" or "fail"), summary, and evidence (workspace-relative file paths).',
  ].filter(Boolean).join("\n\n");
}
