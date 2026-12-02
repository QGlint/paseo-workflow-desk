import { useRpc, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Text } from "react-native";
import { registerBatch, type WorkspaceState } from "../shared/contracts.ts";
import { Action, Box, Field, Label, Row, errorText, newId } from "./ui.tsx";

export function RegisterBatch({ theme, workspaceId, recipients }: Pick<PluginWorkspacePanelProps, "theme" | "workspaceId"> & {
  recipients: WorkspaceState["parents"];
}) {
  const register = useRpc(registerBatch);
  const [open, setOpen] = useState(false);
  const [recipient, setRecipient] = useState<string>();
  const [scope, setScope] = useState("");
  const [configuration, setConfiguration] = useState("");
  const [members, setMembers] = useState("");
  const [inputs, setInputs] = useState("");
  const [manual, setManual] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ batchId: string; recipient: string; manifestFile: string }>();
  const [error, setError] = useState("");
  const target = recipients.find(({ id }) => id === recipient);
  async function submit() {
    if (!target) return;
    const lines = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    setBusy(true); setError("");
    try {
      setResult(await register({ workspaceId, recipient: target.id, batch: { batchId: newId(), label: scope,
        designScope: scope, configuration, members: lines(members), inputs: lines(inputs), delivery: manual ? "manual" : "automatic" } }));
    } catch (problem) { setError(errorText(problem)); }
    finally { setBusy(false); }
  }
  return <Box theme={theme}>
    <Action theme={theme} title={open ? "收起外部批次" : "登记外部批次"} onPress={() => setOpen(!open)} />
    {open && <>
      <Field theme={theme} label="设计范围" value={scope} onChangeText={setScope} />
      <Field theme={theme} label="验收配置" value={configuration} onChangeText={setConfiguration} />
      <Field theme={theme} label="成员 ID（每行一个）" multiline value={members} onChangeText={setMembers} />
      <Field theme={theme} label="冻结输入路径（每行一个）" multiline value={inputs} onChangeText={setInputs} />
      <Label theme={theme} muted>接收汇总的会话</Label>
      <Row>{recipients.map(({ id, title }) => <Action key={id} theme={theme} title={title} selected={id === target?.id} onPress={() => setRecipient(id)} />)}</Row>
      <Row><Action theme={theme} title="汇总后等待手动投递" selected={manual} onPress={() => setManual(!manual)} />
        <Action theme={theme} title="冻结并登记" disabled={busy || !target || !scope.trim() || !configuration.trim() || !members.trim()} onPress={() => void submit()} /></Row>
      {result && <><Label theme={theme}>{`已登记 ${result.batchId} · ${result.recipient}`}</Label>
        <Text selectable style={{ color: theme.colors.foreground }}>{result.manifestFile}</Text></>}
      {error && <Label theme={theme}>{error}</Label>}
    </>}
  </Box>;
}
