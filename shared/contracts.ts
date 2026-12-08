import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

const id = z.string().min(1).max(160);
const uuid = z.string().uuid();
const scope = z.object({ workspaceId: id });
const text = z.string().max(40_000);

export const nodeSchema = z.object({
  id,
  kind: z.string().min(1).max(40),
  position: z.object({ x: z.number().min(-100_000).max(100_000), y: z.number().min(-100_000).max(100_000) }).optional(),
  proxySourceId: id.optional(),
  data: z.object({
    label: z.string().max(200),
    systemPrompt: text.optional(),
    content: text.optional(),
    prompt: z.string().max(8000).optional(),
    reuseFrom: id.optional(),
    teamId: id.optional(),
    role: z.object({ id: uuid, revision: z.number().int().positive() }).optional(),
    command: id.optional(),
    args: z.array(z.string().max(4096)).max(64).optional(),
    retryLimit: z.number().int().min(0).max(20).optional(),
    provider: id.optional(),
    model: id.optional(),
    thinkingOptionId: id.optional(),
    evidence: z.array(z.string().max(512)).max(32).optional(),
    timeoutSeconds: z.number().int().min(1).max(86400).optional(),
    notify: z.boolean().optional(),
    decisionRecipient: id.optional(),
  }).passthrough(),
}).passthrough();

export const lineSchema = z.object({
  id,
  source: id,
  target: id,
  sourceHandle: z.string().max(40),
  targetHandle: z.string().max(40),
  condition: z.object({ type: z.string().max(40), label: z.string().max(2000).optional() }).passthrough().optional(),
}).passthrough();

export const teamTaskSeed = z.object({
  title: z.string().trim().min(1).max(160), detail: z.string().max(4000).default(""), nodeId: id.optional(),
});
const taskState = z.enum(["open", "doing", "done", "blocked"]);
const teamTask = teamTaskSeed.extend({ id: uuid, status: taskState, revision: z.number().int().positive() });
const teamMessage = z.object({ id: uuid, from: id, to: id.optional(), teamId: id.optional(),
  text: z.string().trim().min(1).max(2000), sentAt: z.string() });
export const teamOperation = z.discriminatedUnion("action", [
  z.object({ action: z.literal("status") }),
  teamTaskSeed.extend({ action: z.literal("add"), id: uuid }),
  z.object({ action: z.literal("edit"), id: uuid, revision: z.number().int().positive(),
    status: taskState.optional(), title: teamTaskSeed.shape.title.optional(), detail: teamTaskSeed.shape.detail.optional() }),
  z.object({ action: z.literal("message"), id: uuid, to: id.optional(), text: teamMessage.shape.text }),
]);
export const teamState = z.object({ tasks: z.array(teamTask).max(250), messages: z.array(teamMessage).max(1000) });
export type TeamState = z.infer<typeof teamState>;
export type TeamOperation = z.infer<typeof teamOperation>;

export const graphSchema = z.object({
  id,
  name: z.string().trim().min(1).max(200),
  mode: z.enum(["mode1", "mode2"]).default("mode1"),
  nodes: z.array(nodeSchema).max(180),
  lines: z.array(lineSchema).max(600),
  inputs: z.array(z.string().max(512)).max(32).optional(),
  instructions: z.string().max(6000).optional(),
  delivery: z.enum(["automatic", "manual"]).optional(),
  teams: z.array(z.object({ id, name: id, parentId: id.optional() })).max(24).optional(),
  teamTasks: z.array(teamTaskSeed).max(80).optional(),
}).passthrough();

