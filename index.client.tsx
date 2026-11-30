import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { PaseoWorkspace } from "@getpaseo/client";
import { Panel } from "./client/panel.tsx";
import { Settings } from "./client/settings.tsx";

export default function contribute(client: PluginClientContext) {
  const panel = client.addWorkspacePanel({
    id: "workbench", title: "工作流台", icon: "Workflow", context: "workspace",
    locations: ["workspace", "explorer"], Component: Panel,
  });
  const settings = client.addSettingsScreen({ id: "tools", title: "执行配置", icon: "Settings2", Component: Settings });
  const buttons = new Map<string, ReturnType<typeof client.addHeaderButton>>();
  let nextButtonId = 0;
  let stopped = false;
  let stopObserving: (() => void) | undefined;

  function removeButton(workspaceId: string) {
    buttons.get(workspaceId)?.remove();
    buttons.delete(workspaceId);
  }

  function showButton(workspace: PaseoWorkspace) {
    const workspaceId = workspace.id;
    if (workspace.archivingAt || workspace.background || workspace.internal) {
      removeButton(workspaceId);
      return;
    }
    if (buttons.has(workspaceId)) return;
    buttons.set(workspaceId, client.addHeaderButton({
      id: `workbench-${++nextButtonId}`,
      workspaceId,
      button: {
        title: "工作流台",
        label: "工作流台",
        icon: "Workflow",
        behavior: { kind: "action", onPress: () => client.openPanel("workbench", { workspaceId }) },
      },
    }));
  }

  function syncButtons(workspaces: PaseoWorkspace[]) {
    const present = new Set(workspaces.map(({ id }) => id));
    for (const id of buttons.keys()) {
      if (!present.has(id)) removeButton(id);
    }
    for (const workspace of workspaces) showButton(workspace);
  }

  void client.paseo.workspaces.list({ subscribe: {} }).then(({ entries, subscription }) => {
    const release = () => { void subscription.release().catch(() => {}); };
    if (stopped) { release(); return; }
    syncButtons(entries);
    const unsubscribe = subscription.subscribe({
      snapshot: ({ entries: current }) => syncButtons(current),
      update: (event) => {
        if (event.type !== "workspace_update") return;
        if (event.payload.kind === "upsert") showButton(event.payload.workspace);
        else if (event.payload.kind === "remove") removeButton(event.payload.id);
      },
      error: (error) => console.warn("workflow-desk: workspace header subscription failed", error),
    });
    stopObserving = () => { unsubscribe(); release(); };
  }).catch((error) => {
    if (!stopped) console.warn("workflow-desk: workspace headers could not be initialized", error);
  });

  return () => {
    stopped = true;
    stopObserving?.();
    for (const id of buttons.keys()) removeButton(id);
    panel(); settings();
  };
}
