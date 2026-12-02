import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { acceptanceSchema, authorizationSchema, frozenContextSchema, roundKeySchema, templateSchema,
  type GraphNode, type Run, type RunNode, type Template } from "../shared/contracts.ts";
import { evidencePath, freeze, git, sha256 } from "./context.ts";
import { decisionHash, serializeDecision } from "./decisions.ts";
import { executionGraph, flowLines } from "./graph.ts";
import { inside, type ProjectProfile } from "./projects.ts";
import { isMissing, readDocument, saveDocument, type WorkspaceScope } from "./storage.ts";
import type { Jobs } from "./jobs.ts";

const roundSchema = z.object({
  id: z.string().uuid(), workspaceId: z.string(), cwd: z.string(), parentId: z.string().nullable(),
  template: templateSchema, inputs: z.array(z.string()), context: frozenContextSchema, acceptance: acceptanceSchema,
});
type Round = z.infer<typeof roundSchema>;
export type Authorization = z.infer<typeof authorizationSchema>;

function key(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function registry(scope: WorkspaceScope, profile: ProjectProfile) {
  return join(dirname(scope.directory), "acceptance-rounds", key(profile.root));
}

export async function listRounds(scope: WorkspaceScope, profile: ProjectProfile) {
  const directory = registry(scope, profile);
  const files = await readdir(directory).catch((error) => { if (isMissing(error)) return []; throw error; });
  const rounds = await Promise.all(files.filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
    .map((name) => readDocument(join(directory, name), roundSchema)));
  return [...new Map(rounds.filter((round) => round !== null).map((round) => [round.id, round])).values()];
}

function decisionIdentity(round: Round) {
  const graph = executionGraph(round.template.graph);
  return decisionHash({
    scope: round.acceptance.definition.designScope ?? round.template.id,
    revision: round.context.revision,
    inputs: round.context.inputs,
    artifact: round.acceptance.artifact,
    runner: round.acceptance.runnerSha256,
    definition: round.acceptance.definition,
    policy: round.acceptance.policy,
    instructions: graph.instructions,
    delivery: graph.delivery,
    nodes: graph.nodes.map(({ id, kind, data }) => ({ id, kind, data })),
    lines: graph.lines.map(({ source, target, sourceHandle, targetHandle, condition }) => ({ source, target, sourceHandle, targetHandle, condition })),
  });
}

function validateDefinition(profile: NonNullable<ProjectProfile["acceptance"]>, template: Template, guarded: boolean) {
  const allowed = new Set(["start", "external", "join", "approval", "end"]);
  if (guarded) {
    allowed.add("agent");
    allowed.add("parent");
  }
  const graph = executionGraph(template.graph);
  const nodes = graph.nodes;
  const externals = nodes.filter(({ kind }) => kind === "external");
  const ids = new Set(externals.map(({ id }) => id));
  const stages = Object.entries(profile.stages);
  if (nodes.some(({ kind }) => !allowed.has(kind)) || !ids.size
    || stages.length !== ids.size || stages.some(([id]) => !ids.has(id))) {
    throw new Error("受管模板必须明确授权每个外部节点。");
  }
  const edges = flowLines(graph);
  for (const [id, stage] of stages) {
    const parents = new Set<string>();
    const queue = [id];
    for (const target of queue) {
      for (const edge of edges) {
        if (edge.target !== target || parents.has(edge.source)) continue;
        parents.add(edge.source);
        queue.push(edge.source);
      }
    }
    if (stage.prerequisites.some((node) => !ids.has(node) || !parents.has(node))
      || (stage.approval && (!parents.has(stage.approval) || !nodes.some((node) => node.id === stage.approval && node.kind === "approval")))) {
      throw new Error(`节点 ${id} 的授权与流程依赖不一致。`);
    }
    for (const path of stage.evidence) {
      if (isAbsolute(path) || !inside("/output", resolve("/output", path))) throw new Error(`无效的证据路径 ${path}`);
    }
  }
}

export async function reserveRound(scope: WorkspaceScope, profile: ProjectProfile, template: Template, options: {
  roundKey?: string; artifact?: string; inputs?: string[]; parentId: string | null;
}): Promise<Round> {
  const definition = profile.acceptance;
  if (!definition || definition.templateId !== template.id || !profile.reports) throw new Error("项目未配置此受管模板。");
  const roundKey = roundKeySchema.parse(options.roundKey);
  validateDefinition(definition, template, Boolean(profile.callbackOnly));
  if (!isAbsolute(definition.executor) || isAbsolute(definition.runner)) throw new Error("验收执行器路径无效。");
  const runner = resolve(profile.root, await evidencePath(profile.root, definition.runner));
  await realpath(definition.executor);
  if (definition.requiresArtifact && !options.artifact) throw new Error("请指定要冻结的候选综合源包。");
  if (definition.agentsCommit && await git(profile.root, ["cat-file", "-t", `${definition.agentsCommit}:AGENTS.md`]) !== "blob") {
    throw new Error("配置的公约提交中找不到 AGENTS.md，请更新项目配置。");
  }
  const marker = join(registry(scope, profile), `${key(roundKey)}.json`);
  const artifact = options.artifact ? await evidencePath(scope.cwd, options.artifact) : "";
  const inputs = [...new Set(await Promise.all([...(options.inputs ?? []), ...(artifact ? [artifact] : [])]
    .map((path) => evidencePath(scope.cwd, path))))].sort();
  const inputPaths = [...new Set([...(template.graph.inputs ?? []), ...inputs])].sort();
  if (inputPaths.length > 32) throw new Error("一轮最多可冻结 32 个输入文件。");
  const context = await freeze(scope.cwd, { ...template.graph, inputs: inputPaths, configuration: definition.configuration });
  if (!context.revision) throw new Error("受管验收需要可解析的候选 Git 提交。");
  const requested: Round = {
    id: randomUUID(), workspaceId: scope.id, cwd: scope.cwd, parentId: options.parentId, template, inputs, context,
    acceptance: { key: roundKey, artifact, runner, runnerSha256: await sha256(runner), reports: profile.reports,
      policy: { fingerprint: profile.fingerprint, agentsCommit: definition.agentsCommit }, definition },
  };
  const identity = decisionIdentity(requested);
  return serializeDecision(registry(scope, profile), async () => {
    const prior = await readDocument(marker, roundSchema);
    if (prior) {
      if (decisionIdentity(prior) !== identity) throw new Error(`设计轮次 ${roundKey} 已绑定到另一份冻结候选。请使用新的轮次编号。`);
      return prior;
    }
    const matched = (await listRounds(scope, profile))
      .filter((round) => decisionIdentity(round) === identity).sort((a, b) => a.id.localeCompare(b.id))[0];
    if (!matched) await verifyCandidate(scope, requested);
    const decision = matched ?? requested;
    await saveDocument(marker, decision, true);
    return decision;
  });
}

export async function verifyCandidate(scope: WorkspaceScope, run: Pick<Run, "context" | "acceptance">) {
  const { context, acceptance } = run;
  if (!acceptance || !context?.revision || await git(scope.cwd, ["rev-parse", "HEAD"]) !== context.revision
    || !/^## [^\n]+$/.test(await git(scope.cwd, ["status", "--porcelain", "--branch", "--untracked-files=no", "--ignore-submodules=none"]) ?? "")) {
    throw new Error("执行前必须确认工作区是干净的冻结候选 checkout。");
  }
  for (const item of context.inputs) {
    const path = await evidencePath(scope.cwd, item.path);
    if (path !== item.path || await sha256(resolve(scope.cwd, path)) !== item.sha256) {
      throw new Error(`冻结输入已变化：${item.path}`);
    }
  }
  if (await sha256(acceptance.runner) !== acceptance.runnerSha256) throw new Error("受管执行脚本已更新，请核对原轮次。");
}

export async function authorize(scope: WorkspaceScope, jobs: Jobs, run: Run, node: GraphNode, state: RunNode,
  states: Map<string, RunNode>) {
  const acceptance = run.acceptance!;
  const stage = Object.hasOwn(acceptance.definition.stages, node.id) && acceptance.definition.stages[node.id];
  const attempt = state.attempts.at(-1);
  if (!stage || !attempt?.jobId) throw new Error("节点缺少明确的受管执行授权。");
  await verifyCandidate(scope, run);
  const prerequisites = await Promise.all(stage.prerequisites.map(async (nodeId) => {
    const step = states.get(nodeId);
    const attempt = step?.attempts.at(-1);
    const job = attempt?.jobId && await jobs.get(scope, attempt.jobId);
    const proof = job && job.receipt?.authorization;
    if (step?.status !== "passed" || !job || job.status !== "completed" || job.receipt?.gate !== "pass"
      || !job.receipt.resultSha256 || !job.receipt.evidenceHashes?.length || !proof
      || proof.candidate.inputFingerprint !== run.context?.inputFingerprint
      || proof.roundId !== run.id || proof.nodeId !== nodeId || proof.jobId !== job.id || proof.attempt !== attempt?.number
      || proof.mode !== acceptance.definition.stages[nodeId]?.mode
      || JSON.stringify(proof.configuration) !== JSON.stringify(acceptance.definition.configuration)
      || proof.policy.fingerprint !== acceptance.policy.fingerprint) {
      throw new Error(`节点 ${nodeId} 缺少同一冻结轮次的有效前置回执。`);
    }
    for (const item of job.receipt.evidenceHashes) {
      if (await sha256(resolve(scope.cwd, await evidencePath(scope.cwd, item.path))) !== item.sha256) {
        throw new Error(`前置回执证据已变化：${item.path}`);
      }
    }
    return { nodeId, jobId: job.id, resultSha256: job.receipt.resultSha256 };
  }));
  const approval = stage.approval ? states.get(stage.approval) : undefined;
  if (stage.approval && (approval?.status !== "passed" || !approval.approvedAt)) throw new Error("此节点还没有用户批准。");
  const location = [acceptance.reports, run.id, node.id + "-" + attempt.number];
  let path = scope.cwd;
  for (const segment of location.flatMap((part) => part.split("/"))) {
    if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(segment)) throw new Error("报告目录无效。");
    path = join(path, segment);
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    if (await realpath(path) !== path) throw new Error("报告目录不能经过符号链接。");
  }
  const authorization = authorizationSchema.parse({
    roundId: run.id, roundKey: acceptance.key, runId: run.id, nodeId: node.id, jobId: attempt.jobId, attempt: attempt.number,
    mode: stage.mode, configuration: acceptance.definition.configuration, candidate: run.context, policy: acceptance.policy,
    runnerSha256: acceptance.runnerSha256, artifact: acceptance.artifact, outputDirectory: path, prerequisites,
    approval: approval?.approvedAt ? { nodeId: approval.id, decidedAt: approval.approvedAt } : undefined,
  });
  return { authorization, expected: stage.evidence.map((item) => join(path, item)), timeoutSeconds: stage.timeoutSeconds };
}
