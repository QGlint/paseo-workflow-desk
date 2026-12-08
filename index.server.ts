import { randomUUID } from "node:crypto";
import { open, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import type { PaseoApi } from "@getpaseo/client";
import { defineAgentTool, type PluginHookAgent, type PluginServerContext } from "@getpaseo/plugin/server";
import {
  cancelJob, captureKnowledge, captureSchema, controlDelivery, controlRun, createFlowDraft, graphSchema, importLegacy, nodeIdentity, nodeMetadataKey, registerBatch,
  preferences, readEvidence, readJob, recallKnowledge, recallSchema, reviewReceipt, rolesList, roleSave, roundKeySchema, runLesson, runTeam,
  saveTemplate, startRun, submitReceipt, teamOperation, workspaceState, workspaceUpdates,
} from "./shared/contracts.ts";
import { effectiveReceipt, projectJob } from "./shared/receipt-outcome.ts";
import { listRounds, reserveRound } from "./server/acceptance.ts";
import { CallbackGuard, requireCallbackHost, validateCallbackTemplate } from "./server/callback-guard.ts";
import { evidencePath } from "./server/context.ts";
import { Deliveries, modelSelection } from "./server/deliveries.ts";
import { sessionDraft } from "./server/draft.ts";
import { isAgent } from "./server/graph.ts";
import { Jobs } from "./server/jobs.ts";
import { WorkspaceKnowledge } from "./server/knowledge.ts";
import { importLegacyWorkspace } from "./server/migration.ts";
import { batchRequest, ProjectBatches } from "./server/project-batches.ts";
import { projectProfile, type ProjectProfile } from "./server/projects.ts";
import { listRoles, saveRole } from "./server/roles.ts";
import { scopeForDirectory, workspaceScope, type WorkspaceScope } from "./server/storage.ts";
import { nodeProvider, Workflows } from "./server/workflow.ts";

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
  const deliveries = new Deliveries(notify);
  const workflows = new Workflows(jobs, notify, deliveries);
  const batches = new ProjectBatches(notify, deliveries);
  const callbackGuard = new CallbackGuard();

  const observing = new Map<string, Promise<void>>();
  function observe(scope: WorkspaceScope, paseo: PaseoApi) {
    const current = observing.get(scope.directory);
    if (current) return current;
    const next = (async () => {
      await workflows.watchReceipts(scope, paseo);
      await deliveries.recover(scope);
      await deliveries.reconcile(scope, paseo);
      const runs = await workflows.listRuns(scope);
      await Promise.all(runs.map((run) => workflows.recover(scope, paseo, run.id)));
    })().finally(() => observing.delete(scope.directory));
    observing.set(scope.directory, next);
    return next;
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
  const teamTool = defineAgentTool({
    name: "wf_team",
    description: "Read actual workflow stage progress, retry counts, shared tasks, and the team inbox. Add or edit a task, or leave a message for the team or a node. These actions preserve the frozen workflow graph and do not start another turn.",
    input: z.object({ runId: z.string().uuid().optional(), operation: teamOperation, taskOffset: z.number().int().min(0).max(250).default(0) }),
    execute: async ({ runId, operation, taskOffset }, { agent, paseo }) => {
      const identity = nodeIdentity.safeParse(agent.metadata[nodeMetadataKey]);
      const scope = await workspaceScope(paseo, agent.workspaceId ?? "");
      const id = identity.success ? identity.data.runId : runId;
      if (!id) throw new Error("请提供运行 ID。");
      const run = await workflows.getRun(scope, id);
      if (!run || (!identity.success && run.parentId !== agent.id)) throw new Error("当前会话没有这个运行。");
      const team = await workflows.team(scope, id, operation, identity.success ? agent : undefined);
      const taskEnd = taskOffset + 30;
      return { structuredContent: { tasks: team.tasks.slice(taskOffset, taskEnd).map((task) => ({ ...task, detail: task.detail.slice(0, 500) })),
        nextTaskOffset: taskEnd < team.tasks.length ? taskEnd : null,
        messages: team.messages.slice(-12),
        stageProgress: run.nodes.map((node) => ({ id: node.id, status: node.status, attempts: node.attempts.length,
          retriesUsed: Math.max(0, node.attempts.length - 1),
          retryLimit: run.template.graph.nodes.find(({ id }) => id === node.id)?.data.retryLimit, issue: node.issue })) } };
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
    if (!project.profile.callbackOnly) batches.observe(project.scope, paseo);
    return project;
  }

  async function dispatchContext(agent: PluginHookAgent, paseo: PaseoApi) {
    if (!agent.workspaceId || agent.metadata[nodeMetadataKey] !== undefined) throw new Error("请在工作区主会话中使用流程派发工具。");
    const scope = await workspaceScope(paseo, agent.workspaceId);
    return { scope, profile: await projectProfile(scope.cwd) };
  }

  const runRequest = startRun.input.omit({ workspaceId: true, parentId: true }).extend({ runId: z.string().uuid().optional() });
  const batchToolInput = batchRequest.partial().extend({ roundKey: roundKeySchema.optional(), artifact: z.string().max(512).optional() });

  function roundScope(round: { workspaceId: string; cwd: string }) {
    return scopeForDirectory(round.workspaceId, round.cwd);
  }

  async function relatedRounds(scope: WorkspaceScope, profile: ProjectProfile | null) {
    return profile?.acceptance ? listRounds(scope, profile) : [];
  }

  async function registerExternal(scope: WorkspaceScope, paseo: PaseoApi, profile: ProjectProfile, recipient: string, input: z.output<typeof batchRequest>) {
    if (!profile.reports || profile.callbackOnly) throw new Error("当前项目未启用独立外部批次登记。");
    const agent = (await paseo.agents.ref(recipient).refresh())?.agent;
    if (!agent || agent.workspaceId !== scope.id || agent.archivedAt || agent.metadata?.[nodeMetadataKey]) {
      throw new Error("请选择该工作区内的接收会话。");
    }
    const batch = await batches.create(scope, recipient, profile.fingerprint, profile.reports, input,
      { projectRoot: profile.root, model: modelSelection(agent) });
    batches.observe(batch.ownerScope ?? scope, paseo);
    return batch;
  }

  async function startInWorkspace(scope: WorkspaceScope, paseo: PaseoApi, options: z.infer<typeof runRequest> & { parentId: string | null; completionCallback?: true }) {
    const config = await settings.read();
    if (config.status !== "ready") throw new Error(config.error);
    const { profile, issue } = await readProject(scope.cwd);
    if (issue) throw new Error(issue);
    const template = profile?.templates.find(({ id }) => id === options.templateId);
    if (profile?.callbackOnly) {
      const selected = template ?? (await workflows.listTemplates(scope)).find(({ id }) => id === options.templateId);
      if (!selected || selected.revision !== options.revision) throw new Error("模板版本已经变化。");
      if (!options.parentId) throw new Error("强制回调须选定接收会话。");
      const agent = (await paseo.agents.ref(options.parentId).refresh())?.agent;
      if (!agent || agent.archivedAt || agent.workspaceId !== scope.id || agent.metadata?.[nodeMetadataKey]) {
        throw new Error("请选择当前工作区的主会话接收回调。");
      }
      await validateCallbackTemplate(scope, profile, selected);
      const workers = selected.graph.nodes.filter(isAgent);
      if (workers.length) {
        await requireCallbackHost(scope);
        await Promise.all([...new Set(workers.map((node) => nodeProvider(node, "")))].map((provider) =>
          callbackGuard.providerAllowed(paseo, provider)));
      }
    }
    if (profile && template && profile.acceptance?.templateId === template.id) {
      if (options.revision !== template.revision) throw new Error("受管模板版本已经变化。");
      if (!options.parentId && template.graph.nodes.some(isAgent)) throw new Error("启动包含执行代理的流程前，请选择派发父代理。");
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

  const dispatchTools = [
    teamTool,
    defineAgentTool({
      name: "wf_plan_workflow",
      description: "Save a draft for user review after discussing a plan and reading wf_planning_context. Pass a graph with id, name, nodes [{id,kind,data:{label}}] and lines [{id,source,target,sourceHandle:'flow-out',targetHandle:'flow-in'}]. Use start, agent, external, approval or end as appropriate. Node data may set prompt, role {id,revision}, provider, model, teamId, reuseFrom and retryLimit. The graph may include teams [{id,name,parentId?}] and teamTasks [{title,detail,nodeId?}]. Return the draft ID and leave execution to the user.",
      input: z.object({ graph: z.record(z.string(), z.unknown()).optional(), graphJson: z.string().max(500_000).optional() }),
      execute: async ({ graph, graphJson }, { agent, paseo }) => {
        const { scope } = await dispatchContext(agent, paseo);
        const design = graphSchema.parse(graph ?? (graphJson ? JSON.parse(graphJson) : undefined));
        const draft = await workflows.writeTemplate(scope, { ...design, source: { agentId: agent.id } }, undefined, undefined, true);
        return { structuredContent: { id: draft.id, name: draft.graph.name, revision: draft.revision, draft: true } };
      },
    }),
    defineAgentTool({
      name: "wf_planning_context",
      description: "Find reusable role revisions and lessons from prior workflow runs. Read before proposing a new workflow.",
      input: z.object({ query: z.string().max(1000).optional() }),
      execute: async ({ query }, { agent, paseo }) => {
        const { scope } = await dispatchContext(agent, paseo);
        const [roles, matches] = await Promise.all([listRoles(scope),
          knowledge.recall(scope, { action: "recall", query, kind: "error_lesson", limit: 8 })]);
        const recalled = query && !matches.hits?.length
          ? await knowledge.recall(scope, { action: "recall", kind: "error_lesson", limit: 4 }) : matches;
        const ids = recalled.hits?.map(({ id }) => id) ?? [];
        const lessons = ids.length ? (await knowledge.recall(scope, { action: "read", ids })).entries : [];
        return { structuredContent: { roles: roles.map(({ instructions, ...role }) => ({ ...role, summary: instructions.slice(0, 300) })),
          lessons: lessons?.map(({ id, problem, rootCause, resolution }) => ({ id, problem: problem?.slice(0, 300),
            rootCause: rootCause?.slice(0, 400), resolution: typeof resolution === "string" ? resolution.slice(0, 600) : undefined })) } };
      },
    }),
    defineAgentTool({
      name: "wf_control_workflow",
      description: "Pause, resume, or retry a node in a workflow dispatched by this chat, as explicitly requested by the user. Managed acceptance and approvals are controlled from the workbench.",
      input: z.object({ runId: z.string().uuid(), action: z.enum(["pause", "resume", "retry"]), nodeId: z.string().min(1).max(160).optional() }),
      execute: async ({ runId, action, nodeId }, { agent, paseo }) => {
        const { scope } = await dispatchContext(agent, paseo);
        const current = await workflows.getRun(scope, runId);
        if (!current || current.parentId !== agent.id || current.acceptance || current.callbackOnly) throw new Error("请在会话管理中控制此运行。");
        const run = await workflows.control(scope, paseo, runId, action, nodeId);
        return { structuredContent: { id: run.id, status: run.status } };
      },
    }),
    defineAgentTool({
      name: "wf_project_templates",
      description: "List the current project's and workspace's versioned Workflow Desk templates without opening the workbench.",
      input: z.object({}),
      execute: async (_input, { agent, paseo }) => {
        const { scope, profile } = await dispatchContext(agent, paseo);
        const templates = [...(profile?.templates ?? []), ...(await workflows.listTemplates(scope))];
        return { structuredContent: { project: profile?.name, templates: templates.map(({ id, revision, graph, draft }) => ({
          id, revision, name: graph.name, draft: Boolean(draft), stages: graph.nodes.map(({ data }) => data.label),
          managed: id === profile?.acceptance?.templateId, requiresArtifact: id === profile?.acceptance?.templateId && profile.acceptance.requiresArtifact,
          requiresApproval: graph.nodes.some(({ kind }) => kind === "approval" || kind === "pause"),
        })) } };
      },
    }),
    defineAgentTool({
      name: "wf_start_template",
      description: "Dispatch the requested template and return immediately. After dispatch, report the run ID and finish this turn. Workflow Desk advances its nodes and sends the outcome. Never wait for it in a shell or poll for its receipt. Supply the stable roundKey and declared artifact for managed templates, or reuse the same runId on retry for other templates.",
      input: runRequest,
      execute: async (input, { agent, paseo }) => {
        const { scope } = await dispatchContext(agent, paseo);
        const run = await startInWorkspace(scope, paseo, { ...input, parentId: agent.id, completionCallback: true });
        return { structuredContent: { id: run.id, name: run.template.graph.name, status: run.status,
          callbackRecipient: run.parentId, callbackStatus: run.notifications.round ?? "pending", nextAction: "end_turn",
          handoff: "Report the run ID and end the turn. Let the callback trigger your next action. Do not watch receipt files, start a shell waiter, or poll." } };
      },
    }),
    defineAgentTool({
      name: "wf_run_status",
      description: "Inspect a workflow that belongs to this chat, including pending approvals, evidence and external receipt destinations.",
      input: z.object({ runId: z.string().uuid() }),
      execute: async ({ runId }, { agent, paseo }) => {
        const { scope, profile } = await dispatchContext(agent, paseo);
        const round = (await relatedRounds(scope, profile)).find((record) => record.id === runId);
        const target = round ? roundScope(round) : scope;
        const run = await workflows.getRun(target, runId);
        if (!run || ((!round || run.callbackOnly) && run.parentId !== agent.id)) throw new Error("当前会话没有这个运行。");
        const callbacks = (await deliveries.list(target)).filter(({ source, sourceId, recipient }) =>
          source === "run" && sourceId === run.id && (recipient === agent.id || run.parentId === agent.id))
          .map(({ decision, recipient, status, issue, turnId }) => ({ decision, recipient, status, issue, turnId }));
        if (run.callbackOnly) return { structuredContent: { id: run.id, status: run.status, roundKey: run.acceptance?.key,
          callbackRecipient: callbacks.find(({ decision }) => decision === "round")?.recipient ?? run.parentId,
          callbackStatus: callbacks.find(({ decision }) => decision === "round")?.status ?? run.notifications.round ?? "pending",
          callbacks } };
        const work = await jobs.list(target);
        return { structuredContent: {
          id: run.id, status: run.status, context: run.context, roundKey: run.acceptance?.key, callbacks,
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
  ];
  const projectTools = [
    ...dispatchTools,
    defineAgentTool({
      name: "wf_run_approval",
      description: "Record an explicit human approval or rejection for a node in this chat's workflow. Never infer a decision.",
      input: z.object({ runId: z.string().uuid(), nodeId: z.string().min(1).max(160), action: z.enum(["approve", "reject"]) }),
      execute: async ({ runId, nodeId, action }, { agent, paseo }) => {
        const { scope, profile } = await requireProject(agent, paseo);
        const current = await workflows.getRun(scope, runId);
        if (!current || current.parentId !== agent.id) throw new Error("当前会话没有这个运行。");
        if (profile.callbackOnly || current.acceptance || current.callbackOnly) throw new Error("此审批需要用户在工作流台的画板上直接确认。");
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
        if (profile.callbackOnly || !profile.reports || agent.metadata[nodeMetadataKey]) throw new Error("当前项目会话未启用独立作业轮次。");
        if (profile.acceptance) {
          if (input.configuration !== undefined || input.members !== undefined) throw new Error("受管模式的配置与成员由项目模板固定。");
          const template = profile.templates.find(({ id }) => id === profile.acceptance?.templateId)!;
          const run = await startInWorkspace(scope, paseo, { templateId: template.id, revision: template.revision,
            roundKey: input.roundKey, artifact: input.artifact, inputs: input.inputs, parentId: agent.id });
          return { structuredContent: { roundId: run.id, name: run.template.graph.name, status: run.status } };
        }
        const batch = await registerExternal(scope, paseo, profile, agent.id, batchRequest.parse(input));
        if (batch.recipient !== agent.id) return { structuredContent: { batchId: batch.batchId, recipient: batch.recipient, status: batch.status, reused: true } };
        return { structuredContent: { ...batch, manifestFile: join(dirname(batch.summaryFile), "paseo-batch.json") } };
      },
    }),
    defineAgentTool({
      name: "wf_register_external_batch",
      description: "Register a frozen decision and member list for a trusted external supervisor. Publish receipts to the manifest paths. Workflow Desk sends the only aggregate callback.",
      input: registerBatch.input.shape.batch,
      execute: async (input, { agent, paseo }) => {
        const { scope, profile } = await requireProject(agent, paseo);
        const batch = await registerExternal(scope, paseo, profile, agent.id, input);
        return { structuredContent: { batchId: batch.batchId, recipient: batch.recipient, status: batch.status,
          manifestFile: batch.recipient === agent.id ? join(dirname(batch.summaryFile), "paseo-batch.json") : undefined } };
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
      const metadata = request.metadata?.[nodeMetadataKey];
      if (metadata === undefined) return;
      const identity = nodeIdentity.parse(metadata);
      if (request.workspaceId !== identity.workspaceId) throw new Error("执行代理的工作区与派发记录不匹配。");
      const scope = await workspaceScope(paseo, identity.workspaceId);
      if ((await workflows.getRun(scope, identity.runId))?.callbackOnly) {
        return { ...request, config: { ...request.config, mcpServers: {}, toolPolicy: undefined } };
      }
    }),
    server.addHook("agent.open.before", async ({ request }, { paseo }) => {
      const identity = request.metadata[nodeMetadataKey];
      if (!request.workspaceId) {
        if (identity !== undefined) throw new Error("执行代理缺少工作区。");
        return;
      }
      if (identity === undefined && request.purpose === "history") return;
      const scope = await workspaceScope(paseo, request.workspaceId);
      if (identity === undefined) {
        const { profile } = await readProject(scope.cwd);
        if (!profile) {
          void observe(scope, paseo).catch((error) => console.error("workflow-desk: could not resume delegated workflows", error));
          return { ...request, tools: [...request.tools, ...dispatchTools], appendSystemPrompt: [
            ...(request.appendSystemPrompt ?? []),
            "When asked to design a workflow, discuss the plan, consult wf_planning_context and save a draft with wf_plan_workflow. Start an approved workflow only on user request, then report the run ID and end the turn.",
          ] };
        }
        void observe(scope, paseo).catch((error) => console.error("workflow-desk: could not resume delegated workflows", error));
        let prompt: string;
        if (profile.callbackOnly) {
          prompt = "When the user requests a project workflow, use wf_project_templates and wf_start_template to delegate the complete run. End your turn after reporting the run ID. Workflow Desk owns subsequent dispatch and sends the outcome to the registered chat.";
        } else {
          batches.observe(scope, paseo);
          prompt = profile.acceptance
            ? "Start managed acceptance only on user request. Supply the stable round ID and declared artifact. Workflow Desk owns scheduled stages, the board owns human approvals, and the registered chat receives the final summary."
            : "Start workflows only on user request. For a complete template run use wf_start_template, report the run ID and wait for its outcome.";
          if (profile.reports) prompt += " For independent jobs using a trusted supervisor, register the complete member list for the frozen decision with wf_register_external_batch before launching any member. Have the supervisor publish receipts to the manifest and wait for the aggregate callback after dispatch.";
        }
        return { ...request, env: { ...request.env, WORKFLOW_DESK_PROJECT_ROOT: profile.root },
          tools: [...request.tools, ...(profile.callbackOnly ? dispatchTools : projectTools)], appendSystemPrompt: [
            ...(request.appendSystemPrompt ?? []),
            `Workflow Desk project policy, version fingerprint ${profile.fingerprint}.\n${profile.instructions}`, prompt,
          ] };
      }
      const context = await workflows.resolveAttempt(scope, { ...request, id: request.agentId }, true);
      if (!context || await realpath(request.cwd) !== scope.cwd) throw new Error("执行代理与已登记的节点尝试不匹配。");
      const role = context.node.data.systemPrompt?.trim();
      const instructions = context.run.template.graph.instructions?.trim();
      if (context.run.callbackOnly) {
        const profile = await projectProfile(scope.cwd);
        if (!profile?.callbackOnly || profile.fingerprint !== context.run.callbackOnly) {
          throw new Error("执行代理须使用派发时固定的隔离策略。");
        }
        await requireCallbackHost(scope);
        const flavor = await callbackGuard.providerAllowed(paseo, request.provider);
        const wrap = await callbackGuard.wrap(scope, profile, flavor);
        return { ...request, wrap, tools: [], mcpServers: {}, appendSystemPrompt: [
          ...(request.appendSystemPrompt ?? []),
          "Workflow Desk owns dispatch and progress. Complete only the assigned workflow node and return its result. Use the provided upstream summaries and the read-only workspace.",
          ...(instructions ? [instructions] : []),
          ...(role ? [role] : []),
        ] };
      }
      if (request.purpose === "history" || !["dispatching", "running"].includes(context.state.status)
        || context.state.attempts.at(-1)?.number !== context.attempt.number) return;
      return { ...request, appendSystemPrompt: [
        ...(request.appendSystemPrompt ?? []),
        "Workflow Desk records task and gate outcomes from structured responses. Report only verified conclusions and reference evidence by its exact workspace-relative path. Keep command output and full reports in files. Managed job completion is delivered by event, so do not poll logs.",
        "Use workspace knowledge when you need a relevant verified precedent. Capture only verified results.",
        ...(instructions ? [instructions] : []),
        ...(role ? [role] : []),
      ],
        tools: [...request.tools, recallTool, captureTool, teamTool] };
    }),
    server.addHook("agent.turn.before", async ({ agent, turnId }, { paseo }) => {
      if (turnId && agent.workspaceId) {
        const scope = scopeForDirectory(agent.workspaceId, await realpath(agent.cwd));
        void deliveries.recordTurn(scope, paseo, agent.id, turnId).catch((error) => console.error("workflow-desk: could not record callback turn", error));
      }
      const identity = nodeIdentity.safeParse(agent.metadata[nodeMetadataKey]);
      if (!identity.success || identity.data.workspaceId !== agent.workspaceId) return;
      const scope = scopeForDirectory(identity.data.workspaceId, await realpath(agent.cwd));
      await workflows.turnStarted(scope, identity.data, agent.id, turnId);
    }),
    server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
      if (turnId && agent.workspaceId) {
        const scope = scopeForDirectory(agent.workspaceId, await realpath(agent.cwd));
        void deliveries.recordTurn(scope, paseo, agent.id, turnId, outcome.kind).catch((error) => console.error("workflow-desk: could not record callback outcome", error));
      }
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
    const [templates, runs, work, chatBatches, outbox, agents, { profile, issue }] = await Promise.all([
      workflows.listTemplates(scope), workflows.listRuns(scope), jobs.list(scope), batches.list(scope), deliveries.list(scope), paseo.agents.list(), readProject(scope.cwd),
    ]);
    if (profile?.reports) batches.observe(scope, paseo);
    if (profile?.acceptance) projectObservers.get(profile.root)?.workspaces.add(scope.id);
    const related = (await relatedRounds(scope, profile)).filter((round) => round.workspaceId !== workspaceId);
    const otherWorkspaces = new Map<string, { scope: WorkspaceScope; runIds: Set<string> }>();
    for (const round of related) {
      const original = roundScope(round);
      if (profile) projectObservers.get(profile.root)?.workspaces.add(original.id);
      const group = otherWorkspaces.get(original.directory) ?? { scope: original, runIds: new Set() };
      group.runIds.add(round.id);
      otherWorkspaces.set(original.directory, group);
    }
    await Promise.all([...otherWorkspaces.values()].map(async ({ scope: original, runIds }) => {
      await deliveries.recover(original);
      const owned = await Promise.all([...runIds].map(async (id) => {
        await workflows.recover(original, paseo, id);
        return workflows.getRun(original, id);
      }));
      const [otherJobs, otherDeliveries] = await Promise.all([jobs.list(original), deliveries.list(original)]);
      runs.push(...owned.filter((run) => run !== null));
      work.push(...otherJobs.filter(({ runId }) => runIds.has(runId)));
      outbox.push(...otherDeliveries.filter(({ source, sourceId }) => source === "run" && runIds.has(sourceId)));
    }));
    const runsById = new Map(runs.map((run) => [run.id, run]));
    return {
      projectTemplates: profile?.templates ?? [],
      projectIssue: issue,
      acceptanceTemplate: profile?.acceptance?.templateId,
      callbackOnly: Boolean(profile?.callbackOnly),
      requiresArtifact: profile?.acceptance?.requiresArtifact,
      templates: templates.sort((a, b) => a.graph.name.localeCompare(b.graph.name)),
      runs: runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(({ team, ...run }) => run),
      jobs: work.map((job) => projectJob(job, runsById.get(job.runId))).sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
      batches: chatBatches,
      deliveries: outbox.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      externalRegistration: Boolean(profile?.reports && !profile.callbackOnly),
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
  server.handle(createFlowDraft, async ({ workspaceId, agentId }, { paseo }) => {
    const scope = await workspaceScope(paseo, workspaceId);
    return workflows.writeTemplate(scope, await sessionDraft(scope, paseo, agentId, await workflows.listRuns(scope)), undefined, undefined, true);
  });
  server.handle(rolesList, async ({ workspaceId }, { paseo }) => listRoles(await workspaceScope(paseo, workspaceId)));
  server.handle(roleSave, async ({ workspaceId, role, roleId, revision }, { paseo }) =>
    saveRole(await workspaceScope(paseo, workspaceId), role, roleId, revision));
  server.handle(runTeam, async ({ workspaceId, runId, operation }, { paseo }) =>
    workflows.team(await workspaceScope(paseo, workspaceId), runId, operation));
  server.handle(runLesson, async ({ workspaceId, runId, ...lesson }, { paseo }) => {
    const scope = await workspaceScope(paseo, workspaceId);
    const run = await workflows.getRun(scope, runId);
    if (!run) throw new Error("当前工作区没有该运行。");
    const evidence = run.nodes.flatMap((node) => node.evidence).slice(0, 12);
    return knowledge.capture(scope, { kind: "error_lesson", ...lesson,
      context: JSON.stringify({ runId, template: run.template.graph.name, revision: run.context?.revision, evidence }).slice(0, 4000) }, `run:${runId}`);
  });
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
  server.handle(controlDelivery, async ({ workspaceId, deliveryId, action, targetAgentId }, { paseo }) =>
    deliveries.control(await workspaceScope(paseo, workspaceId), paseo, deliveryId, action, targetAgentId));
  server.handle(registerBatch, async ({ workspaceId, recipient, batch }, { paseo }) => {
    const scope = await workspaceScope(paseo, workspaceId);
    const profile = await projectProfile(scope.cwd);
    if (!profile) throw new Error("项目未配置外部批次。");
    const registered = await registerExternal(scope, paseo, profile, recipient, batch);
    return { batchId: registered.batchId, workspaceId: registered.ownerScope?.id ?? scope.id, recipient: registered.recipient,
      manifestFile: join(dirname(registered.summaryFile), "paseo-batch.json") };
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
