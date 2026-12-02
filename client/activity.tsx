import { useAgent, useAgents, usePaseo, useWorkspace, type AgentRef, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import type { Graph, RunNode } from "../shared/contracts.ts";
import { GraphCanvas, type CardDetail } from "./canvas.tsx";
import { Action, Box, Label, Row } from "./ui.tsx";

type Theme = PluginWorkspacePanelProps["theme"];
type NativeWork = { id: string; title: string; status: RunNode["status"]; label: string; result: string };
type Activity = {
  title: string;
  provider: string;
  workspaceId: string;
  workspace: string;
  status: RunNode["status"];
  stateLabel: string;
  task: string;
  current: string;
  latest: string;
  backgroundCount: number;
  native: NativeWork[];
};

function brief(text: string | undefined, length: number) {
  return (text ?? "").replace(/\s+/g, " ").trim().slice(0, length);
}

function ObserveAgent({ agent, report }: { agent: AgentRef; report: (id: string, activity: Activity) => void }) {
  const paseo = usePaseo();
  const snapshot = useAgent(agent, ({ title, status, attentionReason, provider, workspaceId, backgroundWork }) => ({
    title, status, attentionReason, provider, workspaceId, backgroundCount: backgroundWork.count,
  }));
  const workspace = useWorkspace(snapshot?.workspaceId ?? "", ({ title, name }) => title || name);
  const [last, setLast] = useState<{ task: string; latest: string; current: string; native: NativeWork[] }>({
    task: "", latest: "", current: "", native: [],
  });

  useEffect(() => {
    let closed = false;
    let pending: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    let dirty = false;
    const timeline = paseo.agents.ref(agent).timeline;
    async function read() {
      dirty = false;
      reading = true;
      try {
        const { entries } = await timeline.refetch({ direction: "tail", limit: 14 });
        const items = entries.map(({ item }) => item).reverse();
        const task = items.find((item) => item.type === "user_message");
        const result = items.find((item) => item.type === "assistant_message");
        const tool = items.find((item) => item.type === "tool_call");
        if (!closed) setLast((previous) => {
          const native = new Map(previous.native.map((child) => [child.id, child]));
          for (const item of [...items].reverse()) {
            if (item.type !== "tool_call" || item.detail.type !== "sub_agent") continue;
            const id = `provider:${agent.id}:${item.detail.childSessionId ?? item.callId}`;
            const status = item.status === "completed" ? "passed" : item.status;
            native.set(id, { id, title: brief(item.detail.description, 120) || item.detail.subAgentType || item.name,
              status, label: status === "passed" ? "完成" : status === "failed" ? "失败" : status === "canceled" ? "已取消" : "运行中",
              result: brief(item.detail.log ?? item.detail.actions?.at(-1)?.summary, 500) });
          }
          return {
            task: task ? brief(task.text, 420) : previous.task,
            latest: result ? brief(result.text, 850) : previous.latest,
            current: tool?.status === "running" ? brief(tool.name, 120) : "",
            native: [...native.values()].slice(-20),
          };
        });
      } catch {
        // Agent status is available from the host snapshot even when the timeline is unavailable.
      } finally {
        reading = false;
        if (dirty) schedule();
      }
    }
    function schedule() {
      if (closed) return;
      dirty = true;
      if (pending || reading) return;
      pending = setTimeout(() => { pending = undefined; void read(); }, 400);
    }
    const unsubscribe = timeline.subscribe(schedule);
    void unsubscribe.ready.then(schedule, schedule);
    return () => { closed = true; unsubscribe(); clearTimeout(pending); };
  }, [agent, paseo]);

  useEffect(() => {
    if (!snapshot) return;
    const [status, stateLabel]: [RunNode["status"], string] = snapshot.attentionReason === "permission" ? ["approval", "等待权限"]
      : snapshot.status === "error" ? ["failed", "执行失败"]
        : snapshot.status === "initializing" ? ["dispatching", "启动中"]
          : snapshot.status === "running" ? ["running", "运行中"]
            : snapshot.backgroundCount ? ["running", "后台处理中"]
              : snapshot.status === "closed" ? ["canceled", "已关闭"]
                : snapshot.attentionReason === "finished" ? ["passed", "轮次完成"] : ["pending", "空闲"];
    report(agent.id, {
      title: snapshot.title || agent.id, provider: snapshot.provider, workspaceId: snapshot.workspaceId, workspace: workspace || snapshot.workspaceId,
      status, stateLabel, ...last, backgroundCount: snapshot.backgroundCount,
      current: snapshot.status === "running" ? last.current : "",
    });
  }, [agent.id, last, report, snapshot, workspace]);
  return null;
}

export function ActivityBoard({ theme, hostId, workspaceId, preferredAgent, navigation, onRoot, renderFlows }: {
  theme: Theme; hostId: string; workspaceId: string; preferredAgent?: string;
  navigation?: PluginWorkspacePanelProps["navigation"]; onRoot: (id: string) => void;
  renderFlows: (agentId: string, workspaceId: string) => ReactNode;
}) {
  const roots = useAgents({ hosts: [hostId], where: (agent) =>
    agent.workspaceId === workspaceId && !agent.background && !agent.parentAgentId, orderBy: ["lastActivityAt", "desc"] });
  const families = useAgents({ hosts: [hostId],
    groupBy: (agent) => agent.parentAgentId ?? "root", orderBy: ["createdAt", "asc"] });
  const preferred = useAgent(preferredAgent ?? "", (agent) => agent.ref);
  const preferredRoot = useMemo(() => {
    if (!preferred) return undefined;
    const parents = new Map(families.filter((family) => family.key !== "root")
      .flatMap((family) => family.items.map(({ id }) => [id, family.key] as const)));
    const seen = new Set<string>();
    let id = preferred.id;
    while (parents.has(id) && !seen.has(id)) { seen.add(id); id = parents.get(id)!; }
    return families.find((family) => family.key === "root")?.items.find((item) => item.id === id) ?? preferred;
  }, [families, preferred]);
  const [rootId, setRoot] = useState("");
  const [focus, setFocus] = useState("");
  const [showRoots, setShowRoots] = useState(false);
  const [updates, setUpdates] = useState<Record<string, Activity>>({});
  const root = roots.find(({ id }) => id === rootId) ?? preferredRoot ?? roots[0];
  const tree = useMemo(() => {
    const seen = new Set<string>();
    const graph: Graph = { id: "agent-activity", mode: "mode1", name: "会话活动", nodes: [], lines: [] };
    const agents: AgentRef[] = [];
    if (!root) return { agents, graph };
    const children = new Map(families.map((group) => [group.key, group.items]));
    const lanes = new Map<number, number>();
    const queue: { agent: AgentRef; level: number; parent?: string }[] = [{ agent: root, level: 0 }];
    for (const { agent, level, parent } of queue) {
      if (seen.has(agent.id)) continue;
      seen.add(agent.id);
      agents.push(agent);
      const row = lanes.get(level) ?? 0;
      lanes.set(level, row + 1);
      graph.nodes.push({ id: agent.id, kind: "agent", data: { label: agent.id }, position: { x: level * 260, y: row * 112 + 46 } });
      if (parent) graph.lines.push({ id: agent.id, source: parent, target: agent.id, sourceHandle: "flow-out", targetHandle: "flow-in" });
      for (const child of children.get(agent.id) ?? []) queue.push({ agent: child, level: level + 1, parent: agent.id });
    }
    return { agents, graph };
  }, [families, root]);
  const report = useCallback((id: string, activity: Activity) => {
    setUpdates((old) => ({ ...old, [id]: activity }));
  }, []);
  useEffect(() => {
    const visible = new Set(tree.agents.map(({ id }) => id));
    setUpdates((old) => {
      const entries = Object.entries(old);
      const retained = entries.filter(([id]) => visible.has(id));
      return retained.length === entries.length ? old : Object.fromEntries(retained);
    });
  }, [tree.agents]);
  const graph = { ...tree.graph, nodes: tree.graph.nodes.map((node) => ({
    ...node, data: { label: updates[node.id]?.title ?? (node.id === root?.id ? "主会话" : "子代理") },
  })), lines: [...tree.graph.lines] };
  const cards = new Map<string, CardDetail>();
  const nativeDetails = new Map<string, { agentId: string; work: NativeWork }>();
  const columnCounts = new Map<number, number>();
  for (const node of graph.nodes) {
    const column = node.position?.x ?? 0;
    columnCounts.set(column, (columnCounts.get(column) ?? 0) + 1);
  }
  for (const agent of tree.agents) {
    const activity = updates[agent.id];
    if (!activity) continue;
    cards.set(agent.id, { badge: activity.stateLabel, status: activity.status,
      summary: activity.current || activity.latest || activity.task,
      eyebrow: agent.id === root?.id ? "主会话" : activity.workspaceId !== workspaceId ? activity.workspace : "子代理" });
    const column = (tree.graph.nodes.find(({ id }) => id === agent.id)?.position?.x ?? 0) + 260;
    for (const work of activity.native) {
      const row = columnCounts.get(column) ?? 0;
      columnCounts.set(column, row + 1);
      graph.nodes.push({ id: work.id, kind: "agent", data: { label: work.title }, position: { x: column, y: row * 112 + 46 } });
      graph.lines.push({ id: work.id, source: agent.id, target: work.id, sourceHandle: "flow-out", targetHandle: "flow-in" });
      nativeDetails.set(work.id, { agentId: agent.id, work });
      cards.set(work.id, { badge: work.label, status: work.status, eyebrow: "内置子代理", summary: work.result });
    }
  }
  const preferredFocus = focus || preferredAgent;
  const selected = graph.nodes.some(({ id }) => id === preferredFocus) ? preferredFocus : root?.id;
  const detail = selected ? updates[selected] : undefined;
  const nativeDetail = selected ? nativeDetails.get(selected) : undefined;
  useEffect(() => {
    if (!root) return;
    if (!rootId && !preferredRoot) setRoot(root.id);
    onRoot(root.id);
  }, [onRoot, preferredRoot, root, rootId]);

  return <View style={{ gap: 12 }}>
    {tree.agents.map((agent) => <ObserveAgent key={agent.key} agent={agent} report={report} />)}
    {root && roots.length > 1 && <Row>
      <Action theme={theme} title={showRoots ? "收起会话" : "切换主会话"} onPress={() => setShowRoots(!showRoots)} />
      {showRoots && roots.map((agent) => <AgentChoice key={agent.key} agent={agent} theme={theme}
        selected={agent.id === root.id} onChoose={() => { setRoot(agent.id); setFocus(""); setShowRoots(false); }} />)}
    </Row>}
    {!root ? <Label theme={theme} muted>在当前工作区打开一个会话，画板会显示它的活动。</Label> :
      <GraphCanvas theme={theme} graph={graph} selected={selected ?? null} select={setFocus} cards={cards} />}
    {selected && detail && renderFlows(selected, detail.workspaceId)}
    {nativeDetail && <Box theme={theme}>
      <Row>
        <Label theme={theme} strong>{nativeDetail.work.title}</Label>
        <Label theme={theme} muted>{nativeDetail.work.label}</Label>
        {navigation && <Action theme={theme} title="打开所属会话"
          onPress={() => navigation.openAgent({ agentId: nativeDetail.agentId, serverId: hostId })} />}
      </Row>
      {nativeDetail.work.result && <Text selectable style={{ color: theme.colors.foreground }}>{nativeDetail.work.result}</Text>}
    </Box>}
    {selected && detail && <Box theme={theme}>
      <Row>
        <Label theme={theme} strong>{detail.title}</Label>
        <Label theme={theme} muted>{detail.stateLabel} · {detail.provider}</Label>
        {detail.workspaceId !== workspaceId && <Label theme={theme} muted>{detail.workspace}</Label>}
        {navigation && <Action theme={theme} title="打开原生会话" onPress={() => navigation.openAgent({ agentId: selected, serverId: hostId })} />}
      </Row>
      {detail.task && <Text selectable style={{ color: theme.colors.foregroundMuted }}>{detail.task}</Text>}
      {detail.current && <Label theme={theme}>正在调用 {detail.current}</Label>}
      {detail.backgroundCount > 0 && <Label theme={theme} muted>后台工作 {detail.backgroundCount} 项</Label>}
      {detail.latest && <Text selectable style={{ color: theme.colors.foreground }}>{detail.latest}</Text>}
    </Box>}
  </View>;
}

function AgentChoice({ agent, theme, onChoose, selected }: { agent: AgentRef; theme: Theme; onChoose: () => void; selected: boolean }) {
  const title = useAgent(agent, (snapshot) => snapshot.title);
  return <Action theme={theme} title={title || agent.id} selected={selected} onPress={onChoose} />;
}
