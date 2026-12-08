import { useAgent, useAgents, usePaseo, useWorkspace, type AgentRef, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useState } from "react";
import { View } from "react-native";
import type { Graph, RunNode, WorkspaceState } from "../shared/contracts.ts";
import { GraphCanvas, type CardDetail } from "./canvas.tsx";
import type { Point } from "./drag.ts";
import { Action, Label, Row, statusText } from "./ui.tsx";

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
  stamp: string;
};

function brief(text: string | undefined, length: number) {
  return (text ?? "").replace(/\s+/g, " ").trim().slice(0, length);
}

function ObserveAgent({ agent, report }: { agent: AgentRef; report: (id: string, activity: Activity) => void }) {
  const paseo = usePaseo();
  const snapshot = useAgent(agent, ({ title, status, attentionReason, provider, workspaceId, backgroundWork, lastActivityAt }) => ({
    title, status, attentionReason, provider, workspaceId, stamp: String(lastActivityAt ?? ""), backgroundCount: backgroundWork.count,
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
      status, stateLabel, ...last, stamp: snapshot.stamp, backgroundCount: snapshot.backgroundCount,
      current: snapshot.status === "running" ? last.current : "",
    });
  }, [agent.id, last, report, snapshot, workspace]);
  return null;
}

type BoardFilter = "pending" | "recent" | "all";
type Target = { agentId?: string; runId?: string; batchId?: string; nodeId?: string };
type BoardCard = Target & { key: string; title: string; status: RunNode["status"]; badge: string; stamp: string; parent?: string;
  summary?: string; eyebrow?: string };
type Group = { head: BoardCard; children: BoardCard[]; waiting: boolean; dependencies?: Graph["lines"] };
const live = new Set(["running", "paused", "review", "canceling"]);

