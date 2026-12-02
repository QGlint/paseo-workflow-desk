import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Text, View } from "react-native";
import type { BatchView, Delivery, Graph, RunNode, WorkspaceState } from "../shared/contracts.ts";
import { GraphCanvas, type CardDetail } from "./canvas.tsx";
import { Box, Label, statusText } from "./ui.tsx";
import { DeliveryCard, deliveryLabels } from "./delivery.tsx";

export const callbackStatusText: Record<BatchView["status"], string> = {
  waiting: "等待回执", sending: "正在发送回调", sent: "回调已发送", review: "回调待核对",
};
const callbackStates: Record<BatchView["status"], RunNode["status"]> = { waiting: "pending", sending: "running", sent: "passed", review: "review" };
const deliveryStates: Record<Delivery["status"], RunNode["status"]> = {
  held: "approval", sending: "running", submitted: "running", started: "running", finished: "passed", review: "review",
};

export function BatchDetail({ theme, workspaceId, batch, delivery, recipients }: Pick<PluginWorkspacePanelProps, "theme" | "workspaceId"> & {
  batch: BatchView; delivery?: Delivery; recipients: WorkspaceState["parents"];
}) {
  const [selection, select] = useState<string | null>(null);
  const waiting = batch.members.find(({ result }) => !result);
  const selected = selection ?? (waiting ? `member:${waiting.name}` : "callback");
  const member = batch.members.find(({ name }) => `member:${name}` === selected);
  const received = batch.members.filter(({ result }) => result).length;
  const callbackLabel = delivery ? deliveryLabels[delivery.status] : callbackStatusText[batch.status];
  const middle = ((batch.members.length - 1) * 108) / 2;
  const graph: Graph = {
    id: batch.batchId, name: batch.label, mode: "mode1",
    nodes: [
      { id: "registered", kind: "start", data: { label: "登记批次" }, position: { x: 0, y: middle } },
      ...batch.members.map(({ name }, i) => ({ id: `member:${name}`, kind: "external", data: { label: name }, position: { x: 252, y: i * 108 } })),
      { id: "callback", kind: "end", data: { label: "汇总回调" }, position: { x: 504, y: middle } },
    ],
    lines: batch.members.flatMap(({ name }) => [["registered", `member:${name}`], [`member:${name}`, "callback"]]
      .map(([source, target]) => ({ id: `${source}/${target}`, source, target, sourceHandle: "flow-out", targetHandle: "flow-in" }))),
  };
  const cards = new Map<string, CardDetail>([
    ["registered", { status: "passed", badge: "已登记" }],
    ["callback", { status: delivery ? deliveryStates[delivery.status] : callbackStates[batch.status], badge: callbackLabel, summary: `已收 ${received}/${batch.members.length} 份回执` }],
  ]);
  for (const { name, result } of batch.members) {
    const status = result?.status === "completed" ? "passed" : result?.status ?? "pending";
    cards.set(`member:${name}`, { status, badge: result ? statusText[status] : "等待回执", summary: result?.summary });
  }
  return <View style={{ gap: 12 }}>
    <Box theme={theme}>
      <Label theme={theme} strong>{batch.label}</Label>
      <Label theme={theme} muted>{`已收 ${received}/${batch.members.length} 份回执 · ${callbackLabel}`}</Label>
    </Box>
    <GraphCanvas theme={theme} graph={graph} selected={selected} select={select} cards={cards} />
    {member && <Box theme={theme}>
      <Label theme={theme} strong>{member.name}</Label>
      {member.result ? <>
        <Label theme={theme}>{`${member.result.processName ?? "工具"}退出 ${member.result.exitCode ?? member.result.signal ?? "未取得退出码"} · 门禁 ${{ pass: "通过", fail: "失败", unknown: "待核对" }[member.result.gate]}`}</Label>
        {member.result.supervisor && <Label theme={theme} muted>{`监督进程退出 ${member.result.supervisor.exitCode ?? member.result.supervisor.signal ?? "未取得退出码"}`}</Label>}
        {member.result.pid && <Label theme={theme} muted>{`${member.result.executionHost ?? "—"} · PID ${member.result.pid}`}</Label>}
        {member.result.startedAt && <Label theme={theme} muted>{`启动 ${member.result.startedAt}`}</Label>}
        <Label theme={theme}>{member.result.summary}</Label>
      </> : <Label theme={theme} muted>等待回执</Label>}
    </Box>}
    {selected === "registered" && <Label theme={theme} muted>{`批次 ${batch.batchId} · ${batch.createdAt}`}</Label>}
    {selected === "callback" && batch.summaryFile && <Text selectable style={{ color: theme.colors.foreground }}>{batch.summaryFile}</Text>}
    {delivery && <DeliveryCard theme={theme} workspaceId={workspaceId} delivery={delivery} recipients={recipients} />}
    {!delivery && batch.firstError && <Label theme={theme}>{batch.firstError}</Label>}
  </View>;
}
