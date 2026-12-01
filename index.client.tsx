import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { PaseoAgent, PaseoWorkspace } from "@getpaseo/client";
import { Panel } from "./client/panel.tsx";
import { selectWorkspaceAgent } from "./client/selection.ts";
import { Settings } from "./client/settings.tsx";

export default function contribute(client: PluginClientContext) {
  const panel = client.addWorkspacePanel({
    id: "workbench", title: "工作流台", icon: "Workflow", context: "workspace",
    locations: ["workspace", "explorer"], Component: Panel,
  });
  const settings = client.addSettingsScreen({ id: "tools", title: "执行配置", icon: "Settings2", Component: Settings });
  const buttons = new Map<string, ReturnType<typeof client.addHeaderButton>>();
  const pills = new Map<string, ReturnType<typeof client.addComposerPill>>();
  let nextButtonId = 0;
  let stopped = false;
  let stopObserving: (() => void) | undefined;
  let stopAgents: (() => void) | undefined;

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

  function removePill(id: string) {
    pills.get(id)?.remove();
    pills.delete(id);
  }

  function addPill(agent: PaseoAgent) {
    if (!agent.workspaceId || agent.archivedAt || agent.background) { removePill(agent.id); return; }
    if (pills.has(agent.id)) return;
    const workspaceId = agent.workspaceId;
    pills.set(agent.id, client.addComposerPill({
      id: `session-workbench-${++nextButtonId}`, workspaceId, agentId: agent.id,
      button: {
        title: "会话画板", label: "画板", icon: "Workflow",
        behavior: { kind: "action", onPress: () => {
          selectWorkspaceAgent(client.paseo, workspaceId, agent.id);
          client.openPanel("workbench", { workspaceId });
        } },
      },
    }));
  }

  void client.paseo.agents.list({ subscribe: {} }).then(({ entries, subscription }) => {
    const release = () => { void subscription.release().catch(() => {}); };
    if (stopped) { release(); return; }
    function sync(current: typeof entries) {
      const present = new Set(current.map(({ agent }) => agent.id));
      for (const id of pills.keys()) if (!present.has(id)) removePill(id);
      for (const { agent } of current) addPill(agent);
    }
    sync(entries);
    const unsubscribe = subscription.subscribe({
      snapshot: ({ entries: current }) => sync(current),
      update: (event) => {
        if (event.type !== "agent_update") return;
        if (event.payload.kind === "upsert") addPill(event.payload.agent);
        else if (event.payload.kind === "remove") removePill(event.payload.agentId);
      },
      error: (error) => console.warn("workflow-desk: session entry subscription failed", error),
    });
    stopAgents = () => { unsubscribe(); release(); };
  }).catch((error) => {
    if (!stopped) console.warn("workflow-desk: session entry could not be initialized", error);
  });

  return () => {
    stopped = true;
    stopObserving?.(); stopAgents?.();
    for (const id of pills.keys()) removePill(id);
    for (const id of buttons.keys()) removeButton(id);
    panel(); settings();
  };
}
