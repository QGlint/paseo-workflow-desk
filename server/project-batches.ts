import { receiptOutcome } from "../shared/receipt-outcome.ts";
import { createHash } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { z } from "zod";
import { batchMemberResultSchema, externalBatchRequest, modelSelectionSchema, receiptSchema, runSchema, type BatchView, type ModelSelection } from "../shared/contracts.ts";
import { evidencePath, freeze, git } from "./context.ts";
import { inside } from "./projects.ts";
import { documentPath, listDocuments, readDocument, saveDocument, type WorkspaceScope } from "./storage.ts";
import { decisionHash, serializeDecision } from "./decisions.ts";
import { Deliveries } from "./deliveries.ts";

const label = z.string().trim().min(1).max(120).refine((value) => !/[\r\n]/.test(value));
const uuid = z.string().uuid();
export const batchRequest = externalBatchRequest;
const batchSchema = batchRequest.extend({
  recipient: z.string(),
  policy: z.string(),
  context: runSchema.shape.context.unwrap(),
  members: z.array(z.object({ name: label, directory: z.string(), receiptFile: z.string() })),
  status: z.enum(["waiting", "sending", "sent", "review"]),
  firstError: z.string().optional(),
  progress: z.array(batchMemberResultSchema).optional(),
  summaryFile: z.string(),
  createdAt: z.string(),
  ownerScope: z.object({ id: z.string(), cwd: z.string(), directory: z.string() }).optional(),
  model: modelSelectionSchema.optional(),
  deliveryOwner: z.literal("workflow-desk").optional(),
});
type Batch = z.infer<typeof batchSchema>;
type BatchRequest = z.infer<typeof batchRequest>;
const reviewSchema = z.object({
  batchId: uuid,
  passed: z.number().int(),
  failed: z.number().int(),
  unknown: z.number().int(),
  firstFailure: z.string().nullable(),
});
const reportSchema = reviewSchema.extend({ jobs: z.array(batchMemberResultSchema).optional() });
const registrationSchema = z.object({ scope: batchSchema.shape.ownerScope.unwrap(), input: batchRequest,
  recipient: z.string(), policy: z.string(), reports: z.string(), context: batchSchema.shape.context, model: modelSelectionSchema.optional() });
const decisionsSchema = z.object({ decisions: z.record(z.string(), registrationSchema), aliases: z.record(uuid, z.string()) });

export class ProjectBatches {
  private readonly active = new Map<string, { scope: WorkspaceScope; paseo: PaseoApi }>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly queue = new Map<string, Promise<unknown>>();
  private stopped = false;
  private scanning = false;
  private readonly changed: (id: string) => void;
  private readonly deliveries: Deliveries;

  constructor(changed: (id: string) => void = () => {}, deliveries = new Deliveries(changed)) {
    this.changed = changed;
    this.deliveries = deliveries;
  }

  private async put(scope: WorkspaceScope, batch: Batch) {
    await saveDocument(documentPath(scope, "project-batches", batch.batchId), batch);
    this.changed(scope.id);
  }

  async list(scope: WorkspaceScope): Promise<BatchView[]> {
    const batches = await listDocuments(join(scope.directory, "project-batches"), batchSchema);
    return Promise.all(batches.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(async (batch) => {
      const { batchId, recipient, label, status, createdAt, firstError } = batch;
      const summaryFile = status === "waiting" ? undefined : batch.summaryFile;
      let progress = batch.progress;
      if (!progress && summaryFile && inside(scope.cwd, summaryFile)) {
        const summary = await realpath(summaryFile).then((path) => path === summaryFile ? readDocument(path, reportSchema) : null).catch(() => null);
        if (summary?.batchId === batchId) progress = summary.jobs;
      }
      const results = new Map(progress?.map((result) => [result.name, result]));
      return { batchId, recipient, label, status, createdAt, firstError, summaryFile,
        members: batch.members.map(({ name }) => ({ name, result: results.get(name) })) };
    }));
  }

