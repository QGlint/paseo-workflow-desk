import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { normalizeLegacyNodes } from "../shared/legacy-nodes.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { PanResponder, Platform, Pressable, ScrollView, Text, View } from "react-native";
import { graphSchema, rolesList, roleSave, type Graph, type GraphLine, type GraphNode, type RunNode, type Role } from "../shared/contracts.ts";
import { Action, Box, errorText, Field, Label, newId, Row, statusText } from "./ui.tsx";
import { useWebDrag, type Point } from "./drag.ts";

const CARD_WIDTH = 164;
const CARD_HEIGHT = 84;
const PADDING = 24;
const kinds: Record<string, string> = { start: "启动", end: "结束", step: "阶段", agent: "角色", parent: "父角色", task: "上下文", command: "命令", external: "外部作业", join: "汇合门禁", approval: "人工审批", pause: "人工审批", proxy: "角色别名" };
type CanvasWheel = { deltaY: number; ctrlKey: boolean; metaKey: boolean; preventDefault(): void };
type WheelTarget = {
  addEventListener(name: "wheel", listener: (event: CanvasWheel) => void, options: { passive: boolean }): void;
  removeEventListener(name: "wheel", listener: (event: CanvasWheel) => void): void;
};
type Routing = "always" | "pass" | "fail" | "context";
const edgeLabels: Record<Routing, string> = { always: "流程", pass: "通过", fail: "失败", context: "上下文" };

function nodePosition(node: GraphNode, index: number): Point {
  return node.position ?? { x: (index % 4) * 200, y: Math.floor(index / 4) * 112 };
}

function makeNode(kind: string, position: Point): GraphNode {
  return { id: newId(), kind, position, data: { label: kinds[kind] ?? kind, ...(kind === "agent" ? { content: "" } : {}) } };
}

export function initialGraph(): Graph {
  const start = makeNode("start", { x: 0, y: 0 });
  const end = makeNode("end", { x: 430, y: 0 });
  return { id: newId(), name: "新工作流", mode: "mode1", nodes: [start, end], lines: [] };
}

function makeLine(source: string, target: string, route: Routing): GraphLine {
  const channel = route === "context" ? "ctx" : "flow";
  return {
    id: newId(), source, target, sourceHandle: `${channel}-out`, targetHandle: `${channel}-in`,
    ...(route === "pass" || route === "fail" ? { condition: { type: route } } : {}),
  };
}

export function starterGraph(): Graph {
  const start = makeNode("start", { x: 0, y: 0 });
  const inspect = makeNode("agent", { x: 184, y: 0 });
  inspect.data = {
    label: "检查工作区",
    content: "Inspect the workspace without modifying files. If there is a README, read its introduction and cite its workspace-relative path as evidence. Otherwise, describe the visible project files and leave evidence empty. Report a one-sentence verified result.",
  };
  const approval = makeNode("approval", { x: 368, y: 0 });
  const end = makeNode("end", { x: 368, y: 112 });
  return {
    id: newId(), name: "示例 · 工作区检查", mode: "mode1", nodes: [start, inspect, approval, end],
    lines: [
      makeLine(start.id, inspect.id, "always"),
      makeLine(inspect.id, approval.id, "pass"),
      makeLine(approval.id, end.id, "pass"),
    ],
  };
}

export function parseGraph(input: string): Graph {
  const value = JSON.parse(input);
  const record = value?.graph ?? value?.template?.graph ?? value?.template ?? value;
  return graphSchema.parse({
    ...record,
    nodes: normalizeLegacyNodes(record?.nodes).map((node: GraphNode) => ({ ...node, data: {
      ...node.data, provider: node.data?.provider || undefined, model: node.data?.model || undefined,
    } })),
    id: record?.id || newId(),
    lines: Array.isArray(record?.lines) ? record.lines.map((edge: GraphLine) => ({
      ...edge, id: edge.id || newId(), condition: edge.condition || undefined,
    })) : record?.lines,
  });
}

