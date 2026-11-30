import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { normalizeLegacyNodes } from "../shared/legacy-nodes.js";
import { useMemo, useRef, useState } from "react";
import { PanResponder, Pressable, ScrollView, View } from "react-native";
import { graphSchema, type Graph, type GraphLine, type GraphNode } from "../shared/contracts.ts";
import { Action, Box, errorText, Field, Label, newId, Row } from "./ui.tsx";

const CARD_WIDTH = 154;
const CARD_HEIGHT = 70;
const PADDING = 24;
const kinds: Record<string, string> = { start: "启动", end: "结束", step: "阶段", agent: "角色", parent: "父角色", task: "上下文", command: "命令", external: "外部作业", join: "汇合门禁", approval: "人工审批", pause: "人工审批", proxy: "角色别名" };
type Point = { x: number; y: number };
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

export function parseGraph(input: string): Graph {
  const value = JSON.parse(input);
  const record = value?.graph ?? value?.template?.graph ?? value?.template ?? value;
  return graphSchema.parse({
    ...record,
    nodes: normalizeLegacyNodes(record?.nodes),
    id: record?.id || newId(),
    lines: Array.isArray(record?.lines) ? record.lines.map((edge: GraphLine) => ({
      ...edge, id: edge.id || newId(), condition: edge.condition || undefined,
    })) : record?.lines,
  });
}

function NodeCard({ theme, node, point, zoom, selected, onSelect, onMove }: {
  theme: PluginSurfaceProps["theme"]; node: GraphNode; point: Point; zoom: number; selected: boolean;
  onSelect(): void; onMove(point: Point): void;
}) {
  const [delta, setDelta] = useState({ x: 0, y: 0 });
  const callbacks = useRef({ onSelect, onMove, point, zoom });
  callbacks.current = { onSelect, onMove, point, zoom };
  const pan = useMemo(() => PanResponder.create({
    onMoveShouldSetPanResponder: (_, gesture) => Math.abs(gesture.dx) + Math.abs(gesture.dy) > 5,
    onPanResponderGrant: () => callbacks.current.onSelect(),
    onPanResponderMove: (_, gesture) => setDelta({ x: gesture.dx, y: gesture.dy }),
    onPanResponderRelease: (_, gesture) => {
      const { point, zoom, onMove } = callbacks.current;
      onMove({ x: Math.round(point.x + gesture.dx / zoom), y: Math.round(point.y + gesture.dy / zoom) });
      setDelta({ x: 0, y: 0 });
    },
    onPanResponderTerminate: () => setDelta({ x: 0, y: 0 }),
  }), []);
  return (
    <View
      {...pan.panHandlers}
      style={{
        position: "absolute", left: point.x * zoom + delta.x, top: point.y * zoom + delta.y,
        width: CARD_WIDTH * zoom, height: CARD_HEIGHT * zoom, borderRadius: 7,
        borderWidth: selected ? 2 : 1, borderColor: selected ? theme.colors.accent : theme.colors.border,
        backgroundColor: theme.colors.surface1, zIndex: selected ? 2 : 1,
      }}
    >
      <Pressable accessibilityRole="button" accessibilityLabel={node.data.label} onPress={onSelect}
        style={{ flex: 1, padding: 8, justifyContent: "center", overflow: "hidden" }}>
        {(kinds[node.kind] ?? node.kind) !== node.data.label &&
          <Label theme={theme} muted>{kinds[node.kind] ?? node.kind}</Label>}
        <Label theme={theme} strong>{node.data.label}</Label>
      </Pressable>
    </View>
  );
}