export const templateSchema = z.object({ id: uuid, revision: z.number().int().positive(), graph: graphSchema, draft: z.literal(true).optional() });
const nodeStatus = z.enum(["pending", "dispatching", "running", "passed", "failed", "skipped", "review", "approval", "canceled"]);
export const modelSelectionSchema = z.object({ provider: id, model: id, thinking: id.optional() });
export type ModelSelection = z.output<typeof modelSelectionSchema>;
export const attemptSchema = z.object({
  number: z.number().int().positive(),
  agentId: id.optional(),
  jobId: uuid.optional(),
  turnId: z.string().nullable(),
  dispatchTime: z.string(),
  model: modelSelectionSchema.optional(),
  result: z.object({ outcome: z.enum(["completed", "failed", "canceled"]), output: z.string() }).optional(),
});
export const runNodeSchema = z.object({
  id,
  status: nodeStatus,
  attempts: z.array(attemptSchema),
  output: z.string().optional(),
  issue: z.string().optional(),
  evidence: z.array(z.string()).default([]),
  approvedAt: z.string().optional(),
});
export const commandProfileSchema = z.object({
  executable: z.string().trim().min(1).max(4096),
  args: z.array(z.string().max(4096)).max(64).default([]),
  allowNodeArgs: z.boolean().default(false),
});
export const preferences = defineSettings({
  id: "execution",
  scope: "host",
  version: 1,
  schema: z.object({
    commands: z.record(z.string(), commandProfileSchema).default({}),
    maxConcurrent: z.number().int().min(1).max(16).default(2),
  }),
});
export type ExecutionSettings = z.infer<typeof preferences.schema>;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const policyRevisionSchema = z.object({
  fingerprint: digest,
  agentsCommit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional(),
});
export const frozenContextSchema = z.object({ revision: z.string().nullable(), instructionsFingerprint: z.string().optional(),
  inputFingerprint: z.string(), inputs: z.array(z.object({ path: z.string(), sha256: z.string() })) });
export const roundKeySchema = z.string().trim().min(1).max(120)
  .refine((value) => /^[\p{L}\p{N}][\p{L}\p{N}._/-]*$/u.test(value), "轮次编号只允许字母、数字和 . _ / -");
export const authorizationSchema = z.object({
  roundId: uuid, roundKey: roundKeySchema, runId: uuid, nodeId: id, jobId: uuid, attempt: z.number().int().positive(),
  mode: id, configuration: z.record(z.string(), z.string()), candidate: frozenContextSchema, policy: policyRevisionSchema,
  runnerSha256: digest, artifact: z.string(), outputDirectory: z.string(),
  prerequisites: z.array(z.object({ nodeId: id, jobId: uuid, resultSha256: digest })),
  approval: z.object({ nodeId: id, decidedAt: z.string() }).optional(),
});
const acceptanceStageSchema = z.object({
  mode: z.string().regex(/^[a-z][a-z0-9_-]*$/),
  evidence: z.array(z.string()).min(1).max(16),
  prerequisites: z.array(id).max(16).default([]),
  approval: id.optional(),
  timeoutSeconds: z.number().int().min(1).max(86400).optional(),
});
export const acceptanceDefinitionSchema = z.object({
  templateId: uuid, executor: z.string().min(1).max(4096), runner: z.string().min(1).max(512),
  configuration: z.record(z.string(), z.string()),
  agentsCommit: policyRevisionSchema.shape.agentsCommit,
  stages: z.record(z.string(), acceptanceStageSchema),
  requiresArtifact: z.boolean().default(false),
  designScope: roundKeySchema.optional(),
});
export const acceptanceSchema = z.object({
  key: roundKeySchema, artifact: z.string(), runner: z.string(), runnerSha256: digest, reports: z.string(),
  policy: policyRevisionSchema, definition: acceptanceDefinitionSchema,
});
export const receiptSchema = z.object({
  exitCode: z.number().int().min(0).max(65535).nullable(),
  signal: z.string().max(80).optional(),
  processName: z.string().trim().min(1).max(160).optional(),
  supervisor: z.object({
    exitCode: z.number().int().min(0).max(65535).nullable(),
    signal: z.string().max(80).optional(),
  }).optional(),
  gate: z.enum(["pass", "fail", "unknown"]),
  summary: z.string().max(4000),
  evidence: z.array(z.string().min(1).max(512)).max(32).default([]),
  firstFailure: z.string().max(512).optional(),
  resultSha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
  executionHost: z.string().max(256).optional(),
  pid: z.number().int().positive().optional(),
  startedAt: z.iso.datetime().optional(),
  authorization: authorizationSchema.optional(),
  evidenceHashes: z.array(z.object({ path: z.string(), sha256: digest })).optional(),
});
export const receiptReviewSchema = z.object({ receipt: receiptSchema, reviewedAt: z.iso.datetime() });
export const runSchema = z.object({
  id: uuid,
  parentId: id.nullable(),
  workspaceId: id.optional(),
  acceptance: acceptanceSchema.optional(),
  callbackOnly: digest.optional(),
  completionCallback: z.literal(true).optional(),
  callbackModel: modelSelectionSchema.optional(),
  provider: z.string(),
  modeId: z.string().optional(),
  thinkingOptionId: z.string().optional(),
  template: templateSchema,
  requestedInputs: z.array(z.string()).default([]),
  context: frozenContextSchema.optional(),
  commandProfiles: z.record(z.string(), commandProfileSchema).default({}),
  parallelism: z.number().int().min(1).max(16).default(2),
  notifications: z.record(z.string(), z.enum(["sending", "sent", "review"])).default({}),
  receiptReviews: z.record(uuid, receiptReviewSchema).optional(),
  status: z.enum(["running", "paused", "completed", "failed", "review", "canceling", "canceled", "historical"]),
  createdAt: z.string(),
  updatedAt: z.string(),
  nodes: z.array(runNodeSchema),
  team: teamState.optional(),
});
const roleFields = z.object({ name: id, instructions: z.string().max(8000), model: modelSelectionSchema.optional() });
export const roleSchema = roleFields.extend({ id: uuid, revision: z.number().int().positive() });
export type Role = z.infer<typeof roleSchema>;


