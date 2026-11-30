import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { Run } from "../shared/contracts.ts";
import { Action, statusText } from "./ui.tsx";

type Theme = PluginWorkspacePanelProps["theme"];

const lanes = [
  { id: "active", title: "进行中", empty: "当前没有运行" },
  { id: "attention", title: "待处理", empty: "当前没有待办" },
  { id: "finished", title: "已结束", empty: "还没有结束的运行" },
] as const;

function laneFor(run: Run): typeof lanes[number]["id"] {
  if (["completed", "failed", "canceled", "historical"].includes(run.status)) return "finished";
  if (run.status === "paused" || run.status === "review" || run.nodes.some(({ status }) => status === "approval")) return "attention";
  return "active";
}

function RunCard({ theme, run, onPress }: { theme: Theme; run: Run; onPress: () => void }) {
  const { colors } = theme;
  const current = run.nodes.find(({ status }) => status === "approval" || status === "review")
    ?? run.nodes.find(({ status }) => status === "running" || status === "dispatching")
    ?? run.nodes.find(({ status }) => status === "failed");
  const title = run.template.graph.nodes.find(({ id }) => id === current?.id)?.data.label;
  const work = run.nodes.filter(({ id }) => {
    const kind = run.template.graph.nodes.find((node) => node.id === id)?.kind;
    return kind !== "start" && kind !== "end";
  });
  const finished = work.filter(({ status }) => ["passed", "failed", "skipped", "canceled"].includes(status)).length;
  const color = run.status === "failed" ? colors.statusDanger : laneFor(run) === "attention" ? colors.statusWarning
    : run.status === "completed" ? colors.statusSuccess : colors.accent;
  const status = current?.status === "approval" ? "待审批" : statusText[run.status];
  return <Pressable
    accessibilityRole="button" accessibilityLabel={`${run.template.graph.name}，${status}，${run.id.slice(0, 8)}`}
    onPress={onPress}
    style={({ pressed }) => ({
      padding: 13, gap: 10, borderRadius: 9, borderWidth: 1, borderColor: pressed ? color : colors.border,
      backgroundColor: pressed ? colors.surface2 : colors.surface0,
    })}
  >
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
      <Text style={{ fontSize: 12, fontWeight: "600", color }}>{status}</Text>
      <Text style={{ fontSize: 11, fontFamily: "monospace", color: colors.foregroundMuted }}>{run.id.slice(0, 8)}</Text>
    </View>
    <Text style={{ color: colors.foreground, fontSize: 15, fontWeight: "600" }} numberOfLines={2}>{run.template.graph.name}</Text>
    {title && <Text style={{ color: colors.foregroundMuted, fontSize: 12 }} numberOfLines={1}>{title}</Text>}
    {work.length > 0 && <View style={{ flexDirection: "row", alignItems: "center", gap: 9 }}>
      <View style={{ height: 3, borderRadius: 2, flex: 1, backgroundColor: colors.surface2, overflow: "hidden" }}>
        <View style={{ width: `${finished / work.length * 100}%`, height: "100%", backgroundColor: color }} />
      </View>
      <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>{finished}/{work.length}</Text>
    </View>}
  </Pressable>;
}

export function RunBoard({ theme, runs, pending, openRun, openTemplates }: {
  theme: Theme; runs: Run[]; pending: boolean; openRun: (id: string) => void; openTemplates: () => void;
}) {
  const [width, setWidth] = useState(0);
  const { colors } = theme;
  const wide = width >= 660;
  return <View style={{ gap: 14 }} onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}>
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
      <Text accessibilityRole="header" style={{ fontSize: 24, fontWeight: "700", color: colors.foreground }}>运行看板</Text>
      <Action theme={theme} title="选择模板运行" selected onPress={openTemplates} />
    </View>
    {pending ? <Text style={{ color: colors.foregroundMuted }}>正在读取运行…</Text> :
      <View style={{ flexDirection: wide ? "row" : "column", gap: 12, alignItems: wide ? "flex-start" : "stretch" }}>
        {lanes.map(({ id, title, empty }) => {
          const items = runs.filter((run) => laneFor(run) === id);
          const color = id === "active" ? colors.accent : id === "attention" ? colors.statusWarning : colors.foregroundMuted;
          return <View key={id} style={{
            flex: wide ? 1 : undefined, minWidth: 0, minHeight: wide ? 140 : undefined, gap: 10,
            backgroundColor: colors.surface1, borderRadius: 12, borderWidth: 1, borderColor: colors.border, padding: 11,
          }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 7, minHeight: 27, paddingHorizontal: 2 }}>
              <View style={{ height: 6, width: 6, borderRadius: 3, backgroundColor: color }} />
              <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: 14, fontWeight: "600", flex: 1 }}>{title}</Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{items.length}</Text>
            </View>
            {items.length
              ? items.map((run) => <RunCard key={run.id} theme={theme} run={run} onPress={() => openRun(run.id)} />)
              : <Text style={{ padding: 10, fontSize: 12, color: colors.foregroundMuted }}>{empty}</Text>}
          </View>;
        })}
      </View>}
  </View>;
}
