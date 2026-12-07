import { useRpc, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Text } from "react-native";
import { controlDelivery, type Delivery, type ModelSelection, type WorkspaceState } from "../shared/contracts.ts";
import { Action, Box, Label, Row, errorText } from "./ui.tsx";

export const deliveryLabels: Record<Delivery["status"], string> = {
  held: "等待投递确认", sending: "正在提交", submitted: "通知已提交，等待会话接收", started: "会话已收到回调", finished: "回调轮次已结束", review: "投递结果待核对",
};

export function modelLabel(model?: ModelSelection) {
  return model && [ `${model.provider}/${model.model}`, model.thinking ].filter(Boolean).join(" · ");
}

export function DeliveryCard({ theme, workspaceId, delivery, recipients = [] }: Pick<PluginWorkspacePanelProps, "theme" | "workspaceId"> & {
  delivery: Delivery; recipients?: WorkspaceState["parents"];
}) {
  const control = useRpc(controlDelivery);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [choosing, choose] = useState(false);
  const other = recipients.filter(({ id }) => id !== delivery.recipient);
  async function act(action: "approve" | "handoff" | "fresh", targetAgentId?: string) {
    setBusy(true); setError("");
    try { await control({ workspaceId, deliveryId: delivery.id, action, targetAgentId }); choose(false); }
    catch (problem) { setError(errorText(problem)); }
    finally { setBusy(false); }
  }
  return <Box theme={theme}>
    <Row><Label theme={theme} strong>{deliveryLabels[delivery.status]}</Label>
      <Label theme={theme} muted>{recipients.find(({ id }) => id === delivery.recipient)?.title ?? delivery.recipient}</Label></Row>
    {delivery.outcome && <Label theme={theme} muted>{`轮次结果 · ${{ completed: "完成", failed: "失败", canceled: "已取消" }[delivery.outcome]}`}</Label>}
    {delivery.issue && <Label theme={theme}>{delivery.issue}</Label>}
    {delivery.expected && <Label theme={theme} muted>{`登记模型 ${modelLabel(delivery.expected)}`}</Label>}
    {delivery.actual && modelLabel(delivery.actual) !== modelLabel(delivery.expected) &&
      <Label theme={theme} muted>{`当前模型 ${modelLabel(delivery.actual)}`}</Label>}
    <Text selectable style={{ color: theme.colors.foreground }}>{delivery.checkpointFile}</Text>
    {delivery.usage && <Label theme={theme} muted>{`宿主用量快照 · 输入 ${delivery.usage.inputTokens}${delivery.usage.cachedInputTokens !== undefined
      ? ` · 未缓存 ${delivery.usage.inputTokens - delivery.usage.cachedInputTokens}` : ""} · 输出 ${delivery.usage.outputTokens}`}</Label>}
    {delivery.status === "held" && <Row>
      <Action theme={theme} title="按当前配置投递" disabled={busy} onPress={() => void act("approve")} />
      {!delivery.protected && <Action theme={theme} title="从短交接开启新会话" disabled={busy} onPress={() => void act("fresh")} />}
      {!delivery.protected && other.length > 0 && <Action theme={theme} title={choosing ? "取消选择" : "移交接收会话"} disabled={busy} onPress={() => choose(!choosing)} />}
    </Row>}
    {choosing && delivery.status === "held" && <Row>{other.map(({ id, title }) => <Action key={id} theme={theme} title={title}
      disabled={busy} onPress={() => void act("handoff", id)} />)}</Row>}
    {error && <Label theme={theme}>{error}</Label>}
  </Box>;
}
