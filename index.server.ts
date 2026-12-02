import { randomUUID } from "node:crypto";
import { open, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import type { PaseoApi } from "@getpaseo/client";
import { defineAgentTool, type PluginHookAgent, type PluginServerContext } from "@getpaseo/plugin/server";
import {
  cancelJob, captureKnowledge, captureSchema, controlRun, importLegacy, nodeIdentity, nodeMetadataKey,
  preferences, readEvidence, readJob, recallKnowledge, recallSchema, reviewReceipt, roundKeySchema, saveTemplate, startRun, submitReceipt, workspaceState, workspaceUpdates,
} from "./shared/contracts.ts";
import { effectiveReceipt, projectJob } from "./shared/receipt-outcome.ts";
import { listRounds, reserveRound } from "./server/acceptance.ts";
import { CallbackGuard, requireCallbackHost, validateCallbackTemplate } from "./server/callback-guard.ts";
import { evidencePath } from "./server/context.ts";
import { Jobs } from "./server/jobs.ts";
import { WorkspaceKnowledge } from "./server/knowledge.ts";
import { importLegacyWorkspace } from "./server/migration.ts";
import { batchRequest, ProjectBatches } from "./server/project-batches.ts";
import { projectProfile, type ProjectProfile } from "./server/projects.ts";
import { scopeForDirectory, workspaceScope, type WorkspaceScope } from "./server/storage.ts";
import { isCodex, Workflows } from "./server/workflow.ts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(preferences);
  const knowledge = new WorkspaceKnowledge();
  const subscriptions = new Map<string, Set<{ project: string | undefined; update: () => void }>>();
  const projectObservers = new Map<string, { count: number; workspaces: Set<string> }>();
  const notify = (workspaceId: string) => {
    for (const [id, listeners] of subscriptions) {
      for (const { project, update } of listeners) {
        if (id === workspaceId || (project && projectObservers.get(project)?.workspaces.has(workspaceId))) update();
      }
    }
  };
  const jobs = new Jobs((scope) => notify(scope.id));
  const workflows = new Workflows(jobs, notify);
  const batches = new ProjectBatches();
  const callbackGuard = new CallbackGuard();

  async function observe(scope: WorkspaceScope, paseo: PaseoApi) {
    await workflows.watchReceipts(scope, paseo);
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
    if (!agent.workspaceId) return null;
    const scope = await workspaceScope(paseo, agent.workspaceId);
    const profile = await projectProfile(scope.cwd);
    return profile && { scope, profile };
  }

  async function requireProject(agent: PluginHookAgent, paseo: PaseoApi) {
    const project = await projectForAgent(agent, paseo);
    if (!project) throw new Error("当前项目未启用 Workflow Desk 会话工具。");
    if (project.profile.callbackOnly) throw new Error("此项目由执行器结算并回调，请从工作流台发起或审批。");
    batches.observe(project.scope, paseo);
    return project;
  }

  const runRequest = startRun.input.omit({ workspaceId: true, parentId: true }).extend({ runId: z.string().uuid().optional() });
  const batchToolInput = batchRequest.partial().extend({ roundKey: roundKeySchema.optional(), artifact: z.string().max(512).optional() });

  function roundScope(round: { workspaceId: string; cwd: string }) {
    return scopeForDirectory(round.workspaceId, round.cwd);
  }

  async function relatedRounds(scope: WorkspaceScope, profile: ProjectProfile | null) {
    return profile?.acceptance ? listRounds(scope, profile) : [];
  }

  async function startInWorkspace(scope: WorkspaceScope, paseo: PaseoApi, options: z.infer<typeof runRequest> & { parentId: string | null }) {
    const config = await settings.read();
    if (config.status !== "ready") throw new Error(config.error);
    const { profile, issue } = await readProject(scope.cwd);
    if (issue) throw new Error(issue);
    const template = profile?.templates.find(({ id }) => id === options.templateId);
    if (profile?.callbackOnly) {
      await requireCallbackHost(scope);
      const selected = template ?? (await workflows.listTemplates(scope)).find(({ id }) => id === options.templateId);
      if (!selected || selected.revision !== options.revision) throw new Error("模板版本已经变化。");
      if (!options.parentId) throw new Error("强制回调须选定接收会话。");
      const agent = (await paseo.agents.ref(options.parentId).refresh())?.agent;
      if (!agent || agent.archivedAt || agent.workspaceId !== scope.id) throw new Error("请选择当前工作区的回调会话。");
      await callbackGuard.providerAllowed(paseo, agent.provider);
      await callbackGuard.requireLive(agent.id, agent.provider, profile.fingerprint);
      await validateCallbackTemplate(scope, profile, selected);
    }
    if (profile && template && profile.acceptance?.templateId === template.id) {
      if (options.revision !== template.revision) throw new Error("受管模板版本已经变化。");
      if (options.parentId) {
        const agent = (await paseo.agents.ref(options.parentId).refresh())?.agent;
        if (!agent || agent.archivedAt || agent.workspaceId !== scope.id) throw new Error("请选择当前工作区的回调会话。");
      }
      const round = await reserveRound(scope, profile, template, options);
      const target = roundScope(round);
      projectObservers.get(profile.root)?.workspaces.add(target.id);
      const existing = await workflows.getRun(target, round.id);
      if (existing) {
        if (existing.callbackOnly !== (profile.callbackOnly ? profile.fingerprint : undefined)) {
          throw new Error("原轮次按不同的回调策略登记。");
        }
        await observe(target, paseo);
        return (await workflows.getRun(target, round.id)) ?? existing;
      }
      await observe(target, paseo);
      return workflows.start(target, paseo, { runId: round.id, templateId: round.template.id,
        revision: round.template.revision, parentId: round.parentId, inputs: round.inputs, callbackOnly: profile.callbackOnly ? profile.fingerprint : undefined }, config.values, round.template, round);
    }
    if (options.roundKey || options.artifact) throw new Error("只有项目受管模板可以登记设计轮次和候选源包。");
    await observe(scope, paseo);
    return workflows.start(scope, paseo, { ...options, runId: options.runId ?? randomUUID(), callbackOnly: profile?.callbackOnly ? profile.fingerprint : undefined }, config.values, template);
  }

  const projectTools = [
    defineAgentTool({
      name: "wf_project_templates",
      description: "List the current project's versioned Workflow Desk templates without opening the workbench.",
      input: z.object({}),
      execute: async (_input, { agent, paseo }) => {
        const { profile } = await requireProject(agent, paseo);
        return { structuredContent: { project: profile.name, templates: profile.templates.map(({ id, revision, graph }) => ({
          id, revision, name: graph.name, stages: graph.nodes.map(({ data }) => data.label),
          managed: id === profile.acceptance?.templateId, requiresArtifact: id === profile.acceptance?.templateId && profile.acceptance.requiresArtifact,
        })) } };
      },
    }),
    defineAgentTool({
      name: "wf_start_template",
      description: "Start a requested project template. For a managed template, supply the stable design roundKey and the declared artifact. Keep roundKey unchanged on retry.",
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
        const { scope, profile } = await requireProject(agent, paseo);
        const round = (await relatedRounds(scope, profile)).find((record) => record.id === runId);
        const target = round ? roundScope(round) : scope;
        const run = await workflows.getRun(target, runId);
        if (!run || (!round && run.parentId !== agent.id)) throw new Error("当前会话没有这个运行。");
        const work = await jobs.list(target);
        return { structuredContent: {
          id: run.id, status: run.status, context: run.context, roundKey: run.acceptance?.key,
          nodes: run.nodes.map(({ id, status, issue, evidence, attempts }) => {
            const raw = work.find(({ id: jobId }) => jobId === attempts.at(-1)?.jobId);
            const job = raw && projectJob(raw, run);
            const definition = run.template.graph.nodes.find((node) => node.id === id);
            const receipt = effectiveReceipt(job);
            return { id, label: definition?.data.label, status, issue, evidence, job: job && {
              id: job.id, status: job.status, instructions: definition?.data.content,
              directory: job.directory, receiptFile: job.receiptFile, gate: receipt?.gate,
              processName: receipt?.processName, exitCode: receipt?.exitCode, signal: receipt?.signal, supervisor: receipt?.supervisor,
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
        if (current.acceptance) throw new Error("此审批需要用户在工作流台的画板上直接确认。");
        const run = await workflows.control(scope, paseo, runId, action, nodeId);
        return { structuredContent: { id: run.id, status: run.status } };
      },
    }),
    defineAgentTool({
      name: "wf_batch_create",
      description: "Register project work outside the workbench. Managed projects require a design roundKey and candidate artifact. Other projects register a standalone batch with batchId, configuration and members.",
      input: batchToolInput,
      execute: async (input, { agent, paseo }) => {
        const { scope, profile } = await requireProject(agent, paseo);
        if (!profile.reports || agent.metadata[nodeMetadataKey]) throw new Error("当前项目会话未启用作业轮次。");
        if (profile.acceptance) {
          if (input.configuration !== undefined || input.members !== undefined) throw new Error("受管模式的配置与成员由项目模板固定。");
          const template = profile.templates.find(({ id }) => id === profile.acceptance?.templateId)!;
          const run = await startInWorkspace(scope, paseo, { templateId: template.id, revision: template.revision,
            roundKey: input.roundKey, artifact: input.artifact, inputs: input.inputs, parentId: agent.id });
          return { structuredContent: { roundId: run.id, name: run.template.graph.name, status: run.status } };
        }
        const batch = await batches.create(scope, agent.id, profile.fingerprint, profile.reports, batchRequest.parse(input));
        batches.observe(scope, paseo);
        return { structuredContent: { ...batch, manifestFile: join(dirname(batch.summaryFile), "paseo-batch.json") } };
      },
    }),
    defineAgentTool({
      name: "wf_batch_status",
      description: "Read the current chat's standalone batch status and its final gate counts. Use the callback or read the summary once; do not poll.",
      input: z.object({ batchId: z.string().uuid() }),
      execute: async ({ batchId }, { agent, paseo }) => {
        const { scope, profile } = await requireProject(agent, paseo);
        const round = (await relatedRounds(scope, profile)).find(({ id }) => id === batchId);
        if (!round) return { structuredContent: await batches.status(scope, agent.id, batchId) };
        const run = await workflows.getRun(roundScope(round), batchId);
        return { structuredContent: { roundId: batchId, name: round.template.graph.name, status: run?.status ?? "registered" } };
      },
    }),
  ];

  const hooks = [
    server.addHook("agent.create.before", async ({ request }, { paseo }) => {
      if (!request.workspaceId) return;
      const scope = await workspaceScope(paseo, request.workspaceId);
      const profile = await projectProfile(scope.cwd);
      if (!profile?.callbackOnly) return;
      await requireCallbackHost(scope);
      await callbackGuard.providerAllowed(paseo, request.config.provider);
      return { ...request, config: { ...request.config, mcpServers: {}, toolPolicy: undefined } };
    }),
    server.addHook("terminal.create.before", async ({ request }, { paseo }) => {
      if (request.source !== "agent") return;
      const scope = await workspaceScope(paseo, request.workspaceId);
      if ((await projectProfile(scope.cwd))?.callbackOnly) throw new Error("强制回调项目的 Agent 不可开启宿主终端。");
    }),
    server.addHook("agent.open.before", async ({ request }, { paseo }) => {
      if (!request.workspaceId) return;
      const scope = await workspaceScope(paseo, request.workspaceId);
      const profile = await projectProfile(scope.cwd);
      const guarded = profile && { scope, profile };
      const active = (await workflows.listRuns(scope)).find((run) => run.callbackOnly && !run.notifications.round
        && ["running", "paused", "review", "canceling"].includes(run.status));
      if (active && (!profile?.callbackOnly || profile.fingerprint !== active.callbackOnly)) {
        throw new Error("运行中的强制回调流程仍持有原隔离策略。");
      }
      if (guarded?.profile.callbackOnly) {
        await requireCallbackHost(scope);
        const flavor = await callbackGuard.providerAllowed(paseo, request.provider);
        const wrap = await callbackGuard.wrap(guarded.scope, guarded.profile, request.provider, request.agentId, request.cwd, flavor, request.purpose);
        return { ...request, wrap, tools: [], mcpServers: {}, appendSystemPrompt: [
          ...(request.appendSystemPrompt ?? []),
          "This session receives Workflow Desk callbacks. The executor owns the active job and the board shows progress. Use the delivered terminal summary.",
        ] };
      }
      if (request.purpose === "history") return;
      if (!request.metadata[nodeMetadataKey]) {
        const project = guarded;
        if (!project) return;
        batches.observe(project.scope, paseo);
        return { ...request, env: { ...request.env, WORKFLOW_DESK_PROJECT_ROOT: project.profile.root },
          tools: [...request.tools, ...projectTools], appendSystemPrompt: [
          ...(request.appendSystemPrompt ?? []),
          `Workflow Desk project policy, version fingerprint ${project.profile.fingerprint}.
${project.profile.instructions}`,
          project.profile.acceptance
            ? "Start a managed acceptance only on user request. wf_batch_create and wf_start_template share the same design roundKey. Supply the explicit round ID and artifact. The host owns scheduled jobs and the board owns human approvals. Read the final summary once."
            : "Register long jobs together with wf_batch_create before launching them. Read the single completion summary once. Start the workflow only on user request.",
        ] };
      }
      const nodeScope = scopeForDirectory(request.workspaceId, await realpath(request.cwd));
      const context = await workflows.resolveAttempt(nodeScope, { ...request, id: request.agentId });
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
    server.addHook("agent.archive.after", async ({ agent }) => { callbackGuard.forget(agent.id); }),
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
    if (profile?.acceptance) projectObservers.get(profile.root)?.workspaces.add(scope.id);
    const related = (await relatedRounds(scope, profile)).filter((round) => round.workspaceId !== workspaceId);
    await Promise.all(related.map(async (round) => {
      const original = roundScope(round);
      if (profile) projectObservers.get(profile.root)?.workspaces.add(original.id);
      const run = await workflows.getRun(original, round.id);
      if (!run) return;
      await workflows.recover(original, paseo, round.id);
      runs.push((await workflows.getRun(original, round.id)) ?? run);
      work.push(...(await jobs.list(original)).filter((job) => job.runId === run.id));
    }));
    const runsById = new Map(runs.map((run) => [run.id, run]));
    return {
      projectTemplates: profile?.templates ?? [],
      projectIssue: issue,
      acceptanceTemplate: profile?.acceptance?.templateId,
      callbackOnly: Boolean(profile?.callbackOnly),
      requiresArtifact: profile?.acceptance?.requiresArtifact,
      templates: templates.sort((a, b) => a.graph.name.localeCompare(b.graph.name)),
      runs: runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      jobs: work.map((job) => projectJob(job, runsById.get(job.runId))).sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
      parents: agents.entries.map(({ agent }) => agent)
        .filter((agent) => agent.workspaceId === workspaceId && !agent.archivedAt && !agent.metadata?.[nodeMetadataKey])
        .map((agent) => ({ id: agent.id, title: agent.title || agent.id, provider: agent.provider })),
    };
  });
  server.handle(workspaceUpdates, async ({ workspaceId }, { paseo, push, signal }) => {
    const scope = await workspaceScope(paseo, workspaceId);
    const { profile } = await readProject(scope.cwd);
    await observe(scope, paseo);
    if (signal.aborted) return;
    const listeners = subscriptions.get(workspaceId) ?? new Set();
    let pushing = false;
    let dirty = false;
    const update = () => {
      dirty = true;
      if (pushing || signal.aborted) return;
      pushing = true;
      void (async () => {
        try {
          do {
            dirty = false;
            await push({ changed: true });
          } while (dirty && !signal.aborted);
        } catch { /* Subscriber disconnected. */ }
        finally { pushing = false; }
      })();
    };
    const project = profile?.acceptance ? profile.root : undefined;
    const observer = project ? projectObservers.get(project) ?? { count: 0, workspaces: new Set<string>() } : undefined;
    if (project && observer) {
      observer.count++;
      observer.workspaces.add(workspaceId);
      projectObservers.set(project, observer);
    }
    const listener = { project, update };
    listeners.add(listener);
    subscriptions.set(workspaceId, listeners);
    update();
    if (!signal.aborted) await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
    listeners.delete(listener);
    if (!listeners.size) subscriptions.delete(workspaceId);
    if (project && observer && --observer.count === 0) projectObservers.delete(project);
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
    return projectJob(job, (await workflows.getRun(scope, job.runId)) ?? undefined);
  });
  server.handle(reviewReceipt, async ({ workspaceId, jobId, receipt }, { paseo }) =>
    workflows.reviewExternal(await workspaceScope(paseo, workspaceId), jobId, receipt));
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
