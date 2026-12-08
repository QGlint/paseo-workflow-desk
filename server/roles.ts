import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { roleSchema, type Graph, type Role } from "../shared/contracts.ts";
import { serializeDecision } from "./decisions.ts";
import { documentPath, listDocuments, readDocument, saveDocument, type WorkspaceScope } from "./storage.ts";

const versions = z.array(roleSchema).min(1);

export async function listRoles(scope: WorkspaceScope) {
  return (await listDocuments(join(scope.directory, "roles"), versions)).flatMap((records) => records.slice(-1));
}

export async function saveRole(scope: WorkspaceScope, value: Omit<Role, "id" | "revision">, id?: string, revision?: number) {
  const roleId = id ?? randomUUID();
  const path = documentPath(scope, "roles", roleId);
  return serializeDecision(path, async () => {
    const previous = await readDocument(path, versions) ?? [];
    if (id && (!previous.length || previous.at(-1)?.revision !== revision)) throw new Error("角色版本已变化，请重新读取。");
    const result = { ...value, id: roleId, revision: (previous.at(-1)?.revision ?? 0) + 1 };
    await saveDocument(path, [...previous, result]);
    return result;
  });
}

export async function applyRoles(scope: WorkspaceScope, graph: Graph): Promise<Graph> {
  const nodes = await Promise.all(graph.nodes.map(async (node) => {
    const ref = node.data.role;
    if (!ref) return node;
    const role = (await readDocument(documentPath(scope, "roles", ref.id), versions))?.find(({ revision }) => revision === ref.revision);
    if (!role) throw new Error(`找不到节点「${node.data.label}」引用的角色版本。`);
    const provider = node.data.provider ?? role.model?.provider;
    const usesRoleProvider = provider === role.model?.provider;
    const model = node.data.model ?? (usesRoleProvider ? role.model?.model : undefined);
    return { ...node, data: { ...node.data,
      systemPrompt: [role.instructions, node.data.systemPrompt].filter(Boolean).join("\n\n").slice(0, 40_000),
      provider, model,
      thinkingOptionId: node.data.thinkingOptionId ?? (usesRoleProvider && model === role.model?.model ? role.model?.thinking : undefined),
    } };
  }));
  return { ...graph, nodes };
}