export const externalProgressSchema = receiptSchema.pick({ pid: true, executionHost: true, startedAt: true }).required();
export const jobSchema = z.object({
  id: uuid, runId: uuid, nodeId: id, attempt: z.number().int().positive(),
  type: z.enum(["command", "external"]), tool: z.string(),
  status: z.enum(["starting", "running", "waiting", "completed", "failed", "canceled", "timed_out", "review"]),
  startedAt: z.string(), finishedAt: z.string().optional(),
  pid: z.number().int().positive().optional(), executionHost: z.string().optional(),
  authorization: authorizationSchema.optional(),
  receipt: receiptSchema.optional(), receiptReview: receiptReviewSchema.optional(), digest: z.string().optional(), directory: z.string(), receiptFile: z.string().optional(), progressFile: z.string().optional(),
});
export const nodeIdentity = z.object({ workspaceId: id, runId: uuid, nodeId: id, attempt: z.number().int().positive() });
export const nodeMetadataKey = "workflow-desk.node";

export const batchMemberResultSchema = receiptSchema.pick({ gate: true, exitCode: true, summary: true, pid: true, executionHost: true,
  processName: true, signal: true, supervisor: true, startedAt: true }).extend({
  name: id, status: z.enum(["completed", "failed", "review"]),
});
export const batchViewSchema = z.object({
  batchId: uuid, recipient: id, label: z.string(), createdAt: z.string(),
  status: z.enum(["waiting", "sending", "sent", "review"]),
  members: z.array(z.object({ name: id, result: batchMemberResultSchema.optional() })),
  firstError: z.string().optional(), summaryFile: z.string().optional(),
});
export type BatchView = z.output<typeof batchViewSchema>;

export const deliverySchema = z.object({
  id: uuid, source: z.enum(["run", "batch"]), sourceId: uuid, decision: z.string(), recipient: id,
  expected: modelSelectionSchema.optional(), actual: modelSelectionSchema.optional(),
  status: z.enum(["held", "sending", "submitted", "started", "finished", "review"]),
  issue: z.string().optional(), summaryFile: z.string(), checkpointFile: z.string(), createdAt: z.string(),
  protected: z.boolean().optional(),
  previousRecipient: id.optional(), approvedAt: z.string().optional(), approvedModel: modelSelectionSchema.optional(),
  submittedAt: z.string().optional(), startedAt: z.string().optional(), finishedAt: z.string().optional(), turnId: id.optional(),
  outcome: z.enum(["completed", "failed", "canceled"]).optional(),
  usage: z.object({ inputTokens: z.number().nonnegative(), cachedInputTokens: z.number().nonnegative().optional(), outputTokens: z.number().nonnegative() }).optional(),
});
export type Delivery = z.output<typeof deliverySchema>;