function GraphCanvas({ theme, graph, selected, select, move }: {
  theme: PluginSurfaceProps["theme"]; graph: Graph; selected: string | null; select(id: string): void; move(id: string, delta: Point): void;
}) {
  const [zoom, setZoom] = useState(1);
  const positions = graph.nodes.map(nodePosition);
  const origin = {
    x: Math.min(0, ...positions.map((point) => point.x)) - PADDING,
    y: Math.min(0, ...positions.map((point) => point.y)) - PADDING,
  };
  const plotted = new Map(graph.nodes.map((node, index) => [node.id, {
    x: positions[index].x - origin.x, y: positions[index].y - origin.y,
  }]));
  const width = Math.max(580, ...positions.map((point) => point.x - origin.x + CARD_WIDTH + PADDING));
  const height = Math.max(300, ...positions.map((point) => point.y - origin.y + CARD_HEIGHT + PADDING));
  return (
    <View style={{ gap: 8 }}>
      <Row>
        <Action theme={theme} title="缩小" onPress={() => setZoom((value) => Math.max(.55, value - .15))} />
        <Label theme={theme} muted>{Math.round(zoom * 100)}%</Label>
        <Action theme={theme} title="放大" onPress={() => setZoom((value) => Math.min(1.6, value + .15))} />
      </Row>
      <ScrollView horizontal nestedScrollEnabled style={{ borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, backgroundColor: theme.colors.surface0 }}>
        <ScrollView nestedScrollEnabled style={{ height: 310, width: width * zoom }}>
          <View style={{ width: width * zoom, height: height * zoom }}>
            {graph.lines.map((edge) => {
              const from = plotted.get(edge.source), to = plotted.get(edge.target);
              if (!from || !to) return null;
              const forward = to.x >= from.x;
              const x = (from.x + (forward ? CARD_WIDTH : 0)) * zoom;
              const y = (from.y + CARD_HEIGHT / 2) * zoom;
              const targetX = (to.x + (forward ? 0 : CARD_WIDTH)) * zoom;
              const dx = targetX - x;
              const dy = (to.y + CARD_HEIGHT / 2) * zoom - y;
              const length = Math.hypot(dx, dy);
              const angle = Math.atan2(dy, dx);
              const color = edge.condition?.type === "fail" ? theme.colors.statusDanger :
                edge.condition?.type === "pass" ? theme.colors.statusSuccess : theme.colors.foregroundMuted;
              return <View pointerEvents="none" key={edge.id} style={{
                position: "absolute", left: x + (dx - length) / 2, top: y + dy / 2,
                width: length, height: 2, backgroundColor: color, transform: [{ rotate: `${angle}rad` }],
              }}><View style={{ position: "absolute", right: 0, top: -3, width: 7, height: 7,
                borderTopWidth: 2, borderRightWidth: 2, borderColor: color, transform: [{ rotate: "45deg" }] }} /></View>;
            })}
            {graph.nodes.map((node) => <NodeCard key={node.id} theme={theme} node={node} point={plotted.get(node.id)!}
              zoom={zoom} selected={node.id === selected} onSelect={() => select(node.id)}
              onMove={(point) => move(node.id, { x: point.x + origin.x, y: point.y + origin.y })} />)}
          </View>
        </ScrollView>
      </ScrollView>
    </View>
  );
}

export function CanvasEditor({ theme, graph, change }: { theme: PluginSurfaceProps["theme"]; graph: Graph; change(graph: Graph): void }) {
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
      <Field theme={theme} label="模板名称" value={graph.name} onChangeText={(name) => change({ ...graph, name })} />
      <Field theme={theme} label="工作流指令（可选，注入节点 Agent）" multiline value={graph.instructions ?? ""}
        onChangeText={(value) => change({ ...graph, instructions: value || undefined })} />
      <Field theme={theme} label="冻结输入路径（每行一个）" multiline
        value={Array.isArray(graph.inputs) ? graph.inputs.join("\n") : ""}
        onChangeText={(value) => change({ ...graph, inputs: value.split(/\r?\n/) })} />
      <Row>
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
      <GraphCanvas theme={theme} graph={graph} selected={selected} select={pick}
        move={(id, position) => update(id, (value) => ({ ...value, position }))} />
      {node && <Box theme={theme}>
        <Label theme={theme} strong>{node.data.label || node.id}</Label>
        {!["start", "end", "pause"].includes(node.kind) && <Field theme={theme} label="节点名称" value={node.data.label}
          onChangeText={(label) => update(node.id, (value) => ({ ...value, data: { ...value.data, label } }))} />}
        {["agent", "parent", "task", "start"].includes(node.kind) && <Field theme={theme} label="任务与上下文" multiline value={node.data.content ?? ""}
          onChangeText={(content) => update(node.id, (value) => ({ ...value, data: { ...value.data, content } }))} />}
        {["agent", "parent"].includes(node.kind) && <>
          <Field theme={theme} label="角色指令" multiline value={node.data.systemPrompt ?? ""}
            onChangeText={(systemPrompt) => update(node.id, (value) => ({ ...value, data: { ...value.data, systemPrompt } }))} />
          <Field theme={theme} label="模型（可选）" value={node.data.model ?? ""}
            onChangeText={(model) => update(node.id, (value) => ({ ...value, data: { ...value.data, model: model || undefined } }))} />
          <Field theme={theme} label="推理强度（可选）" value={node.data.thinkingOptionId ?? ""}
            onChangeText={(thinkingOptionId) => update(node.id, (value) => ({ ...value, data: { ...value.data, thinkingOptionId: thinkingOptionId || undefined } }))} />
          <Field theme={theme} label="复审回流重试上限" value={String(node.data.retryLimit ?? "")} keyboardType="numeric"
            onChangeText={(text) => update(node.id, (value) => ({ ...value, data: { ...value.data, retryLimit: text ? Number(text) : undefined } }))} />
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
        {node.kind === "join" && <Action theme={theme} title={node.data.notify ? "结算后通知父 Agent" : "结算后只更新面板"}
          selected={node.data.notify} onPress={() => update(node.id, (value) => ({ ...value, data: { ...value.data, notify: !value.data.notify } }))} />}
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
