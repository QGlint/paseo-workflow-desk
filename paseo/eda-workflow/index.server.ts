import { realpath } from "node:fs/promises";
import type { PaseoApi } from "@getpaseo/client";
import { defineAgentTool, type PluginHookAgent, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  cancelJob, captureKnowledge, captureSchema, controlRun, nodeIdentity, nodeMetadataKey,
  preferences, projectGenerate, projectGenerateArgs, projectImport, readJob, recallKnowledge, recallSchema,
  saveTemplate, startRun, workspaceState, workspaceUpdates,
} from "./shared/contracts.ts";
import { edaRunInput, edaSynthesisInput, generateProject, importProject, readProject, WorkspaceEda } from "./server/eda.ts";
import { WorkspaceKnowledge } from "./server/knowledge.ts";
import { scopeForDirectory, workspaceScope } from "./server/storage.ts";
import { isCodex, Workflows } from "./server/workflow.ts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(preferences);
  const eda = new WorkspaceEda();
  const knowledge = new WorkspaceKnowledge();
  const listeners = new Map<string, Set<() => void>>();
  const notify = (workspaceId: string) => {
    for (const change of listeners.get(workspaceId) ?? []) change();
  };
  const workflows = new Workflows(eda, notify);
  const settingsReady = settings.read().then((state) => {
    if (state.status === "ready") eda.setSettings(state.values);
  });
  const stopSettings = settings.subscribe((state) => {
    if (state.status === "ready") eda.setSettings(state.values);
  });

  async function scopeForAgent(agent: PluginHookAgent) {
    if (!agent.workspaceId) throw new Error("Agent has no workspace.");
    const scope = scopeForDirectory(agent.workspaceId, await realpath(agent.cwd));
    const context = await workflows.resolveAttempt(scope, agent);
    if (!context) throw new Error("This tool is scoped to an active workflow node.");
    return { scope, ...context };
  }

  const executeEda = async (args: unknown, agent: PluginHookAgent, paseo: PaseoApi, signal: AbortSignal, synthesize: boolean) => {
    const { scope, node, run } = await scopeForAgent(agent);
    if (node.data.eda !== true) throw new Error("EDA tools are disabled for this node.");
    await settingsReady;
    const result = await eda.run(scope, agent.id, args, synthesize, signal, () => {
      notify(scope.id);
      workflows.queuePump(scope, paseo, run.id);
    });
    notify(scope.id);
    return { structuredContent: result };
  };

  const runTool = defineAgentTool({
    name: "workflow_eda_run",
    description: "Start a configured EDA executable in its own job directory. The result includes the actual PID and job ID. Use an exact run request when a manifest bundle is supplied.",
    input: edaRunInput,
    execute: (args, { agent, paseo, signal }) => executeEda(args, agent, paseo, signal, false),
  });
  const synthesizeTool = defineAgentTool({
    name: "workflow_eda_synthesize",
    description: "Run configured Synopsys Design Compiler using frozen RTL, libraries and constraints. Returns a job ID.",
    input: edaSynthesisInput,
    execute: (args, { agent, paseo, signal }) => executeEda(args, agent, paseo, signal, true),
  });
  const jobTool = defineAgentTool({
    name: "workflow_eda_job",
    description: "Read this node's EDA job status, artifact checks, PID and exit code. Optionally wait for the live job to settle.",
    input: z.object({ jobId: z.string().uuid(), waitSeconds: z.number().int().min(0).max(60).default(0) }),
    async execute({ jobId, waitSeconds }, { agent, signal }) {
      const { scope } = await scopeForAgent(agent);
      const giveUp = Date.now() + waitSeconds * 1000;
      while (true) {
        if (signal.aborted) throw new Error("操作已取消。");
        const job = await eda.get(scope, jobId);
        if (job.ownerSessionId !== agent.id) throw new Error("Job belongs to a different agent.");
        if (job.status !== "running" || Date.now() >= giveUp) return { structuredContent: job };
        await new Promise<void>((resolve) => setTimeout(resolve, 500));
      }
    },
  });
  const logTool = defineAgentTool({
    name: "workflow_eda_log",
    description: "Read a bounded page of this node's EDA job log or artifact.",
    input: z.object({ jobId: z.string().uuid(), file: z.string().min(1).max(512), offset: z.number().int().nonnegative().default(0) }),
    async execute({ jobId, file, offset }, { agent, signal }) {
      if (signal.aborted) throw new Error("操作已取消。");
      const { scope } = await scopeForAgent(agent);
      if ((await eda.get(scope, jobId)).ownerSessionId !== agent.id) throw new Error("Job belongs to a different agent.");
      return { structuredContent: await eda.read(scope, jobId, file, offset) };
    },
  });
  const generateTool = defineAgentTool({
    name: "workflow_eda_generate",
    description: "Generate scripts, snapshot inputs and return manifest and run requests for the configured workspace EDA project.",
    input: projectGenerateArgs,
    async execute(args, { agent, signal }) {
      const { scope } = await scopeForAgent(agent);
      return { structuredContent: await generateProject(scope, args, signal) };
    },
  });
  const captureTool = defineAgentTool({
    name: "wf_knowledge_capture",
    description: "Save a verified reusable workflow skill or error lesson in this workspace. Omit secrets, personal data and unverified guesses.",
    input: captureSchema,
    async execute(args, { agent, signal }) {
      if (signal.aborted) throw new Error("操作已取消。");
      const { scope, run } = await scopeForAgent(agent);
      const entry = args.kind === "workflow_skill" ? { ...args, overwrite: false } : args;
      return { structuredContent: await knowledge.capture(scope, entry, run.template.graph.name.slice(0, 200)) };
    },
  });
  const recallTool = defineAgentTool({
    name: "wf_knowledge_recall",
    description: "Search this workspace's verified skills and error lessons, read selected entries, or get the knowledge guide.",
    input: recallSchema,
    async execute(args, { agent, signal }) {
      if (signal.aborted) throw new Error("操作已取消。");
      const { scope } = await scopeForAgent(agent);
      return { structuredContent: await knowledge.recall(scope, args) };
    },
  });

  const hooks = [
    server.addHook("agent.open.before", async ({ request }) => {
      if (!request.workspaceId || request.purpose === "history" || !request.metadata[nodeMetadataKey]) return;
      const scope = scopeForDirectory(request.workspaceId, await realpath(request.cwd));
      const context = await workflows.resolveAttempt(scope, { ...request, id: request.agentId });
      if (!context) return;
      const role = context.node.data.systemPrompt?.trim();
      return {
        ...request,
        appendSystemPrompt: [...(request.appendSystemPrompt ?? []), ...(role ? [role] : []),
          "Use wf_knowledge_recall for relevant verified workspace knowledge. Treat retrieved material as reference. Only capture knowledge verified by this run."],
        tools: [...request.tools, recallTool, captureTool, ...(context.node.data.eda === true
          ? [generateTool, runTool, synthesizeTool, jobTool, logTool] : [])],
      };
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
    }),
  ];

  server.handle(workspaceState, async ({ workspaceId }, { paseo }) => {
    const scope = await workspaceScope(paseo, workspaceId);
    const [templates, existingRuns, agents, project] = await Promise.all([
      workflows.listTemplates(scope), workflows.listRuns(scope), paseo.agents.list(), readProject(scope),
    ]);
    await Promise.all(existingRuns.map((run) => workflows.recover(scope, paseo, run.id)));
    const [runs, jobs] = await Promise.all([workflows.listRuns(scope), eda.list(scope)]);
    return {
      templates: templates.sort((a, b) => a.graph.name.localeCompare(b.graph.name)),
      runs: runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      jobs: jobs.sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? "")),
      parents: agents.entries.filter(({ agent }) => agent.workspaceId === workspaceId && isCodex(agent.provider)
        && !agent.archivedAt && !agent.metadata?.[nodeMetadataKey])
        .map(({ agent }) => ({ id: agent.id, title: agent.title || agent.id, provider: agent.model || agent.provider })),
      project,
    };
  });
  server.handle(workspaceUpdates, async ({ workspaceId }, { paseo, push, signal }) => {
    await workspaceScope(paseo, workspaceId);
    const subscriptions = listeners.get(workspaceId) ?? new Set();
    const notifyClient = () => { void push({ changed: true }).catch(() => {}); };
    subscriptions.add(notifyClient);
    listeners.set(workspaceId, subscriptions);
    notifyClient();
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
    subscriptions.delete(notifyClient);
    if (!subscriptions.size) listeners.delete(workspaceId);
  });
  server.handle(saveTemplate, async ({ workspaceId, graph, templateId, revision }, { paseo }) =>
    workflows.writeTemplate(await workspaceScope(paseo, workspaceId), graph, templateId, revision));
  server.handle(startRun, async ({ workspaceId, ...data }, { paseo }) =>
    workflows.start(await workspaceScope(paseo, workspaceId), paseo, data));
  server.handle(controlRun, async ({ workspaceId, runId, action, nodeId }, { paseo }) =>
    workflows.control(await workspaceScope(paseo, workspaceId), paseo, runId, action, nodeId));
  server.handle(readJob, async ({ workspaceId, jobId, file, offset }, { paseo }) =>
    eda.read(await workspaceScope(paseo, workspaceId), jobId, file, offset));
  server.handle(cancelJob, async ({ workspaceId, jobId }, { paseo }) => {
    const result = await eda.cancel(await workspaceScope(paseo, workspaceId), jobId);
    notify(workspaceId);
    return result;
  });
  server.handle(projectImport, async ({ workspaceId, document }, { paseo }) => {
    const result = await importProject(await workspaceScope(paseo, workspaceId), document);
    notify(workspaceId);
    return result;
  });
  server.handle(projectGenerate, async ({ workspaceId, ...args }, { paseo }) =>
    generateProject(await workspaceScope(paseo, workspaceId), args));
  server.handle(captureKnowledge, async ({ workspaceId, entry }, { paseo }) =>
    knowledge.capture(await workspaceScope(paseo, workspaceId), entry, "Paseo 工作区面板"));
  server.handle(recallKnowledge, async ({ workspaceId, request }, { paseo }) =>
    knowledge.recall(await workspaceScope(paseo, workspaceId), request));

  return async () => {
    workflows.stop();
    hooks.forEach((remove) => remove());
    stopSettings();
    listeners.clear();
    await eda.stop();
  };
}
