import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { watch, type FSWatcher } from "node:fs";
import { mkdir, open, readFile, readdir, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { externalProgressSchema, jobSchema, receiptSchema, type ExecutionSettings, type Job, type Receipt } from "../shared/contracts.ts";
import { receiptOutcome } from "../shared/receipt-outcome.ts";
import { evidencePath, sha256 } from "./context.ts";
import { documentPath, isMissing, listDocuments, readDocument, saveDocument, type WorkspaceScope } from "./storage.ts";

const liveStatuses = new Set(["starting", "running", "waiting"]);
type RunningProcess = { child: ChildProcess; done: Promise<void>; stop(status: "canceled" | "timed_out"): void };
type ReceiptInbox = { watcher: FSWatcher; pending: Set<string> };

export class Jobs {
  private readonly processes = new Map<string, RunningProcess>();
  private readonly operations = new Map<string, Promise<unknown>>();
  private readonly inboxes = new Map<string, ReceiptInbox>();
  private stopped = false;

  private readonly onChange: (scope: WorkspaceScope) => void;

  constructor(onChange: (scope: WorkspaceScope) => void) { this.onChange = onChange; }

  private async serialize<T>(id: string, action: () => Promise<T>): Promise<T> {
    const current = (this.operations.get(id) ?? Promise.resolve()).catch(() => {}).then(action);
    this.operations.set(id, current);
    try { return await current; }
    finally { if (this.operations.get(id) === current) this.operations.delete(id); }
  }

  list(scope: WorkspaceScope) {
    return listDocuments(join(scope.directory, "jobs"), jobSchema);
  }

  get(scope: WorkspaceScope, id: string) {
    return readDocument(documentPath(scope, "jobs", id), jobSchema);
  }

  private async put(scope: WorkspaceScope, job: Job) {
    await saveDocument(documentPath(scope, "jobs", job.id), job);
    this.onChange(scope);
  }

  async begin(scope: WorkspaceScope, identity: Pick<Job, "id" | "runId" | "nodeId" | "attempt" | "type" | "tool">,
    config: { profile: ExecutionSettings["commands"][string]; args: string[]; evidence: string[]; timeoutSeconds?: number; authorization?: Job["authorization"] } | null,
    settled: () => void) {
    const directory = join(scope.directory, "job-output", identity.id);
    const job: Job = { ...identity, directory, authorization: config?.authorization, startedAt: new Date().toISOString(), status: config ? "starting" : "waiting",
      receiptFile: identity.type === "external" ? join(scope.directory, "receipts", `${identity.id}.json`) : undefined,
      progressFile: identity.type === "external" ? join(scope.directory, "receipts", `${identity.id}.progress.json`) : undefined };
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await this.put(scope, job);
    if (!config) return;
    let output: Awaited<ReturnType<typeof open>> | undefined;
    let errors: Awaited<ReturnType<typeof open>> | undefined;
    let child: ChildProcess;
    try {
      if (!isAbsolute(config.profile.executable)) throw new Error("命令配置必须使用绝对可执行路径。");
      output = await open(join(directory, "stdout.log"), "wx", 0o600);
      errors = await open(join(directory, "stderr.log"), "wx", 0o600);
      const handoff = join(directory, "handoff.json");
      const handoffArgs: string[] = [];
      if (config.authorization) {
        await saveDocument(handoff, config.authorization, true);
        handoffArgs.push("--managed-handoff", handoff, createHash("sha256").update(JSON.stringify(config.authorization, null, 2)).digest("hex"));
      }
      child = spawn(config.profile.executable, [...config.profile.args, ...handoffArgs, ...config.args], {
        cwd: scope.cwd,
        stdio: ["ignore", output.fd, errors.fd],
        env: { ...process.env, WORKFLOW_JOB_ID: job.id, WORKFLOW_JOB_DIRECTORY: directory },
        detached: process.platform !== "win32",
      });
    } catch (error) {
      await this.put(scope, { ...job, status: "failed", finishedAt: new Date().toISOString(),
        receipt: { exitCode: null, gate: "fail", summary: String(error), evidence: [], authorization: config.authorization } });
      return;
    } finally {
      void output?.close().catch(() => {});
      void errors?.close().catch(() => {});
    }

    let requested: "canceled" | "timed_out" | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let spawnError = "";
    const kill = (signal: NodeJS.Signals) => {
      if (!child.pid || child.exitCode !== null || child.signalCode) return;
      try {
        if (process.platform === "win32") child.kill(signal);
        else process.kill(-child.pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") console.error("workflow-desk: process signal failed", error);
      }
    };
    const stop = (status: "canceled" | "timed_out") => {
      if (requested) return;
      requested = status;
      kill("SIGTERM");
      killTimer = setTimeout(() => kill("SIGKILL"), 1500);
    };
    const timeout = config.timeoutSeconds ? setTimeout(() => stop("timed_out"), config.timeoutSeconds * 1000) : undefined;
    child.on("error", (error) => { spawnError = error.message; });
    const completion = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
      child.once("close", (code, signal) => resolve([code, signal]));
    });
    job.status = "running";
    job.pid = child.pid;
    job.executionHost = hostname();
    const published = this.put(scope, job);
    const done = completion.then(async ([code, signal]) => {
      clearTimeout(timeout);
      clearTimeout(killTimer);
      await published.catch(() => {});
      const checked = await Promise.all(config.evidence.map(async (path) => {
        try {
          const relative = await evidencePath(scope.cwd, path);
          if (config.authorization && resolve(scope.cwd, relative) !== resolve(scope.cwd, path)) return null;
          return { path: relative, sha256: config.authorization ? await sha256(resolve(scope.cwd, relative)) : undefined };
        } catch { return null; }
      }));
      const evidence = checked.filter((item) => item !== null);
      const missing = config.evidence.find((_, index) => checked[index] === null);
      const gate = !requested && code === 0 && !missing ? "pass" : "fail";
      const receipt: Receipt = {
        exitCode: code, signal: signal ?? undefined, gate,
        summary: spawnError || (missing && code === 0 ? `缺少证据：${missing}` : `退出码 ${code ?? signal ?? "未知"}`),
        evidence: evidence.map(({ path }) => path), authorization: config.authorization,
      };
      if (config.authorization) {
        receipt.pid = job.pid;
        receipt.executionHost = job.executionHost;
        receipt.startedAt = job.startedAt;
        receipt.evidenceHashes = evidence.flatMap(({ path, sha256 }) => sha256 ? [{ path, sha256 }] : []);
        receipt.resultSha256 = createHash("sha256").update(JSON.stringify(receiptSchema.parse(receipt))).digest("hex");
        await saveDocument(join(directory, "receipt.json"), receipt, true);
      }
      await this.put(scope, { ...job, receipt, finishedAt: new Date().toISOString(),
        status: requested ?? (gate === "pass" ? "completed" : "failed") });
    }).catch((error) => console.error("workflow-desk: job settlement failed", error)).finally(() => {
      this.processes.delete(job.id);
      settled();
    });
    this.processes.set(job.id, { child, stop, done });
    await published.catch((error) => { stop("canceled"); throw error; });
  }

  async submit(scope: WorkspaceScope, id: string, input: Receipt) {
    const result = await this.serialize(id, async () => {
      const job = await this.get(scope, id);
      if (!job || job.type !== "external" || job.authorization || input.authorization) throw new Error("此作业不能接收手动回执。");
      const outcome = input.resultSha256
        ? [input.exitCode, input.signal ?? null, input.gate, input.resultSha256.toLowerCase(), ...(input.supervisor ? [input.supervisor] : [])]
        : input;
      const digest = createHash("sha256").update(JSON.stringify(outcome)).digest("hex");
      if (job.digest === digest) return job;
      if (job.status !== "waiting" && job.status !== "running") throw new Error("已有终态收据或作业已取消，不能覆盖。");
      let receipt = input;
      try {
        receipt = {
          ...input,
          evidence: await Promise.all(input.evidence.map((path) => evidencePath(scope.cwd, path))),
          firstFailure: input.firstFailure ? await evidencePath(scope.cwd, input.firstFailure) : undefined,
        };
      } catch (error) {
        receipt = { ...input, gate: "unknown", summary: String(error).slice(0, 4000) };
      }
      const status = receiptOutcome(receipt);
      const result: Job = { ...job, receipt, digest, status, pid: receipt.pid ?? job.pid, executionHost: receipt.executionHost ?? job.executionHost,
        startedAt: receipt.startedAt ?? job.startedAt, finishedAt: new Date().toISOString() };
      await this.put(scope, result);
      return result;
    });
    const directory = join(scope.directory, "receipts");
    await this.serialize(directory, async () => {
      const inbox = this.inboxes.get(directory);
      if (!inbox) return;
      inbox.pending.delete(id);
      if (!inbox.pending.size) {
        this.inboxes.delete(directory);
        inbox.watcher.close();
      }
    });
    return result;
  }

  async cancel(scope: WorkspaceScope, id: string) {
    const job = await this.get(scope, id);
    if (!job) throw new Error("当前工作区没有该作业。");
    if (!liveStatuses.has(job.status)) return job;
    const process = this.processes.get(id);
    if (process) {
      process.stop("canceled");
      await process.done;
      return (await this.get(scope, id))!;
    }
    if (job.type === "external") throw new Error("请在 supervisor 确认作业退出后提交收据。");
    throw new Error("原执行器已离线，请在作业主机核对进程。");
  }

  async recover(scope: WorkspaceScope, id: string) {
    const job = await this.get(scope, id);
    if (job?.type === "command" && liveStatuses.has(job.status) && !this.processes.has(id)) {
      if (job.authorization) {
        const receipt = await readDocument(join(job.directory, "receipt.json"), receiptSchema);
        if (receipt?.resultSha256 && JSON.stringify(receipt.authorization) === JSON.stringify(job.authorization)) {
          const unsigned = { ...receipt, resultSha256: undefined };
          if (createHash("sha256").update(JSON.stringify(unsigned)).digest("hex") === receipt.resultSha256) {
            await this.put(scope, { ...job, receipt, finishedAt: new Date().toISOString(),
              status: receipt.gate === "pass" ? "completed" : "failed" });
            return;
          }
        }
      }
      await this.put(scope, { ...job, status: "review" });
    }
  }

  async read(scope: WorkspaceScope, id: string, file: "stdout.log" | "stderr.log", offset: number) {
    const job = await this.get(scope, id);
    if (!job) throw new Error("当前工作区没有该作业。");
    const stream = await open(join(scope.directory, "job-output", job.id, file), "r");
    try {
      const buffer = Buffer.alloc(16 * 1024);
      const { bytesRead } = await stream.read(buffer, 0, buffer.length, offset);
      return { text: buffer.subarray(0, bytesRead).toString("utf8"), nextOffset: offset + bytesRead,
        complete: offset + bytesRead >= (await stream.stat()).size };
    } finally { await stream.close(); }
  }

  async watchReceipts(scope: WorkspaceScope, submitted: (job: Job) => void, newJobId?: string) {
    const directory = join(scope.directory, "receipts");
    const processReceipt = async (name: string, id: string, progress: boolean) => {
      const path = join(directory, name);
      try {
        const input = JSON.parse(await readFile(path, "utf8"));
        if (progress) {
          const process = externalProgressSchema.parse(input);
          await this.serialize(id, async () => {
            const job = await this.get(scope, id);
            if (!job || job.type !== "external") throw new Error("未登记此工作区的外部作业。");
            if (job.status !== "waiting") return;
            await this.put(scope, { ...job, ...process, status: "running" });
          });
        } else {
          const job = await this.submit(scope, id, receiptSchema.parse(input));
          submitted(job);
        }
        await unlink(path);
      } catch (error) {
        if (!isMissing(error)) console.error("workflow-desk: external receipt left for review", name, error);
      }
    };
    const scan = await this.serialize(directory, async () => {
      if (this.stopped) return;
      const existing = this.inboxes.get(directory);
      if (existing) {
        if (!newJobId) return;
        const job = await this.get(scope, newJobId);
        if (job?.type === "external" && liveStatuses.has(job.status)) existing.pending.add(newJobId);
        return;
      }
      const pending = new Set((await this.list(scope))
        .filter((job) => job.type === "external" && liveStatuses.has(job.status)).map((job) => job.id));
      if (!pending.size || this.stopped) return;
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (this.stopped) return;
      const processing = new Map<string, boolean>();
      const receive = async (name: string) => {
        const match = /^([a-f0-9-]{36})(\.progress)?\.json$/i.exec(name);
        if (this.inboxes.get(directory)?.watcher !== watcher || !match || !pending.has(match[1])) return;
        if (processing.has(name)) {
          processing.set(name, true);
          return;
        }
        try {
          do {
            processing.set(name, false);
            await processReceipt(name, match[1], Boolean(match[2]));
          } while (processing.get(name) && pending.has(match[1]) && !this.stopped);
        } finally { processing.delete(name); }
      };
      const watcher = watch(directory, (_event, name) => { if (name) void receive(name); });
      watcher.on("error", (error) => {
        if (this.inboxes.get(directory)?.watcher === watcher) this.inboxes.delete(directory);
        watcher.close();
        console.error("workflow-desk: receipt inbox could not be watched", error);
      });
      this.inboxes.set(directory, { watcher, pending });
      return receive;
    });
    if (scan) await Promise.all((await readdir(directory)).map(scan));
  }

  async stop() {
    this.stopped = true;
    for (const { watcher } of this.inboxes.values()) watcher.close();
    this.inboxes.clear();
    for (const process of this.processes.values()) process.stop("canceled");
    await Promise.all([...this.processes.values()].map(({ done }) => done));
  }
}