  async create(scope: WorkspaceScope, recipient: string, policy: string, reports: string, input: BatchRequest,
    options: { projectRoot?: string; model?: ModelSelection } = {}) {
    if (!input.designScope) return this.createBatch(scope, recipient, policy, reports, input, options.model);
    if (new Set(input.members).size !== input.members.length) throw new Error("轮次成员名必须唯一。");
    const context = await freeze(scope.cwd, { id: "project-batch", name: input.designScope, mode: "mode1", nodes: [], lines: [],
      inputs: [...new Set(input.inputs)].sort(), instructions: policy, configuration: input.configuration });
    if (!context.revision || !/^## [^\n]+$/.test(await git(scope.cwd, ["status", "--porcelain", "--branch", "--untracked-files=no", "--ignore-submodules=none"]) ?? "")) {
      throw new Error("候选批次需要干净的冻结 Git checkout。");
    }
    const key = decisionHash([input.designScope, context.revision, context.inputs, input.configuration, policy]);
    const path = join(dirname(scope.directory), "batch-decisions", `${decisionHash(options.projectRoot ?? scope.cwd)}.json`);
    return serializeDecision(path, async () => {
      const registry = await readDocument(path, decisionsSchema) ?? { decisions: {}, aliases: {} } as z.output<typeof decisionsSchema>;
      if (registry.aliases[input.batchId] && registry.aliases[input.batchId] !== key) throw new Error("轮次 ID 已绑定到另一份候选。");
      const existing = registry.decisions[key];
      if (existing && (decisionHash([...existing.input.members].sort()) !== decisionHash([...input.members].sort())
        || (existing.input.delivery ?? "automatic") !== (input.delivery ?? "automatic"))) {
        throw new Error("此候选决策已登记不同的成员清单或投递策略。");
      }
      const registration = existing ?? { scope, input, recipient, policy, reports, context, model: options.model };
      if (!registry.aliases[input.batchId]) {
        registry.aliases[input.batchId] = key;
        registry.decisions[key] = registration;
        await saveDocument(path, registry);
      }
      return this.createBatch(registration.scope, registration.recipient, registration.policy, registration.reports,
        registration.input, registration.model, registration.context);
    });
  }

