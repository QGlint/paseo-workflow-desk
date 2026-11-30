import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Panel } from "./client/panel.tsx";
import { Settings } from "./client/settings.tsx";

export default function contribute(client: PluginClientContext) {
  const panel = client.addWorkspacePanel({
    id: "workbench", title: "工作流台", icon: "Workflow", context: "workspace",
    locations: ["workspace", "explorer"], Component: Panel,
  });
  const command = client.addCommandCenterItem({
    id: "open-workbench",
    title: "打开工作流台",
    keywords: ["workflow", "knowledge", "canvas", "知识库", "画布"],
    icon: "Workflow",
    context: "workspace",
    onSelect({ openPanel }) { openPanel("workbench"); },
  });
  const settings = client.addSettingsScreen({ id: "tools", title: "执行配置", icon: "Settings2", Component: Settings });
  return () => { command(); panel(); settings(); };
}
