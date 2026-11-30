import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Panel } from "./client/panel.tsx";
import { Settings } from "./client/settings.tsx";

export default function contribute(client: PluginClientContext) {
  const panel = client.addWorkspacePanel({ id: "workbench", title: "工作流与 EDA", icon: "Workflow", Component: Panel });
  const command = client.addCommandCenterItem({
    id: "open-workbench",
    title: "打开工作流与 EDA",
    keywords: ["workflow", "EDA", "knowledge", "canvas", "知识库", "画布"],
    icon: "Workflow",
    context: "workspace",
    onSelect({ openPanel }) { openPanel("workbench"); },
  });
  const settings = client.addSettingsScreen({ id: "tools", title: "EDA 工具", icon: "Settings2", Component: Settings });
  return () => { command(); panel(); settings(); };
}