  private async createBatch(scope: WorkspaceScope, recipient: string, policy: string, reports: string, input: BatchRequest, model?: ModelSelection,
    frozen?: Batch["context"]) {
    const path = documentPath(scope, "project-batches", input.batchId);
    return this.serial(path, async () => {
      const existing = await readDocument(path, batchSchema);
      if (existing) {
        if (existing.recipient !== recipient || existing.label !== input.label
          || existing.configuration !== input.configuration || existing.designScope !== input.designScope || existing.delivery !== input.delivery
          || (frozen && existing.context.inputFingerprint !== frozen.inputFingerprint) || JSON.stringify(existing.inputs) !== JSON.stringify(input.inputs)
          || JSON.stringify(existing.members.map(({ name }) => name)) !== JSON.stringify(input.members)) {
          throw new Error("轮次 ID 已绑定到其他请求。");
        }
        return existing;
      }
      if (new Set(input.members).size !== input.members.length) throw new Error("轮次成员名必须唯一。");
      const context = frozen ?? await freeze(scope.cwd, {
        id: "project-batch", name: input.label, mode: "mode1", nodes: [], lines: [], inputs: input.inputs, instructions: policy,
        configuration: input.configuration,
      });
      const root = resolve(scope.cwd, reports);
      // Keep the report tree in this checkout, including when an ancestor is a symlink.
      let directory = scope.cwd;
      const components = [...reports.split("/"), `desk-${input.batchId}`];
      for (const component of components) {
        directory = join(directory, component);
        await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
        if (await realpath(directory) !== directory) throw new Error("轮次报告目录不能经过符号链接。");
      }
      const members = [];
      for (const name of input.members) {
        const memberDirectory = join(directory, name);
        await mkdir(memberDirectory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
        const physical = await realpath(memberDirectory);
        if (!inside(root, physical) || physical !== memberDirectory) {
          throw new Error("轮次作业目录超出报告范围。");
        }
        members.push({ name, directory: memberDirectory, receiptFile: join(memberDirectory, "workflow-desk-receipt.json") });
      }
      const batch: Batch = {
        ...input, recipient, policy, context, members, status: "waiting", summaryFile: join(directory, "paseo-summary.json"),
        createdAt: new Date().toISOString(), ...(model && { model }), ...(frozen && { ownerScope: scope, deliveryOwner: "workflow-desk" as const }),
      };
      await saveDocument(join(directory, "paseo-batch.json"), batch);
      await this.put(scope, batch);
      return batch;
    });
  }

  async status(scope: WorkspaceScope, recipient: string, id: string) {
    const batch = await readDocument(documentPath(scope, "project-batches", id), batchSchema);
    if (!batch || batch.recipient !== recipient) throw new Error("当前会话没有这个轮次。");
    const [summary, deliveries] = await Promise.all([readDocument(batch.summaryFile, reviewSchema), this.deliveries.list(scope)]);
    const delivery = deliveries.find(({ source, sourceId }) => source === "batch" && sourceId === id);
    return { batch, summary, delivery };
  }

  observe(scope: WorkspaceScope, paseo: PaseoApi) {
    if (this.stopped) return;
    this.active.set(scope.directory, { scope, paseo });
    this.timer ??= setInterval(() => { void this.scanAll(); }, 4000);
    this.timer.unref();
  }

  private async scanAll() {
    if (this.scanning) return;
    this.scanning = true;
    try {
      for (const entry of this.active.values()) {
        const pending = await this.scan(entry.scope, entry.paseo).catch((error) => {
          console.error("workflow-desk: project batch scan failed", error);
          return true;
        });
        if (!pending && this.active.get(entry.scope.directory) === entry) this.active.delete(entry.scope.directory);
      }
      if (!this.active.size) {
        clearInterval(this.timer);
        this.timer = undefined;
      }
    } finally {
      this.scanning = false;
    }
  }

  async scan(scope: WorkspaceScope, paseo: PaseoApi) {
    if (this.stopped) return false;
    const batches = await listDocuments(join(scope.directory, "project-batches"), batchSchema);
    const pending = batches.filter(({ status }) => status === "waiting" || status === "sending");
    await Promise.all(pending.map(({ batchId }) => {
      const path = documentPath(scope, "project-batches", batchId);
      return this.serial(path, async () => {
        if (this.stopped) return;
        const batch = await readDocument(path, batchSchema);
        if (!batch || batch.status === "sent" || batch.status === "review") return;
        if (batch.status === "sending") {
          await this.put(scope, { ...batch, status: "review", firstError: "上次通知结果待人工核对。" });
          return;
        }
        let receipts;
        try {
          receipts = await Promise.all(batch.members.map(async (member) => {
            if (await realpath(member.directory) !== member.directory) throw new Error("作业目录已移动或被替换。");
            const physical = await realpath(member.receiptFile).catch((error: NodeJS.ErrnoException) => {
              if (error.code === "ENOENT") return null;
              throw error;
            });
            if (!physical) return null;
            if (physical !== member.receiptFile) throw new Error("作业回执不能是符号链接。");
            const receipt = await readDocument(physical, receiptSchema);
            if (!receipt) return null;
            const evidence = await Promise.all(receipt.evidence.map((value) => evidencePath(scope.cwd, value)));
            const firstFailure = receipt.firstFailure && await evidencePath(scope.cwd, receipt.firstFailure);
            const digest = createHash("sha256").update(JSON.stringify({ ...receipt, evidence, firstFailure })).digest("hex");
            return { name: member.name, receiptFile: physical, ...receipt, evidence, firstFailure, digest, status: receiptOutcome(receipt) };
          }));
        } catch (error) {
          const firstError = String(error).slice(0, 4000);
          if (batch.firstError !== firstError) await this.put(scope, { ...batch, firstError });
          return;
        }
        const jobs = receipts.filter((receipt) => receipt !== null);
        const progress = jobs.map((job) => batchMemberResultSchema.parse({ ...job, summary: job.summary.slice(0, 1000) }));
        if (jobs.length !== receipts.length) {
          if (batch.firstError || JSON.stringify(batch.progress ?? []) !== JSON.stringify(progress)) {
            await this.put(scope, { ...batch, progress, firstError: undefined });
          }
          return;
        }
        const failedJobs = jobs.filter((job) => job.status === "failed");
        const passed = jobs.filter((job) => job.status === "completed").length;
        const failed = failedJobs.length;
        const unknown = jobs.length - passed - failed;
        const issue = failedJobs[0] ?? jobs.find((job) => job.status === "review");
        const firstFailure = issue ? issue.firstFailure ?? issue.evidence[0] ?? issue.receiptFile : null;
        const summary = { batchId, label: batch.label, policy: batch.policy, context: batch.context, configuration: batch.configuration,
          passed, failed, unknown, firstFailure, jobs };
        await saveDocument(batch.summaryFile, summary);
        if (this.stopped) return;
        const dispatch: Batch = { ...batch, progress, firstError: undefined, status: "sending" };
        try {
          const delivery = await this.deliveries.request(scope, paseo, { source: "batch", sourceId: batchId, decision: "round", recipient: batch.recipient,
            expected: batch.model, summaryFile: batch.summaryFile }, [`项目策略 ${batch.policy.slice(0, 12)} · 提交 ${batch.context.revision ?? "未版本化"}`,
            `轮次 ${batchId} · 通过 ${passed} · 失败 ${failed} · 待核对 ${unknown}`], {
            title: batch.label, outcome: failed ? "failed" : unknown ? "review" : "completed", revision: batch.context.revision,
            inputFingerprint: batch.context.inputFingerprint, firstFailure,
            pending: "核对批次结论和首个失败证据。", results: jobs.map((job) => ({ name: job.name, status: job.status, summary: job.summary, evidence: job.evidence })),
          }, { manual: batch.delivery === "manual" });
          const submitted = ["submitted", "started", "finished"].includes(delivery.status);
          await this.put(scope, { ...dispatch, status: submitted ? "sent" : "review", firstError: delivery.issue });
        } catch (error) {
          await this.put(scope, { ...dispatch, status: "review", firstError: String(error).slice(0, 4000) });
        }
      });
    }));
    return pending.length > 0;
  }

  private async serial<T>(key: string, action: () => Promise<T>): Promise<T> {
    const next = (this.queue.get(key) ?? Promise.resolve()).catch(() => {}).then(action);
    this.queue.set(key, next);
    try { return await next; } finally { if (this.queue.get(key) === next) this.queue.delete(key); }
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    await Promise.allSettled(this.queue.values());
    this.active.clear();
  }
}
