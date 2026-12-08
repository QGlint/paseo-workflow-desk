import { useAgent, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import type { Graph } from "../shared/contracts.ts";
import { Action, Label, Row } from "./ui.tsx";

type Surface = Pick<PluginWorkspacePanelProps, "theme" | "navigation">;

export function ParentAgentLink({ theme, navigation, parentId, serverId }: Surface & { parentId: string; serverId?: string }) {
  const title = useAgent(parentId, (agent) => agent.title);
  return <Row>
    <Label theme={theme} muted>父代理</Label>
    {navigation ? <Action theme={theme} title={title || parentId} onPress={() => navigation.openAgent({ agentId: parentId, serverId })} />
      : <Label theme={theme}>{title || parentId}</Label>}
  </Row>;
}

export function withDispatchParent(graph: Graph, label: string, targets: string[]) {
  let id = "dispatch-parent";
  const occupied = new Set(graph.nodes.map((node) => node.id));
  while (occupied.has(id)) id += "-parent";
  const positioned = graph.nodes.map((node, index) => ({ ...node,
    position: node.position ?? { x: (index % 4) * 200, y: Math.floor(index / 4) * 112 } }));
  const anchors = positioned.filter((node) => targets.includes(node.id));
  const x = Math.min(0, ...positioned.map(({ position }) => position.x)) - 218;
  const y = anchors[0]?.position.y ?? 0;
  return { id, graph: { ...graph,
    nodes: [{ id, kind: "parent", data: { label }, position: { x, y } }, ...positioned],
    lines: [...graph.lines, ...anchors.map(({ id: target }, index) => ({ id: `${id}:${index}`, source: id, target,
      sourceHandle: "group-out", targetHandle: "group-in" }))],
  } };
}