export const workspaceState = defineRpc({
  name: "workspace.state", input: scope,
  output: z.object({
    templates: z.array(templateSchema), projectTemplates: z.array(templateSchema), projectIssue: z.string().optional(),
    acceptanceTemplate: uuid.optional(), callbackOnly: z.boolean().optional(), requiresArtifact: z.boolean().optional(), runs: z.array(runSchema), jobs: z.array(jobSchema),
    batches: z.array(batchViewSchema).default([]),
    deliveries: z.array(deliverySchema).default([]),
    externalRegistration: z.boolean().optional(),
    parents: z.array(z.object({ id, title: z.string(), provider: z.string() })),
  }),
});
export type WorkspaceState = z.output<typeof workspaceState.output>;
export const workspaceUpdates = defineSubscription({
  name: "workspace.updates", input: scope, event: z.object({ changed: z.literal(true) }),
});
export const saveTemplate = defineRpc({
  name: "template.save",
  input: scope.extend({ templateId: uuid.optional(), revision: z.number().int().optional(), graph: graphSchema }),
  output: templateSchema,
});
export const createFlowDraft = defineRpc({
  name: "template.from-session", input: scope.extend({ agentId: id }), output: templateSchema,
});
export const rolesList = defineRpc({ name: "roles.list", input: scope, output: z.array(roleSchema) });
export const roleSave = defineRpc({
  name: "roles.save", input: scope.extend({ role: roleFields, roleId: uuid.optional(), revision: z.number().int().positive().optional() }), output: roleSchema,
});
export const runTeam = defineRpc({
  name: "run.team", input: scope.extend({ runId: uuid, operation: teamOperation }), output: teamState,
});
export const runLesson = defineRpc({
  name: "run.lesson", input: scope.extend({ runId: uuid, problem: z.string().trim().min(1).max(4000),
    rootCause: z.string().trim().min(1).max(4000), resolution: z.string().trim().min(1).max(8000) }), output: z.json(),
});
export const startRun = defineRpc({
  name: "run.start",
  input: scope.extend({ runId: uuid, templateId: uuid, revision: z.number().int().positive(), parentId: id.nullable(), inputs: z.array(z.string().min(1).max(512)).max(32).optional(),
    roundKey: roundKeySchema.optional(), artifact: z.string().min(1).max(512).optional() }),
  output: runSchema,
});
export const controlRun = defineRpc({
  name: "run.control",
  input: scope.extend({ runId: uuid, action: z.enum(["pause", "resume", "retry", "cancel", "approve", "reject"]), nodeId: id.optional() }),
  output: runSchema,
});
export const readJob = defineRpc({
  name: "job.read",
  input: scope.extend({ jobId: uuid, file: z.enum(["stdout.log", "stderr.log"]), offset: z.number().int().nonnegative().default(0) }),
  output: z.object({ text: z.string(), nextOffset: z.number(), complete: z.boolean() }),
});
export const readEvidence = defineRpc({
  name: "evidence.read", input: scope.extend({
    runId: uuid, nodeId: id, path: z.string().min(1).max(512), offset: z.number().int().nonnegative().default(0),
  }),
  output: z.object({ text: z.string(), nextOffset: z.number(), size: z.number(), binary: z.boolean() }),
});
export const cancelJob = defineRpc({ name: "job.cancel", input: scope.extend({ jobId: uuid }), output: jobSchema });
export const submitReceipt = defineRpc({ name: "job.receipt", input: scope.extend({ jobId: uuid, receipt: receiptSchema }), output: jobSchema });
export const reviewReceipt = defineRpc({
  name: "job.review-receipt",
  input: scope.extend({ jobId: uuid, receipt: receiptSchema }),
  output: runSchema,
});
export const controlDelivery = defineRpc({
  name: "delivery.control",
  input: scope.extend({ deliveryId: uuid, action: z.enum(["approve", "handoff", "fresh"]), targetAgentId: id.optional() }),
  output: deliverySchema,
});
export const externalBatchRequest = z.object({
  batchId: uuid,
  label: z.string().trim().min(1).max(120).refine((value) => !/[\r\n]/.test(value)),
  members: z.array(z.string().regex(/^[a-zA-Z\d][a-zA-Z\d_-]{0,63}$/)).min(1).max(32),
  configuration: z.string().trim().min(1).max(500),
  inputs: z.array(z.string().min(1).max(512)).max(32).default([]),
  designScope: roundKeySchema.optional(),
  delivery: z.enum(["automatic", "manual"]).optional(),
});
export const registerBatch = defineRpc({
  name: "batch.register",
  input: scope.extend({ recipient: id, batch: externalBatchRequest.extend({ designScope: roundKeySchema }) }),
  output: z.object({ batchId: uuid, workspaceId: id, recipient: id, manifestFile: z.string() }),
});
export const importLegacy = defineRpc({
  name: "workspace.import-legacy", input: scope,
  output: z.object({ templates: z.number(), runs: z.number(), knowledge: z.number() }),
});

