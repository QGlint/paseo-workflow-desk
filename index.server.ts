import { open, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { defineAgentTool, type PluginHookAgent, type PluginServerContext } from "@getpaseo/plugin/server";
import {
  cancelJob, captureKnowledge, captureSchema, controlRun, importLegacy, nodeIdentity, nodeMetadataKey,
  preferences, readEvidence, readJob, recallKnowledge, recallSchema, saveTemplate, startRun, submitReceipt, workspaceState, workspaceUpdates,
} from "./shared/contracts.ts";
import { evidencePath } from "./server/context.ts";
import { Jobs } from "./server/jobs.ts";
import { WorkspaceKnowledge } from "./server/knowledge.ts";
import { importLegacyWorkspace } from "./server/migration.ts";
import { scopeForDirectory, workspaceScope, type WorkspaceScope } from "./server/storage.ts";
import { isCodex, Workflows } from "./server/workflow.ts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(preferences);
  const knowledge = new WorkspaceKnowledge();
  const subscriptions = new Map<string, Set<() => void>>();
  const notify = (workspaceId: string) => { for (const change of subscriptions.get(workspaceId) ?? []) change(); };
  const jobs = new Jobs((scope) => notify(scope.id));
  const workflows = new Workflows(jobs, notify);

  async function observe(scope: WorkspaceScope, paseo: PaseoApi) {
    await jobs.watchReceipts(scope, (job) => {
      void workflows.recover(scope, paseo, job.runId).then(() => workflows.queuePump(scope, paseo, job.runId))
        .catch((error) => console.error("workflow-desk: could not reconcile receipt", error));
    });
    const runs = await workflows.listRuns(scope);
    await Promise.all(runs.map((run) => workflows.recover(scope, paseo, run.id)));
  }

  async function scopeForAgent(agent: PluginHookAgent) {
    if (!agent.workspaceId) throw new Error("此 Agent 没有工作区。");
    const scope = scopeForDirectory(agent.workspaceId, await realpath(agent.cwd));
    const context = await workflows.resolveAttempt(scope, agent);
    if (!context) throw new Error("此工具只对正在运行的工作流节点开放。");
    return { scope, ...context };
  }

  const recallTool = defineAgentTool({
    name: "wf_knowledge_recall",
    description: "Search or read verified workflow skills and failure lessons scoped to this workspace.",
    input: recallSchema,
    execute: async (input, { agent }) => {
      const { scope } = await scopeForAgent(agent);
      return { structuredContent: await knowledge.recall(scope, input) };
    },
  });
  const captureTool = defineAgentTool({
    name: "wf_knowledge_capture",
    description: "Store a verified workflow skill or a confirmed failure lesson in this workspace.",
    input: captureSchema,
    execute: async (input, { agent }) => {
      const { scope, run, node } = await scopeForAgent(agent);
      return { structuredContent: await knowledge.capture(scope,
        input.kind === "workflow_skill" ? { ...input, overwrite: false } : input, `run:${run.id}/node:${node.id}`) };
    },
  });

  const hooks = [
    server.addHook("agent.open.before", async ({ request }) => {
      if (!request.workspaceId || request.purpose === "history" || !request.metadata[nodeMetadataKey]) return;
      const scope = scopeForDirectory(request.workspaceId, await realpath(request.cwd));
      const context = await workflows.resolveAttempt(scope, { ...request, id: request.agentId });
      if (!context) return;
      const role = context.node.data.systemPrompt?.trim();
      const instructions = context.run.template.graph.instructions?.trim();
      return { ...request, appendSystemPrompt: [
        ...(request.appendSystemPrompt ?? []),
        "Workflow Desk records task and gate outcomes from structured responses. Report only verified conclusions and reference evidence by its exact workspace-relative path. Keep command output and full reports in files. Managed job completion is delivered by event, so do not poll logs.",
        "Use workspace knowledge when you need a relevant verified precedent. Capture only verified results.",
        ...(instructions ? [instructions] : []),
        ...(role ? [role] : []),
      ],
        tools: [...request.tools, recallTool, captureTool] };
    }),
    server.addHook("agent.turn.before", async ({ agent, turnId }) => {
      const identity = nodeIdentity.safeParse(agent.metadata[nodeMetadataKey]);
      if (!identity.success || identity.data.workspaceId !== agent.workspaceId) return;
      const scope = scopeForDirectory(identity.data.workspaceId, await realpath(agent.cwd));
      await workflows.turnStarted(scope, identity.data, agent.id, turnId);
    }),
    server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
      const identity = nodeIdentity.safeParse(agent.metadata[nodeMetadataKey]);
      if (!identity.success || identity.data.workspaceId !== agent.workspaceId) return;
      const scope = scopeForDirectory(identity.data.workspaceId, await realpath(agent.cwd));
      await workflows.turnEnded(scope, paseo, identity.data, agent.id, turnId, outcome.kind,
        outcome.kind === "failed" ? outcome.error.message : outcome.kind === "canceled" ? outcome.reason : "");
      await observe(scope, paseo);
    }),
  ];

  server.handle(workspaceState, async ({ workspaceId }, { paseo }) => {
    const scope = await workspaceScope(paseo, workspaceId);
    await observe(scope, paseo);
    const [templates, runs, work, agents] = await Promise.all([
      workflows.listTemplates(scope), workflows.listRuns(scope), jobs.list(scope), paseo.agents.list(),
    ]);
    return {
      templates: templates.sort((a, b) => a.graph.name.localeCompare(b.graph.name)),
      runs: runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      jobs: work.sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
      parents: agents.entries.map(({ agent }) => agent)
        .filter((agent) => agent.workspaceId === workspaceId && isCodex(agent.provider) && !agent.archivedAt && !agent.metadata?.[nodeMetadataKey])
        .map((agent) => ({ id: agent.id, title: agent.title || agent.id, provider: agent.provider })),
    };
  });
  server.handle(workspaceUpdates, async ({ workspaceId }, { paseo, push, signal }) => {
    await observe(await workspaceScope(paseo, workspaceId), paseo);
    const listeners = subscriptions.get(workspaceId) ?? new Set();
    const update = () => { void push({ changed: true }).catch(() => {}); };
    listeners.add(update);
    subscriptions.set(workspaceId, listeners);
    update();
    if (!signal.aborted) await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
    listeners.delete(update);
    if (!listeners.size) subscriptions.delete(workspaceId);
  });
  server.handle(saveTemplate, async ({ workspaceId, graph, templateId, revision }, { paseo }) =>
    workflows.writeTemplate(await workspaceScope(paseo, workspaceId), graph, templateId, revision));
  server.handle(startRun, async ({ workspaceId, ...request }, { paseo }) => {
    const scope = await workspaceScope(paseo, workspaceId);
    const config = await settings.read();
    if (config.status !== "ready") throw new Error(config.error);
    await observe(scope, paseo);
    return workflows.start(scope, paseo, request, config.values);
  });
  server.handle(controlRun, async ({ workspaceId, runId, action, nodeId }, { paseo }) =>
    workflows.control(await workspaceScope(paseo, workspaceId), paseo, runId, action, nodeId));
  server.handle(readJob, async ({ workspaceId, jobId, file, offset }, { paseo }) =>
    jobs.read(await workspaceScope(paseo, workspaceId), jobId, file, offset));
  server.handle(readEvidence, async ({ workspaceId, runId, nodeId, path, offset }, { paseo }) => {
    const scope = await workspaceScope(paseo, workspaceId);
    const state = (await workflows.getRun(scope, runId))?.nodes.find((node) => node.id === nodeId);
    if (!state?.evidence.includes(path)) throw new Error("该文件未登记为当前节点的证据。");
    const file = await open(resolve(scope.cwd, await evidencePath(scope.cwd, path)), "r");
    try {
      const buffer = Buffer.alloc(16 * 1024);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
      const content = buffer.subarray(0, bytesRead);
      const binary = content.includes(0);
      return { text: binary ? "" : content.toString("utf8"), binary, nextOffset: offset + bytesRead, size: (await file.stat()).size };
    } finally { await file.close(); }
  });
  server.handle(cancelJob, async ({ workspaceId, jobId }, { paseo }) => {
    const scope = await workspaceScope(paseo, workspaceId);
    const job = await jobs.cancel(scope, jobId);
    workflows.queuePump(scope, paseo, job.runId);
    return job;
  });
  server.handle(submitReceipt, async ({ workspaceId, jobId, receipt }, { paseo }) => {
    const scope = await workspaceScope(paseo, workspaceId);
    await observe(scope, paseo);
    const job = await jobs.submit(scope, jobId, receipt);
    workflows.queuePump(scope, paseo, job.runId);
    return job;
  });
  server.handle(importLegacy, async ({ workspaceId }, { paseo }) => {
    const result = await importLegacyWorkspace(await workspaceScope(paseo, workspaceId));
    notify(workspaceId);
    return result;
  });
  server.handle(captureKnowledge, async ({ workspaceId, entry }, { paseo }) =>
    knowledge.capture(await workspaceScope(paseo, workspaceId), entry, "panel"));
  server.handle(recallKnowledge, async ({ workspaceId, request }, { paseo }) =>
    knowledge.recall(await workspaceScope(paseo, workspaceId), request));

  return async () => {
    for (const remove of hooks) remove();
    workflows.stop();
    await jobs.stop();
  };
}
