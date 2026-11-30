import { open, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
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
import { batchRequest, ProjectBatches } from "./server/project-batches.ts";
import { projectProfile } from "./server/projects.ts";
import { scopeForDirectory, workspaceScope, type WorkspaceScope } from "./server/storage.ts";
import { isCodex, Workflows } from "./server/workflow.ts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(preferences);
  const knowledge = new WorkspaceKnowledge();
  const subscriptions = new Map<string, Set<() => void>>();
  const notify = (workspaceId: string) => { for (const change of subscriptions.get(workspaceId) ?? []) change(); };
  const jobs = new Jobs((scope) => notify(scope.id));
  const workflows = new Workflows(jobs, notify);
  const batches = new ProjectBatches();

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

  async function readProject(cwd: string) {
    try { return { profile: await projectProfile(cwd) }; }
    catch (error) { return { profile: null, issue: `项目配置无法读取：${String(error).slice(0, 1200)}` }; }
  }

  async function projectForAgent(agent: { workspaceId: string | null; provider: string }, paseo: PaseoApi) {
    if (!agent.workspaceId || !isCodex(agent.provider)) return null;
    const scope = await workspaceScope(paseo, agent.workspaceId);
    const profile = await projectProfile(scope.cwd);
    return profile && { scope, profile };
  }

  async function requireProject(agent: PluginHookAgent, paseo: PaseoApi) {
    const project = await projectForAgent(agent, paseo);
    if (!project) throw new Error("当前项目未启用 Workflow Desk 会话工具。");
    batches.observe(project.scope, paseo);
    return project;
  }

  const runRequest = startRun.input.omit({ workspaceId: true, parentId: true });
  async function startInWorkspace(scope: WorkspaceScope, paseo: PaseoApi, options: z.infer<typeof runRequest> & { parentId: string }) {
    const config = await settings.read();
    if (config.status !== "ready") throw new Error(config.error);
    const { profile } = await readProject(scope.cwd);
    const template = profile?.templates.find(({ id }) => id === options.templateId);
    await observe(scope, paseo);
    return workflows.start(scope, paseo, options, config.values, template);
  }

  const projectTools = [
    defineAgentTool({
      name: "wf_project_templates",
      description: "List the current project's versioned Workflow Desk templates without opening the workbench.",
      input: z.object({}),
      execute: async (_input, { agent, paseo }) => {
        const { profile } = await requireProject(agent, paseo);
        return { structuredContent: { project: profile.name, templates: profile.templates.map(({ id, revision, graph }) =>
          ({ id, revision, name: graph.name, stages: graph.nodes.map(({ data }) => data.label) })) } };
      },
    }),
    defineAgentTool({
      name: "wf_start_template",
      description: "Start a project template after the user requests it. Use the current chat as parent and reuse runId on retry.",
      input: runRequest,
      execute: async (input, { agent, paseo }) => {
        const { scope, profile } = await requireProject(agent, paseo);
        if (agent.metadata[nodeMetadataKey] || !profile.templates.some(({ id }) => id === input.templateId)) {
          throw new Error("当前会话没有可启动的项目模板。");
        }
        const run = await startInWorkspace(scope, paseo, { ...input, parentId: agent.id });
        return { structuredContent: { id: run.id, name: run.template.graph.name, status: run.status } };
      },
    }),
    defineAgentTool({
      name: "wf_run_status",
      description: "Inspect a workflow that belongs to this chat, including pending approvals, evidence and external receipt destinations.",
      input: z.object({ runId: z.string().uuid() }),
      execute: async ({ runId }, { agent, paseo }) => {
        const { scope } = await requireProject(agent, paseo);
        const run = await workflows.getRun(scope, runId);
        if (!run || run.parentId !== agent.id) throw new Error("当前会话没有这个运行。");
        const work = await jobs.list(scope);
        return { structuredContent: {
          id: run.id, status: run.status, context: run.context,
          nodes: run.nodes.map(({ id, status, issue, evidence, attempts }) => {
            const job = work.find(({ id: jobId }) => jobId === attempts.at(-1)?.jobId);
            const definition = run.template.graph.nodes.find((node) => node.id === id);
            return { id, label: definition?.data.label, status, issue, evidence, job: job && {
              id: job.id, status: job.status, instructions: definition?.data.content,
              directory: job.directory, receiptFile: job.receiptFile,
            } };
          }),
        } };
      },
    }),
    defineAgentTool({
      name: "wf_run_approval",
      description: "Record an explicit human approval or rejection for a node in this chat's workflow. Never infer a decision.",
      input: z.object({ runId: z.string().uuid(), nodeId: z.string().min(1).max(160), action: z.enum(["approve", "reject"]) }),
      execute: async ({ runId, nodeId, action }, { agent, paseo }) => {
        const { scope } = await requireProject(agent, paseo);
        const current = await workflows.getRun(scope, runId);
        if (!current || current.parentId !== agent.id) throw new Error("当前会话没有这个运行。");
        const run = await workflows.control(scope, paseo, runId, action, nodeId);
        return { structuredContent: { id: run.id, status: run.status } };
      },
    }),
    defineAgentTool({
      name: "wf_batch_create",
      description: "Register all expected jobs before launching a standalone acceptance round. Returns report directories and receipt paths. Reuse batchId on retry.",
      input: batchRequest,
      execute: async (input, { agent, paseo }) => {
        const { scope, profile } = await requireProject(agent, paseo);
        if (!profile.reports || agent.metadata[nodeMetadataKey]) throw new Error("当前项目会话未启用独立作业轮次。");
        const batch = await batches.create(scope, agent.id, profile.fingerprint, profile.reports, input);
        batches.observe(scope, paseo);
        return { structuredContent: { ...batch, manifestFile: join(dirname(batch.summaryFile), "paseo-batch.json") } };
      },
    }),
    defineAgentTool({
      name: "wf_batch_status",
      description: "Read the current chat's standalone batch status and its final gate counts. Use the callback or read the summary once; do not poll.",
      input: z.object({ batchId: z.string().uuid() }),
      execute: async ({ batchId }, { agent, paseo }) => {
        const { scope } = await requireProject(agent, paseo);
        return { structuredContent: await batches.status(scope, agent.id, batchId) };
      },
    }),
  ];

  const hooks = [
    server.addHook("agent.open.before", async ({ request }, { paseo }) => {
      if (!request.workspaceId || request.purpose === "history") return;
      if (!request.metadata[nodeMetadataKey]) {
        const project = await projectForAgent(request, paseo).catch((error) => {
          console.error("workflow-desk: invalid project profile", error);
          return null;
        });
        if (!project) return;
        batches.observe(project.scope, paseo);
        return { ...request, env: { ...request.env, WORKFLOW_DESK_PROJECT_ROOT: project.profile.root },
          tools: [...request.tools, ...projectTools], appendSystemPrompt: [
          ...(request.appendSystemPrompt ?? []),
          `Workflow Desk project policy, version fingerprint ${project.profile.fingerprint}.
${project.profile.instructions}`,
          "For ordinary chats, register long acceptance jobs together with wf_batch_create before launching them. A matching plugin callback points to one on-disk summary. Read it once, and inspect the first failed evidence only if needed. Use wf_project_templates and wf_start_template only when the user requests a complete workflow. Do not start the workflow by default.",
        ] };
      }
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
    const [templates, runs, work, agents, { profile, issue }] = await Promise.all([
      workflows.listTemplates(scope), workflows.listRuns(scope), jobs.list(scope), paseo.agents.list(), readProject(scope.cwd),
    ]);
    if (profile?.reports) batches.observe(scope, paseo);
    return {
      projectTemplates: profile?.templates ?? [],
      projectIssue: issue,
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
  server.handle(startRun, async ({ workspaceId, ...request }, { paseo }) =>
    startInWorkspace(await workspaceScope(paseo, workspaceId), paseo, request));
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
    await Promise.all([jobs.stop(), batches.stop()]);
  };
}
