import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { View } from "react-native";
import { projectGenerate, projectImport, type Project } from "../shared/contracts.ts";
import { Action, Box, errorText, Field, Label, Row } from "./ui.tsx";

export function ProjectPanel({ theme, workspaceId, project, refresh }: {
  theme: PluginSurfaceProps["theme"]; workspaceId: string; project: Project | null; refresh(): void;
}) {
  const save = useRpc(projectImport);
  const generate = useRpc(projectGenerate);
  const [document, setDocument] = useState("");
  const [output, setOutput] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  async function perform(action: () => Promise<void>) {
    setBusy(true); setProblem("");
    try { await action(); }
    catch (error) { setProblem(errorText(error)); }
    finally { setBusy(false); }
  }
  return (
    <View style={{ gap: 12 }}>
      <Label theme={theme} strong>{project?.name ?? "尚未导入 EDA 项目"}</Label>
      <Field theme={theme} label="EDA 项目配置 JSON" multiline value={document} onChangeText={setDocument} />
      <Row>
        {project && <Action theme={theme} title="编辑当前配置" onPress={() => setDocument(JSON.stringify({ project: project.document }, null, 2))} />}
        <Action theme={theme} title="保存项目配置" disabled={busy || !document.trim()} onPress={() => void perform(async () => {
          await save({ workspaceId, document: JSON.parse(document) });
          setDocument(""); setOutput(""); refresh();
        })} />
      </Row>
      {project && <Row>
        <Action theme={theme} title="生成综合脚本" disabled={busy} onPress={() => void perform(async () => {
          setOutput(JSON.stringify(await generate({ workspaceId, flowStage: "synthesis" }), null, 2));
        })} />
        <Action theme={theme} title="生成完整逻辑流程" disabled={busy} onPress={() => void perform(async () => {
          setOutput(JSON.stringify(await generate({ workspaceId, flowStage: "full" }), null, 2));
        })} />
        <Action theme={theme} title="生成 Innovus 预检" disabled={busy} onPress={() => void perform(async () => {
          setOutput(JSON.stringify(await generate({ workspaceId, backendOnly: true, backendPhase: "preflight" }), null, 2));
        })} />
      </Row>}
      {problem && <Label theme={theme}>{problem}</Label>}
      {output && <Box theme={theme}>
        <Field theme={theme} label="生成清单与执行请求" multiline value={output} editable={false} selectTextOnFocus />
      </Box>}
    </View>
  );
}