export type CardDetail = { badge?: string; status?: RunNode["status"]; eyebrow?: string; summary?: string;
  fold?: { count: number; collapsed: boolean; toggle(): void };
  actions?: { title: string; press(): void }[] };
function NodeCard({ theme, node, point, zoom, width, selected, status, card, onSelect, onMove, selectOnMove }: {
  theme: PluginSurfaceProps["theme"]; node: GraphNode; point: Point; zoom: number; selected: boolean;
  width: number; status?: RunNode["status"]; card?: CardDetail; onSelect(): void; onMove?: (point: Point) => void; selectOnMove: boolean;
}) {
  const [delta, setDelta] = useState({ x: 0, y: 0 });
  const element = useRef<View>(null);
  const callbacks = useRef({ onSelect, onMove, point, zoom, selectOnMove });
  callbacks.current = { onSelect, onMove, point, zoom, selectOnMove };
  function beginDrag() { if (callbacks.current.selectOnMove) callbacks.current.onSelect(); }
  function finishDrag(distance: Point | null) {
    const { point, zoom, onMove } = callbacks.current;
    if (distance) onMove?.({ x: Math.round(point.x + distance.x / zoom), y: Math.round(point.y + distance.y / zoom) });
    setDelta({ x: 0, y: 0 });
  }
  useWebDrag(element, onMove ? { blocked: '[data-testid="workflow-card-action"]', start: beginDrag, move: setDelta, end: finishDrag } : undefined);
  const pan = useMemo(() => PanResponder.create({
    onMoveShouldSetPanResponder: (_, gesture) => Boolean(callbacks.current.onMove)
      && Math.abs(gesture.dx) + Math.abs(gesture.dy) > 5,
    onPanResponderGrant: beginDrag,
    onPanResponderMove: (_, gesture) => setDelta({ x: gesture.dx, y: gesture.dy }),
    onPanResponderRelease: (_, gesture) => finishDrag({ x: gesture.dx, y: gesture.dy }),
    onPanResponderTerminate: () => setDelta({ x: 0, y: 0 }),
  }), []);
  const state = card?.status ?? status;
  const badge = card?.badge ?? (state ? statusText[state] : undefined);
  const statusColor = state === "passed" ? theme.colors.statusSuccess : state === "failed" ? theme.colors.statusDanger
    : state === "approval" || state === "review" ? theme.colors.statusWarning
      : state === "running" || state === "dispatching" ? theme.colors.accent : theme.colors.foregroundMuted;
  return (
    <View
      ref={element} testID="workflow-graph-card"
      {...(Platform.OS === "web" ? {} : pan.panHandlers)}
      style={{
        position: "absolute", left: point.x * zoom + delta.x, top: point.y * zoom + delta.y,
        width: width * zoom, height: CARD_HEIGHT * zoom, borderRadius: 7,
        borderWidth: selected ? 2 : 1, borderColor: selected ? theme.colors.accent : theme.colors.border,
        borderLeftWidth: card?.actions?.length ? 3 : undefined, borderLeftColor: card?.actions?.length ? statusColor : undefined,
        backgroundColor: theme.colors.surface1, zIndex: selected ? 2 : 1,
      }}
    >
      <Pressable accessibilityRole="button" accessibilityLabel={badge ? `${node.data.label} · ${badge}` : node.data.label}
        accessibilityState={{ selected }} onPress={onSelect}
        style={{ flex: 1, paddingHorizontal: 9 * zoom, paddingVertical: 7 * zoom, justifyContent: "center", gap: 4 * zoom, overflow: "hidden" }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 * zoom, paddingRight: card?.fold ? 31 * zoom : 0 }}>
          {badge && <View style={{ width: 5 * zoom, height: 5 * zoom, borderRadius: 4, backgroundColor: statusColor }} />}
          <Text numberOfLines={1} style={{ color: badge ? statusColor : theme.colors.foregroundMuted, fontSize: 11 * zoom, fontWeight: "600", flexShrink: 0 }}>
            {badge ?? (kinds[node.kind] ?? node.kind)}
          </Text>
          {card?.eyebrow && <Text numberOfLines={1} style={{ flex: 1, textAlign: "right", color: theme.colors.foregroundMuted, fontSize: 10 * zoom }}>{card.eyebrow}</Text>}
        </View>
        <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 13 * zoom, fontWeight: "700" }}>{node.data.label}</Text>
        {card?.summary && <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 11 * zoom }}>{card.summary}</Text>}
      </Pressable>
      {!!card?.actions?.length && <View style={{ flexDirection: "row", paddingHorizontal: 7 * zoom, paddingBottom: 5 * zoom, gap: 6 * zoom }}>
        {card.actions.map(({ title, press }) => <Pressable key={title} testID="workflow-card-action" accessibilityRole="button" accessibilityLabel={`${node.data.label} · ${title}`} onPress={press}>
          <Text style={{ color: theme.colors.accent, fontSize: 10 * zoom, fontWeight: "600" }}>{title}</Text>
        </Pressable>)}
      </View>}
      {card?.fold && <Pressable testID="workflow-card-action" accessibilityRole="button" accessibilityState={{ expanded: !card.fold.collapsed }}
        accessibilityLabel={`${node.data.label} · ${card.fold.collapsed ? "展开" : "折叠"}子流程`} onPress={card.fold.toggle}
        style={{ position: "absolute", top: 3 * zoom, right: 3 * zoom, padding: 4 * zoom, borderRadius: 4, backgroundColor: theme.colors.surface2 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 10 * zoom }}>{card.fold.collapsed ? "▸" : "▾"} {card.fold.count}</Text>
      </Pressable>}
    </View>
  );
}

