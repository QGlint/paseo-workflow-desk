import type { PluginClientContext } from "@getpaseo/plugin/client";
import { useSyncExternalStore } from "react";

type Paseo = PluginClientContext["paseo"];
const selected = new WeakMap<Paseo, Map<string, { agentId: string; revision: number }>>();
const listeners = new Set<() => void>();

export function selectWorkspaceAgent(paseo: Paseo, workspaceId: string, agentId: string) {
  const workspaces = selected.get(paseo) ?? new Map();
  workspaces.set(workspaceId, { agentId, revision: (workspaces.get(workspaceId)?.revision ?? 0) + 1 });
  selected.set(paseo, workspaces);
  for (const changed of listeners) changed();
}

function subscribe(changed: () => void) {
  listeners.add(changed);
  return () => listeners.delete(changed);
}

export function useWorkspaceAgentSelection(paseo: Paseo, workspaceId: string) {
  return useSyncExternalStore(subscribe, () => selected.get(paseo)?.get(workspaceId));
}