export function ActivityBoard({ theme, hostId, workspaceId, navigation, data, filter, onFilter, read, mark, collapsed, toggle, offsets, move, onOpen, onDraft }: {
  theme: Theme; hostId: string; workspaceId: string; navigation?: PluginWorkspacePanelProps["navigation"]; data?: WorkspaceState;
  filter: BoardFilter; onFilter(filter: BoardFilter): void; read: Record<string, string>; mark(key: string, stamp: string): void;
  collapsed: string[]; toggle(id: string): void;
  offsets: Record<string, Point>; move(id: string, offset: Point): void;
  onOpen(target: Target): void; onDraft(agentId: string): void;
}) {
  const agents = useAgents({ hosts: [hostId], where: ({ background }) => !background, groupBy: ({ parentAgentId }) => parentAgentId ?? "",
    orderBy: ["lastActivityAt", "desc"] });
  const local = useAgents({ hosts: [hostId], where: ({ workspaceId: owner, background }) =>
    owner === workspaceId && !background, orderBy: ["lastActivityAt", "desc"],
    groupBy: ({ ref, title, lastActivityAt }) => ({ key: `${ref.id}:${String(lastActivityAt ?? "")}`, title: title ?? "会话" }) });
  const working = new Set(useAgents({ hosts: [hostId], where: ({ status, attentionReason, backgroundWork }) =>
    status === "running" || status === "initializing" || attentionReason === "permission" || backgroundWork.count > 0 }).map(({ id }) => id));
  const [updates, setUpdates] = useState<Record<string, Activity>>({});
  const [panelWidth, setPanelWidth] = useState(0);
  const report = useCallback((id: string, activity: Activity) => setUpdates((old) => ({ ...old, [id]: activity })), []);
  const ancestry = new Map(agents.map(({ key, items }) => [key, items]));
  const refs = new Map(agents.flatMap(({ items }) => items.map((agent) => [agent.id, agent] as const)));
  const parentOf = new Map(agents.flatMap(({ key, items }) => key ? items.map(({ id }) => [id, key] as const) : []));
  const names = new Map(local.flatMap(({ key, title, items: [agent] }) => agent ? [[agent.id, { title, stamp: key.slice(agent.id.length + 1) }] as const] : []));
  const known = new Set([...(data?.runs ?? []).flatMap(({ parentId }) => parentId ? [parentId] : []), ...(data?.batches ?? []).map(({ recipient }) => recipient)]);
  const covered = new Set((data?.runs ?? []).flatMap(({ nodes }) => nodes.flatMap(({ attempts }) =>
    attempts.flatMap(({ agentId }) => agentId ? [agentId] : []))));
  const graph: Graph = { id: "workflow-board", name: "看板", mode: "mode1", nodes: [], lines: [] };
  const owners = new Set<string>();
  const cards = new Map<string, CardDetail>();
  const targets = new Map<string, Target>();

  function fromAgent(id: string, qualifier: string): BoardCard {
    const item = updates[id];
    const knownAgent = names.get(id);
    return { key: `agent:${id}`, agentId: id, title: item?.title || knownAgent?.title || data?.parents.find((p) => p.id === id)?.title || id,
      status: item?.status ?? (working.has(id) ? "running" : "pending"), badge: item?.stateLabel ?? (working.has(id) ? "运行中" : "会话"),
      stamp: item?.stamp ?? knownAgent?.stamp ?? "", summary: item?.current || item?.latest || item?.task, eyebrow: qualifier };
  }
  const groups: Group[] = (data?.runs ?? []).map((run) => {
    const status = ({ running: "running", paused: "approval", review: "review", canceling: "running", completed: "passed",
      failed: "failed", canceled: "canceled", historical: "passed" } as const)[run.status];
    const head: BoardCard = { key: `run:${run.id}`, runId: run.id, parent: run.parentId ? `agent:${run.parentId}` : undefined, title: run.template.graph.name,
      status, badge: statusText[run.status], stamp: run.updatedAt, eyebrow: "群流程",
      summary: `${run.nodes.filter(({ status }) => status === "passed").length}/${run.nodes.length} 节点通过` };
    const children: BoardCard[] = (run.template.graph.teams ?? []).map((team) => {
      const members = run.nodes.filter(({ id }) => run.template.graph.nodes.find((node) => node.id === id)?.data.teamId === team.id);
      const state = members.find(({ status }) => ["approval", "review", "failed", "running", "dispatching"].includes(status))?.status
        ?? (members.length && members.every(({ status }) => status === "passed") ? "passed" : "pending");
      return { key: `${head.key}:team:${team.id}`, parent: team.parentId ? `${head.key}:team:${team.parentId}` : undefined,
        runId: run.id, title: team.name, status: state, badge: statusText[state], stamp: run.updatedAt, eyebrow: "子团队",
        summary: `${members.length} 个直接节点` };
    });
    children.push(...run.nodes.filter((node) => !["start", "end"].includes(run.template.graph.nodes.find(({ id }) => id === node.id)?.kind ?? "")).map((node) => {
      const agentId = node.attempts.at(-1)?.agentId;
      const definition = run.template.graph.nodes.find(({ id }) => id === node.id);
      const team = run.template.graph.teams?.find(({ id }) => id === definition?.data.teamId)?.name;
      return { key: `${head.key}:${node.id}`, parent: definition?.data.teamId ? `${head.key}:team:${definition.data.teamId}` : undefined,
        runId: run.id, nodeId: node.id, agentId, title: definition?.data.label ?? node.id,
        status: node.status, badge: statusText[node.status], stamp: run.updatedAt, summary: node.issue ?? node.output, eyebrow: team ?? (agentId ? "子流程" : undefined) };
    }));
    const visibleNodes = new Set(children.flatMap(({ nodeId }) => nodeId ? [nodeId] : []));
    const dependencies = run.template.graph.lines.filter(({ source, target }) => visibleNodes.has(source) && visibleNodes.has(target))
      .map((line) => ({ ...line, id: `${head.key}:dependency:${line.id}`, source: `${head.key}:${line.source}`, target: `${head.key}:${line.target}` }));
    return { head, children, waiting: live.has(run.status), dependencies };
  });
  for (const batch of data?.batches ?? []) {
    const status = batch.status === "sent" ? "passed" : batch.status === "review" ? "review" : "running";
    const head: BoardCard = { key: `batch:${batch.batchId}`, batchId: batch.batchId, parent: `agent:${batch.recipient}`, title: batch.label,
      status, badge: statusText[status], stamp: batch.createdAt, eyebrow: "外部批次",
      summary: `${batch.members.filter(({ result }) => result).length}/${batch.members.length} 份回执` };
    groups.push({ head, children: [], waiting: status !== "passed" });
  }
  for (const id of names.keys()) {
    const parent = parentOf.get(id);
    if (parent && names.has(parent)) continue;
    if (covered.has(id) && !known.has(id) && !ancestry.get(id)?.length) continue;
    const head = fromAgent(id, parent ? "子代理" : "主会话");
    head.parent = parent ? `agent:${parent}` : undefined;
    const children: BoardCard[] = [];
    const queue = (ancestry.get(id) ?? []).map((agent) => ({ agent, parent: head.key }));
    const seen = new Set([id]);
    for (const { agent, parent } of queue) {
      if (seen.has(agent.id)) continue;
      seen.add(agent.id);
      const descendants = ancestry.get(agent.id) ?? [];
      if (covered.has(agent.id) && !known.has(agent.id) && !descendants.length) continue;
      children.push({ ...fromAgent(agent.id, "子代理"), parent });
      queue.push(...descendants.map((child) => ({ agent: child, parent: `agent:${agent.id}` })));
    }
    if (known.has(id) && !children.length && !working.has(id) && !updates[id]?.native.length) continue;
    for (const card of [head, ...children]) {
      if (!card.agentId) continue;
      for (const native of updates[card.agentId]?.native ?? []) children.push({ key: native.id, parent: card.key, agentId: card.agentId,
        title: native.title, stamp: card.stamp, status: native.status, badge: native.label, summary: native.result, eyebrow: "内置子代理" });
    }
    const waiting = [head, ...children].some(({ status, agentId }) => (agentId && working.has(agentId))
      || ["dispatching", "running", "approval", "review"].includes(status));
    groups.push({ head, children, waiting });
  }
  groups.sort((a, b) => b.head.stamp.localeCompare(a.head.stamp));
  const visible = filter === "recent" ? groups.slice(0, 10) : filter === "pending" ? groups.filter(({ waiting }) => waiting) : groups;
  const byId = new Map<string, BoardCard>();
  function retainParent(key: string) {
    if (byId.has(key)) return;
    const id = key.slice("agent:".length);
    const ancestor = parentOf.get(id);
    const card = fromAgent(id, "父代理");
    card.parent = ancestor ? `agent:${ancestor}` : undefined;
    byId.set(key, card);
    if (card.parent) retainParent(card.parent);
  }
  for (const { head, children } of visible) {
    if (head.parent) retainParent(head.parent);
    byId.set(head.key, head);
    for (const child of children) byId.set(child.key, { ...child, parent: child.parent ?? head.key });
  }
  const branches = new Map<string | undefined, BoardCard[]>();
  for (const card of byId.values()) {
    const siblings = branches.get(card.parent) ?? [];
    siblings.push(card);
    branches.set(card.parent, siblings);
  }
  const columns = Math.max(2, Math.min(5, Math.floor((panelWidth - 75) / 219) || 3));
  const positions = new Map<string, Point>();
  const folded = new Set(collapsed);
  let y = 0;
  function append(card: BoardCard, x: number, row: number) {
    positions.set(card.key, { x, y: row });
    const offset = offsets[card.key];
    if (card.agentId) owners.add(card.agentId);
    graph.nodes.push({ id: card.key, kind: "agent", data: { label: card.title }, position: { x: x + (offset?.x ?? 0), y: row + (offset?.y ?? 0) } });
    targets.set(card.key, card);
    const actions: NonNullable<CardDetail["actions"]> = [];
    if (card.agentId && navigation) actions.push({ title: "会话", press: () => navigation.openAgent({ agentId: card.agentId!, serverId: hostId }) });
    actions.push({ title: "打开流程", press: () => onOpen(card) });
    const unread = Boolean(card.stamp && read[card.key] !== card.stamp);
    if (unread) actions.push({ title: "标为已读", press: () => mark(card.key, card.stamp) });
    if (card.agentId && !card.runId && !card.batchId && !card.key.startsWith("provider:")) actions.push({ title: "草稿", press: () => onDraft(card.agentId!) });
    const children = branches.get(card.key)?.length ?? 0;
    const qualifier = children && card.key.startsWith("agent:") ? "父代理" : card.eyebrow;
    cards.set(card.key, { ...card, actions, eyebrow: [unread ? "未读" : "", qualifier].filter(Boolean).join(" · "),
      fold: children ? { count: children, collapsed: folded.has(card.key), toggle: () => toggle(card.key) } : undefined });
    if (card.parent) graph.lines.push({ id: `${card.key}:parent`, source: card.parent, target: card.key,
      sourceHandle: "group-out", targetHandle: "group-in" });
  }
  for (const head of branches.get(undefined) ?? []) {
    append(head, 0, y);
    y += 116;
    let level = [head];
    for (let depth = 1; level.length; depth++) {
      const next: BoardCard[] = [];
      let column = 0;
      for (const parent of level) {
        const siblings = folded.has(parent.key) ? [] : branches.get(parent.key) ?? [];
        if (column && columns - column < Math.min(columns, siblings.length)) {
          column = 0; y += 116;
        }
        for (const child of siblings) {
          append(child, Math.min(3, depth) * 18 + column * 219, y);
          next.push(child);
          if (++column === columns) { column = 0; y += 116; }
        }
      }
      if (column) y += 116;
      level = next;
    }
    y += 24;
  }
  graph.lines.push(...visible.flatMap(({ dependencies }) => dependencies?.filter(({ source, target }) => positions.has(source) && positions.has(target)) ?? []));
  const ownerKey = [...owners].sort().join(" ");
  useEffect(() => {
    const observed = new Set(ownerKey.split(" "));
    setUpdates((previous) => {
      const entries = Object.entries(previous).filter(([id]) => observed.has(id));
      return entries.length === Object.keys(previous).length ? previous : Object.fromEntries(entries);
    });
  }, [ownerKey]);
  return <View onLayout={({ nativeEvent }) => setPanelWidth(nativeEvent.layout.width)} style={{ flex: 1, minHeight: 0, gap: 10 }}>
    {[...owners].map((id) => refs.get(id)).filter((ref): ref is AgentRef => !!ref)
      .map((agent) => <ObserveAgent key={agent.key} agent={agent} report={report} />)}
    <Row>{([["pending", "未完成"], ["recent", "最近 10 个"], ["all", "全部"]] as const).map(([key, title]) =>
      <Action key={key} theme={theme} title={title} selected={filter === key} onPress={() => onFilter(key)} />)}</Row>
    {!visible.length ? <Label theme={theme} muted>此筛选下没有流程。</Label> :
      <GraphCanvas theme={theme} graph={graph} selected={null} select={(id) => { const target = targets.get(id); if (target) onOpen(target); }}
        move={(id, point) => {
          const base = positions.get(id);
          if (base) move(id, { x: point.x - base.x, y: point.y - base.y });
        }} cards={cards} fill />}
  </View>;
}