export function GraphCanvas({ theme, graph, selected, select, move, states, cards, fill }: {
  theme: PluginSurfaceProps["theme"]; graph: Graph; selected: string | null; select(id: string): void;
  move?: (id: string, point: Point) => void; states?: Map<string, RunNode["status"]>; cards?: Map<string, CardDetail>; fill?: boolean;
}) {
  const [manualZoom, setManualZoom] = useState<number | null>(null);
  const [viewportWidth, setViewportWidth] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const viewport = useRef<View>(null);
  const panArea = useRef<View>(null);
  const horizontal = useRef<ScrollView>(null);
  const vertical = useRef<ScrollView>(null);
  const scrollOrigin = useRef<Point>({ x: 0, y: 0 });
  const scrollNode = (view: ScrollView | null) => view?.getScrollableNode() as unknown as HTMLElement | undefined;
  useWebDrag(panArea, {
    blocked: '[data-testid="workflow-graph-card"], [role="button"]',
    start: () => { scrollOrigin.current = { x: scrollNode(horizontal.current)?.scrollLeft ?? 0, y: scrollNode(vertical.current)?.scrollTop ?? 0 }; },
    move: ({ x, y }) => {
      const across = scrollNode(horizontal.current), down = scrollNode(vertical.current);
      if (across) across.scrollLeft = scrollOrigin.current.x - x;
      if (down) down.scrollTop = scrollOrigin.current.y - y;
    },
  });
  const cardWidth = fill ? 190 : CARD_WIDTH;
  const positions = graph.nodes.map(nodePosition);
  const origin = {
    x: Math.min(...positions.map((point) => point.x), ...(move || !positions.length ? [0] : [])) - PADDING,
    y: Math.min(...positions.map((point) => point.y), ...(move || !positions.length ? [0] : [])) - PADDING,
  };
  const plotted = new Map(graph.nodes.map((node, index) => [node.id, {
    x: positions[index].x - origin.x, y: positions[index].y - origin.y,
  }]));
  const width = Math.max(move && !fill ? 580 : 260, ...positions.map((point) => point.x - origin.x + cardWidth + PADDING));
  const height = Math.max(245, ...positions.map((point) => point.y - origin.y + CARD_HEIGHT + PADDING));
  const fit = (!move || fill) && viewportWidth ? Math.max(.62, Math.min(1, (viewportWidth - 3) / width)) : 1;
  const zoom = manualZoom ?? fit;
  useEffect(() => {
    if (Platform.OS !== "web" || !viewport.current) return;
    const element = viewport.current as unknown as WheelTarget;
    if (typeof element.addEventListener !== "function") return;
    function wheel(event: CanvasWheel) {
      if (!event.deltaY || (!fill && !event.ctrlKey && !event.metaKey)) return;
      event.preventDefault();
      setManualZoom((current) => Math.max(.4, Math.min(2, (current ?? fit) * (event.deltaY > 0 ? .92 : 1.087))));
    }
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [fill, fit]);
  return (
    <View ref={viewport} style={{ gap: 8, flex: fill ? 1 : undefined, minHeight: 0 }} onLayout={({ nativeEvent }) => {
      setViewportWidth(nativeEvent.layout.width); setViewportHeight(nativeEvent.layout.height);
    }}>
      {!fill && <Row>
        <Action theme={theme} title="缩小" onPress={() => setManualZoom(Math.max(.55, zoom - .15))} />
        <Label theme={theme} muted>{Math.round(zoom * 100)}%</Label>
        <Action theme={theme} title="放大" onPress={() => setManualZoom(Math.min(1.6, zoom + .15))} />
      </Row>}
      <View ref={panArea} testID="workflow-canvas" style={{ flex: fill ? 1 : undefined, minHeight: 0 }}>
      <ScrollView ref={horizontal} horizontal nestedScrollEnabled style={{ flex: fill ? 1 : undefined, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, backgroundColor: theme.colors.surface0 }}>
        <ScrollView ref={vertical} nestedScrollEnabled style={{ height: fill ? Math.max(1, viewportHeight - 2) : Math.min(440, Math.max(250, height * zoom)), width: Math.max(viewportWidth - 2, width * zoom) }}>
          <View style={{ width: width * zoom, height: height * zoom }}>
            {graph.lines.map((edge) => {
              const from = plotted.get(edge.source), to = plotted.get(edge.target);
              if (!from || !to) return null;
              const vertical = Math.abs(to.y - from.y) > Math.abs(to.x - from.x);
              const forward = vertical ? to.y >= from.y : to.x >= from.x;
              const x = (from.x + (vertical ? cardWidth / 2 : forward ? cardWidth : 0)) * zoom;
              const y = (from.y + (vertical ? forward ? CARD_HEIGHT : 0 : CARD_HEIGHT / 2)) * zoom;
              const targetX = (to.x + (vertical ? cardWidth / 2 : forward ? 0 : cardWidth)) * zoom;
              const targetY = (to.y + (vertical ? forward ? 0 : CARD_HEIGHT : CARD_HEIGHT / 2)) * zoom;
              const dx = targetX - x;
              const dy = targetY - y;
              const length = Math.hypot(dx, dy);
              const angle = Math.atan2(dy, dx);
              const grouping = edge.sourceHandle === "group-out";
              if (fill && grouping && to.y >= from.y + CARD_HEIGHT + 12) {
                const left = (from.x + cardWidth / 2) * zoom, right = (to.x + cardWidth / 2) * zoom;
                const top = (from.y + CARD_HEIGHT) * zoom, bottom = to.y * zoom;
                const rail = bottom - 12 * zoom;
                return <View pointerEvents="none" key={edge.id} style={{ position: "absolute", left: 0, top: 0 }}>
                  <View style={{ position: "absolute", left, top, width: 1, height: rail - top, backgroundColor: theme.colors.foregroundMuted, opacity: .48 }} />
                  <View style={{ position: "absolute", left: Math.min(left, right), top: rail, width: Math.abs(left - right), height: 1, backgroundColor: theme.colors.foregroundMuted, opacity: .48 }} />
                  <View style={{ position: "absolute", left: right, top: rail, width: 1, height: bottom - rail, backgroundColor: theme.colors.foregroundMuted, opacity: .48 }} />
                </View>;
              }
              const color = grouping ? theme.colors.border : edge.condition?.type === "fail" ? theme.colors.statusDanger :
                edge.condition?.type === "pass" ? theme.colors.statusSuccess : theme.colors.foregroundMuted;
              return <View pointerEvents="none" key={edge.id} style={{
                position: "absolute", left: x + (dx - length) / 2, top: y + dy / 2,
                width: length, height: grouping ? 1 : 2, backgroundColor: color, transform: [{ rotate: `${angle}rad` }],
              }}>{!grouping && <View style={{ position: "absolute", right: 0, top: -3, width: 7, height: 7,
                borderTopWidth: 2, borderRightWidth: 2, borderColor: color, transform: [{ rotate: "45deg" }] }} />}</View>;
            })}
            {graph.nodes.map((node) => {
              const stateId = node.kind === "proxy" ? node.proxySourceId ?? node.id : node.id;
              return <NodeCard key={node.id} theme={theme} node={node} point={plotted.get(node.id)!}
                zoom={zoom} width={cardWidth} selected={stateId === selected} status={states?.get(stateId)} card={cards?.get(stateId)} selectOnMove={!fill}
                onSelect={() => select(move ? node.id : stateId)}
                onMove={move ? (point) => move(node.id, { x: point.x + origin.x, y: point.y + origin.y }) : undefined} />;
            })}
          </View>
        </ScrollView>
      </ScrollView>
      </View>
    </View>
  );
}

function RoleEditor({ theme, workspaceId, node, apply }: { theme: PluginSurfaceProps["theme"]; workspaceId: string;
  node: GraphNode; apply(data: GraphNode["data"]): void }) {
  const list = useRpc(rolesList);
  const save = useRpc(roleSave);
  const [roles, setRoles] = useState<Role[]>([]);
  const [name, setName] = useState(node.data.label);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let current = true;
    void list({ workspaceId }).then((value) => { if (current) setRoles(value); },
      (error) => { if (current) setProblem(errorText(error)); });
    return () => { current = false; };
  }, [workspaceId, list]);
  const selected = roles.find(({ id }) => id === node.data.role?.id);
  async function persist(revise: boolean) {
    setBusy(true); setProblem("");
    try {
      const [provider, embedded] = node.data.provider?.split(/\/(.*)/s) ?? [];
      const model = node.data.model ?? embedded;
      const base = revise && selected ? selected : undefined;
      const stored = await save({ workspaceId, roleId: base?.id, revision: base?.revision,
        role: { name: name.trim(), instructions: node.data.systemPrompt ?? base?.instructions ?? "",
          model: provider && model ? { provider, model, thinking: node.data.thinkingOptionId } : base?.model } });
      setRoles((records) => [...records.filter(({ id }) => id !== stored.id), stored]);
      apply({ ...node.data, systemPrompt: undefined, role: { id: stored.id, revision: stored.revision } });
    } catch (error) { setProblem(errorText(error)); } finally { setBusy(false); }
  }
  return <Box theme={theme}>
    {node.data.role && <Label theme={theme} muted>{`已引用 ${selected?.name ?? "角色"} · v${node.data.role.revision}`}</Label>}
    <Row>{roles.map((role) => <Action key={role.id} theme={theme} title={`${role.name} · v${role.revision}`}
      selected={node.data.role?.id === role.id && node.data.role.revision === role.revision}
      onPress={() => apply({ ...node.data, role: { id: role.id, revision: role.revision } })} />)}</Row>
    <Field theme={theme} label="角色库名称" value={name} onChangeText={setName} />
    <Row>
      <Action theme={theme} title="保存为可复用角色" disabled={busy || !name.trim()} onPress={() => void persist(false)} />
      {selected && node.data.role?.revision === selected.revision && <Action theme={theme} title="保存新角色版本"
        disabled={busy || !name.trim()} onPress={() => void persist(true)} />}
      {node.data.role && <Action theme={theme} title="取消角色引用" onPress={() => apply({ ...node.data, role: undefined })} />}
    </Row>
    {problem && <Label theme={theme}>{problem}</Label>}
  </Box>;
}

