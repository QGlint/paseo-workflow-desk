import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { ScrollView } from "react-native";
import { preferences } from "../shared/contracts.ts";
import { Action, Field, Label, errorText } from "./ui.tsx";

export function Settings({ theme }: PluginSurfaceProps) {
  const settings = useSettings(preferences);
  const [commands, setCommands] = useState("{}");
  const [parallelism, setParallelism] = useState("2");
  const [message, setMessage] = useState("");
  const revision = settings.status === "ready" ? settings.revision : null;
  useEffect(() => {
    if (settings.status === "ready") {
      setCommands(JSON.stringify(settings.values.commands, null, 2));
      setParallelism(String(settings.values.maxConcurrent));
    }
  }, [revision]);
  if (settings.status !== "ready") return <Label theme={theme}>{settings.status === "loading" ? "正在读取设置…" : String(settings.error)}</Label>;
  async function save() {
    if (settings.status !== "ready") return;
    try {
      const config = preferences.schema.parse({ commands: JSON.parse(commands), maxConcurrent: Number(parallelism) });
      if (await settings.save(config, settings.revision)) setMessage("设置已保存。");
    } catch (error) { setMessage(errorText(error)); }
  }
  return <ScrollView contentContainerStyle={{ gap: 12, padding: 16 }}>
    <Field theme={theme} label='命令配置 JSON，例如 {"test":{"executable":"/usr/bin/node","args":["--test"]}}'
      multiline value={commands} onChangeText={setCommands} />
    <Field theme={theme} label="每个运行的并发上限（1–16）" value={parallelism} keyboardType="numeric" onChangeText={setParallelism} />
    <Action theme={theme} title="保存执行配置" disabled={settings.saving} onPress={() => void save()} />
    {!!settings.saveError && <Label theme={theme}>{String(settings.saveError)}</Label>}
    {!!message && <Label theme={theme}>{message}</Label>}
  </ScrollView>;
}
