import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { edaTools, preferences } from "../shared/contracts.ts";
import { Action, Field, Label, Row } from "./ui.tsx";

export function Settings({ theme }: PluginSurfaceProps) {
  const settings = useSettings(preferences);
  const [tool, setTool] = useState<(typeof edaTools)[number]>("dc");
  const [commands, setCommands] = useState<Partial<Record<(typeof edaTools)[number], string>>>({});
  const [limit, setLimit] = useState("2");
  const [message, setMessage] = useState("");
  const revision = settings.status === "ready" ? settings.revision : null;
  useEffect(() => {
    if (settings.status !== "ready") return;
    setCommands(settings.values.commands);
    setLimit(String(settings.values.maxConcurrent));
  }, [revision]);
  if (settings.status !== "ready") {
    return <Label theme={theme}>{settings.status === "loading" ? "正在读取设置…" : String(settings.error)}</Label>;
  }
  return <View style={{ gap: 12 }}>
    <Label theme={theme} strong>EDA 可执行文件</Label>
    <Label theme={theme} muted>路径由 Paseo 主机解析。留空时停用该工具。</Label>
    <Row>{edaTools.map((name) => <Action key={name} theme={theme} title={name} selected={name === tool} onPress={() => setTool(name)} />)}</Row>
    <Field theme={theme} label={`${tool} 路径或命令`} value={commands[tool] ?? ""}
      onChangeText={(value) => setCommands({ ...commands, [tool]: value })} />
    <Field theme={theme} label="并发作业上限（1–16）" value={limit} keyboardType="numeric" onChangeText={setLimit} />
    <Row><Action theme={theme} title="保存 EDA 设置" disabled={settings.saving} onPress={() => {
      setMessage("");
      void settings.save({ commands, maxConcurrent: Number(limit) }, settings.revision).then((saved) => {
        if (saved) setMessage("设置已保存。");
      });
    }} /></Row>
    {settings.saveError ? <Label theme={theme}>{String(settings.saveError)}</Label> : null}
    {message && <Label theme={theme}>{message}</Label>}
  </View>;
}