export function CanvasEditor({ theme, graph, change, workspaceId }: { theme: PluginSurfaceProps["theme"]; graph: Graph;
  change(graph: Graph): void; workspaceId: string }) {
  const [selected, select] = useState<string | null>(null);
  const [source, setSource] = useState<string | null>(null);
  const [route, setRoute] = useState<Routing>("always");
  const [importText, setImportText] = useState("");
  const [showImport, setShowImport] = useState(false);
  const [error, setError] = useState("");
  const [showExport, setShowExport] = useState(false);
  const node = graph.nodes.find((candidate) => candidate.id === selected);

  function update(nodeId: string, apply: (value: GraphNode) => GraphNode) {
    change({ ...graph, nodes: graph.nodes.map((value) => value.id === nodeId ? apply(value) : value) });
  }

  function pick(id: string) {
    if (source && source !== id) {
      const line = makeLine(source, id, route);
      if (graph.lines.some((edge) => edge.source === source && edge.target === id && edge.sourceHandle === line.sourceHandle && edge.condition?.type === line.condition?.type)) {
        setError("这两个节点已经有同类连线。");
      } else {
        change({ ...graph, lines: [...graph.lines, line] });
        setError("");
      }
      setSource(null);
    }
    select(id);
  }

  function add(kind: string) {
    const index = graph.nodes.length;
    const value = makeNode(kind, { x: (index % 4) * 200, y: Math.floor(index / 4) * 110 + 90 });
    if (kind === "end" && graph.mode === "mode2") value.data.label = "输出";
    change({ ...graph, nodes: [...graph.nodes, value] });
    select(value.id);
  }

  return (
    <View style={{ gap: 12 }}>
      <GraphCanvas theme={theme} graph={graph} selected={selected} select={pick}
        move={(id, position) => update(id, (value) => ({ ...value, position }))} />
      <Field theme={theme} label="模板名称" value={graph.name} onChangeText={(name) => change({ ...graph, name })} />
      <Field theme={theme} label="工作流指令（可选，注入节点 Agent）" multiline value={graph.instructions ?? ""}
        onChangeText={(value) => change({ ...graph, instructions: value || undefined })} />
      <Field theme={theme} label="冻结输入路径（每行一个）" multiline
        value={Array.isArray(graph.inputs) ? graph.inputs.join("\n") : ""}
        onChangeText={(value) => change({ ...graph, inputs: value.split(/\r?\n/) })} />
      <Row>
        <Action theme={theme} title={graph.delivery === "manual" ? "回调等待确认" : "自动投递决策"} selected={graph.delivery === "manual"}
          onPress={() => change({ ...graph, delivery: graph.delivery === "manual" ? "automatic" : "manual" })} />
        <Action theme={theme} title="新增角色" onPress={() => add("agent")} />
        <Action theme={theme} title="新增上下文" onPress={() => add("task")} />
        {["command", "external", "join", "approval", "proxy"].map((kind) =>
          <Action key={kind} theme={theme} title={`新增${kinds[kind]}`} onPress={() => add(kind)} />)}
        <Action theme={theme} title="新增结束" onPress={() => add("end")} />
        <Action theme={theme} title="导入流程 JSON" selected={showImport} onPress={() => setShowImport(!showImport)} />
        <Action theme={theme} title="导出流程 JSON" selected={showExport} onPress={() => setShowExport(!showExport)} />
      </Row>
      {showImport && <Box theme={theme}>
        <Field theme={theme} label="DSH 模板 JSON" multiline value={importText} onChangeText={setImportText} />
        <Action theme={theme} title="载入画布" onPress={() => {
          try { change(parseGraph(importText)); select(null); setSource(null); setShowImport(false); setError(""); }
          catch (problem) { setError(errorText(problem)); }
        }} />
      </Box>}
      {showExport && <Field theme={theme} label="模板 JSON" multiline editable={false} value={JSON.stringify(graph, null, 2)} />}
      {error ? <Label theme={theme}>{error}</Label> : null}
      {node && <Box theme={theme}>
        <Label theme={theme} strong>{node.data.label || node.id}</Label>
        {!["start", "end", "pause"].includes(node.kind) && <Field theme={theme} label="节点名称" value={node.data.label}
          onChangeText={(label) => update(node.id, (value) => ({ ...value, data: { ...value.data, label } }))} />}
        {["agent", "parent", "task", "start"].includes(node.kind) && <Field theme={theme} label="任务与上下文" multiline value={node.data.content ?? ""}
          onChangeText={(content) => update(node.id, (value) => ({ ...value, data: { ...value.data, content } }))} />}
        {["agent", "parent"].includes(node.kind) && <>
          <Field theme={theme} label="本节点追加提示词" multiline value={node.data.prompt ?? ""}
            onChangeText={(prompt) => update(node.id, (value) => ({ ...value, data: { ...value.data, prompt } }))} />
          <Field theme={theme} label="角色指令" multiline value={node.data.systemPrompt ?? ""}
            onChangeText={(systemPrompt) => update(node.id, (value) => ({ ...value, data: { ...value.data, systemPrompt } }))} />
          <Field theme={theme} label="执行代理 Provider" value={node.data.provider ?? ""}
            onChangeText={(provider) => update(node.id, (value) => ({ ...value, data: { ...value.data, provider: provider.trim() || undefined } }))} />
          <Field theme={theme} label="模型（可选）" value={node.data.model ?? ""}
            onChangeText={(model) => update(node.id, (value) => ({ ...value, data: { ...value.data, model: model || undefined } }))} />
          <Field theme={theme} label="推理强度（可选）" value={node.data.thinkingOptionId ?? ""}
            onChangeText={(thinkingOptionId) => update(node.id, (value) => ({ ...value, data: { ...value.data, thinkingOptionId: thinkingOptionId || undefined } }))} />
          <Field theme={theme} label="复审回流重试上限" value={String(node.data.retryLimit ?? "")} keyboardType="numeric"
            onChangeText={(text) => update(node.id, (value) => ({ ...value, data: { ...value.data, retryLimit: text ? Number(text) : undefined } }))} />
          {!!graph.teams?.length && <Row>
            <Label theme={theme}>所属子团队</Label>
            {graph.teams.map((team) => <Action key={team.id} theme={theme} title={team.name} selected={node.data.teamId === team.id}
              onPress={() => update(node.id, (value) => ({ ...value, data: { ...value.data, teamId: node.data.teamId === team.id ? undefined : team.id } }))} />)}
          </Row>}
          <Row>{graph.nodes.filter((source) => ["agent", "parent"].includes(source.kind)
            && graph.lines.some((line) => line.source === source.id && line.target === node.id && line.sourceHandle === "flow-out"
              && line.condition?.type !== "fail")).map((source) => <Action theme={theme} key={source.id}
                title={`复用 ${source.data.label} 的会话`} selected={node.data.reuseFrom === source.id}
                onPress={() => update(node.id, (value) => ({ ...value, data: { ...value.data, reuseFrom: node.data.reuseFrom === source.id ? undefined : source.id } }))} />)}</Row>
          <RoleEditor key={node.id} theme={theme} workspaceId={workspaceId} node={node} apply={(data) => update(node.id, (value) => ({ ...value, data }))} />
        </>}
        {node.kind === "command" && <>
          <Field theme={theme} label="命令配置名" value={node.data.command ?? ""}
            onChangeText={(command) => update(node.id, (value) => ({ ...value, data: { ...value.data, command: command || undefined } }))} />
          <Field theme={theme} label="附加参数（每行一个）" multiline value={(node.data.args ?? []).join("\n")}
            onChangeText={(text) => update(node.id, (value) => ({ ...value, data: { ...value.data, args: text.split(/\r?\n/) } }))} />
          <Field theme={theme} label="必需证据文件（每行一个）" multiline value={(node.data.evidence ?? []).join("\n")}
            onChangeText={(text) => update(node.id, (value) => ({ ...value, data: { ...value.data, evidence: text.split(/\r?\n/) } }))} />
          <Field theme={theme} label="超时秒数" keyboardType="numeric" value={String(node.data.timeoutSeconds ?? "")}
            onChangeText={(text) => update(node.id, (value) => ({ ...value, data: { ...value.data, timeoutSeconds: text ? Number(text) : undefined } }))} />
        </>}
        {node.kind === "join" && <>
          <Label theme={theme} muted>汇合后由谁继续判断</Label>
          <Row>{[{ id: "", label: "留在画板" }, { id: "owner", label: "发起会话" }, ...graph.nodes
            .filter((source) => ["agent", "parent"].includes(source.kind) && graph.lines.some((line) => line.target === node.id
              && line.sourceHandle === "flow-out" && (line.source === source.id || graph.nodes.some((alias) => alias.id === line.source && alias.proxySourceId === source.id))))
            .map((source) => ({ id: source.id, label: source.data.label }))].map((target) =>
            <Action key={target.id} theme={theme} title={target.label}
              selected={target.id === (node.data.decisionRecipient ?? (node.data.notify ? "owner" : ""))}
              onPress={() => update(node.id, (value) => ({ ...value, data: { ...value.data, notify: undefined, decisionRecipient: target.id || undefined } }))} />)}</Row>
        </>}
        {node.kind === "proxy" && <Row>{graph.nodes.filter((role) => ["agent", "parent"].includes(role.kind)).map((role) =>
          <Action key={role.id} theme={theme} title={role.data.label} selected={node.proxySourceId === role.id}
            onPress={() => update(node.id, (value) => ({ ...value, proxySourceId: role.id }))} />)}</Row>}
        <Row>
          {(Object.keys(edgeLabels) as Routing[]).map((type) => <Action theme={theme} key={type} title={edgeLabels[type]}
            selected={route === type} onPress={() => setRoute(type)} />)}
          <Action theme={theme} title={source ? "取消连线" : "从此节点连线"} selected={source === node.id}
            onPress={() => setSource(source ? null : node.id)} />
        </Row>
        {source && <Label theme={theme} muted>选择画布上的目标节点完成连线。</Label>}
        {graph.lines.filter((edge) => edge.source === node.id || edge.target === node.id).map((edge) => <Row key={edge.id}>
          <Label theme={theme}>{graph.nodes.find(({ id }) => id === edge.source)?.data.label} → {graph.nodes.find(({ id }) => id === edge.target)?.data.label}
            {edge.condition ? ` · ${edgeLabels[edge.condition.type as Routing] ?? edge.condition.type}` : ""}</Label>
          <Action theme={theme} title="移除连线" onPress={() => change({ ...graph, lines: graph.lines.filter(({ id }) => id !== edge.id) })} />
        </Row>)}
        {node.kind !== "start" && <Row><Action theme={theme} title="移除节点" danger onPress={() => {
          change({ ...graph, nodes: graph.nodes.filter(({ id }) => id !== node.id),
            lines: graph.lines.filter(({ source, target }) => source !== node.id && target !== node.id) });
          select(null); setSource(null);
        }} /></Row>}
      </Box>}
    </View>
  );
}