const tags = z.array(z.string().max(64)).max(12).optional();
export const captureSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("workflow_skill"),
    name: z.string().min(1).max(64),
    description: z.string().min(1).max(500),
    whenToUse: z.string().max(1000).optional(),
    content: text.min(1),
    tags,
    overwrite: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("error_lesson"),
    problem: z.string().min(1).max(4000),
    rootCause: z.string().min(1).max(4000),
    resolution: z.string().min(1).max(8000),
    optimization: z.string().max(4000).optional(),
    context: z.string().max(4000).optional(),
    severity: z.enum(["low", "medium", "high"]).optional(),
    tags,
  }),
]);
const kind = z.enum(["workflow_skill", "error_lesson"]);
export const recallSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("recall"), query: z.string().max(1000).optional(), kind: kind.optional(), limit: z.number().int().min(1).max(20).optional() }),
  z.object({ action: z.literal("read"), ids: z.array(id).min(1).max(10) }),
  z.object({ action: z.literal("guide") }),
]);
export const knowledgeHitSchema = z.object({
  id,
  kind,
  name: z.string().optional(),
  description: z.string().optional(),
  problem: z.string().optional(),
  rootCause: z.string().optional(),
  occurrences: z.number().optional(),
  tags: z.array(z.string()).optional(),
}).passthrough();
export const knowledgeResultSchema = z.object({
  action: z.string(),
  hits: z.array(knowledgeHitSchema).optional(),
  entries: z.array(knowledgeHitSchema).optional(),
  missing: z.array(z.string()).optional(),
}).passthrough();

export const captureKnowledge = defineRpc({ name: "knowledge.capture", input: scope.extend({ entry: captureSchema }), output: z.json() });
export const recallKnowledge = defineRpc({ name: "knowledge.recall", input: scope.extend({ request: recallSchema }), output: knowledgeResultSchema });


export type Graph = z.infer<typeof graphSchema>;
export type GraphNode = z.infer<typeof nodeSchema>;
export type GraphLine = z.infer<typeof lineSchema>;
export type Template = z.infer<typeof templateSchema>;
export type Run = z.infer<typeof runSchema>;
export type RunNode = z.infer<typeof runNodeSchema>;
export type Attempt = z.infer<typeof attemptSchema>;
export type Job = z.infer<typeof jobSchema>;
export type NodeIdentity = z.infer<typeof nodeIdentity>;
export type Capture = z.infer<typeof captureSchema>;
export type Recall = z.infer<typeof recallSchema>;
export type KnowledgeHit = z.infer<typeof knowledgeHitSchema>;
export type Receipt = z.infer<typeof receiptSchema>;
