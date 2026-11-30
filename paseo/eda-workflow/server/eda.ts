import { randomUUID } from "node:crypto";
import { mkdir, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import { edaTools, jobSchema, preferences, projectSchema, type Job } from "../shared/contracts.ts";
import { isMissing, readDocument, saveDocument, type WorkspaceScope } from "./storage.ts";
import { EdaJobs, runSchema, synthesisSchema } from "./vendor/eda-jobs.js";
import { defaultEdaProject, generateBundle, importProjectDocument, withFileLock } from "./vendor/eda-project.js";

export const edaRunInput = runSchema.omit({ ownerSessionId: true, workingDirectory: true });
const { ownerSessionId: _owner, workingDirectory: _cwd, ...synthesisFields } = synthesisSchema.shape;
export const edaSynthesisInput = z.object(synthesisFields).strict()
  .refine((input) => input.sdc || input.clock, "Supply a real SDC file or clock constraint");

type Settings = z.infer<typeof preferences.schema>;
type Runner = InstanceType<typeof EdaJobs>;

export class WorkspaceEda {
  private readonly runners = new Map<string, Runner>();
  private settings: Settings = { commands: {}, maxConcurrent: 2 };
  private starting = 0;
  private closing = false;

  setSettings(settings: Settings): void {
    this.settings = settings;
    for (const runner of this.runners.values()) Object.assign(runner.config, this.config());
  }

  private config() {
    return {
      commands: this.settings.commands,
      enabled: Object.fromEntries(edaTools.map((tool) => [tool, Boolean(this.settings.commands[tool])])),
      maxConcurrent: this.settings.maxConcurrent,
    };
  }

  private runner(scope: WorkspaceScope): Runner {
    const existing = this.runners.get(scope.directory);
    if (existing) return existing;
    const runner = new EdaJobs({ ...this.config(), jobsDir: join(scope.directory, "jobs") });
    this.runners.set(scope.directory, runner);
    return runner;
  }

  async list(scope: WorkspaceScope): Promise<Job[]> {
    const folder = join(scope.directory, "jobs");
    const entries = await readdir(folder).catch((error: unknown) => {
      if (isMissing(error)) return [];
      throw error;
    });
    const result = await Promise.all(entries
      .filter((name) => /^[\da-f-]{36}\.location\.json$/i.test(name))
      .map(async (name) => {
        try {
          return await this.get(scope, name.slice(0, 36));
        } catch (error) {
          if (isMissing(error)) return null;
          throw error;
        }
      }));
    return result.filter((job): job is Job => job !== null);
  }

  private async verifyLocation(scope: WorkspaceScope, id: string): Promise<void> {
    if (!z.string().uuid().safeParse(id).success) throw new Error("无效的作业 ID。");
    const location = await readDocument(join(scope.directory, "jobs", `${id}.location.json`), z.object({ directory: z.string() }));
    if (!location) {
      throw Object.assign(new Error("当前工作区没有该作业。"), { code: "ENOENT" });
    }
    const expected = join(scope.cwd, "eda-jobs", id);
    if (location.directory !== expected || await realpath(expected) !== expected) {
      throw new Error("作业目录与当前工作区记录不符。");
    }
  }

  async get(scope: WorkspaceScope, id: string): Promise<Job> {
    await this.verifyLocation(scope, id);
    const job = jobSchema.parse(await this.runner(scope).job(id));
    if (job.status === "interrupted" && job.pid) {
      try {
        process.kill(job.pid, 0);
        return { ...job, status: "unobserved", error: "执行器已更换，先确认记录中的进程退出再重试。" };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          return { ...job, status: "unobserved", error: "无法确认原 EDA 进程是否已退出。" };
        }
      }
    }
    return job;
  }

  async read(scope: WorkspaceScope, id: string, file: string, offset: number) {
    await this.verifyLocation(scope, id);
    return this.runner(scope).read(id, file, offset, 16_384);
  }

  async cancel(scope: WorkspaceScope, id: string): Promise<Job> {
    const job = await this.get(scope, id);
    const runner = this.runner(scope);
    if (job.status === "running") {
      await runner.cancel(id);
      await runner.active.get(id)?.done;
    }
    return this.get(scope, id);
  }

  async run(scope: WorkspaceScope, agentId: string, raw: unknown, synthesize: boolean, signal: AbortSignal, settled: () => void) {
    if (signal.aborted) throw new Error("操作已取消。");
    if (this.closing) throw new Error("EDA 执行器正在关闭。");
    const active = [...this.runners.values()].reduce((count, runner) => count + runner.active.size, 0);
    if (active + this.starting >= this.settings.maxConcurrent) throw new Error("EDA 作业已达到并发上限。");
    this.starting++;
    try {
      const folder = join(scope.cwd, "eda-jobs");
      await mkdir(folder, { recursive: true });
      if (await realpath(folder) !== folder) throw new Error("eda-jobs 目录须位于当前工作区内。");
      if (this.closing) throw new Error("EDA 执行器正在关闭。");
      const runner = this.runner(scope);
      const input = synthesize ? edaSynthesisInput.parse(raw) : edaRunInput.parse(raw);
      if ("bundleDirectory" in input && input.bundleDirectory) {
        const bundle = await realpath(input.bundleDirectory);
        const path = relative(join(scope.cwd, "eda-scripts"), bundle);
        if (!path || path.startsWith("..") || isAbsolute(path)) throw new Error("请选择当前工作区内生成的 EDA 脚本快照。");
      }
      const args = { ...input, workingDirectory: scope.cwd, ownerSessionId: agentId };
      const result = synthesize ? await runner.synthesize(args, signal) : await runner.run(args, signal);
      const job = jobSchema.parse(result);
      const done = runner.active.get(job.id)?.done;
      if (done) void Promise.resolve(done).then(settled).catch(console.error);
      return job;
    } finally {
      this.starting--;
    }
  }

  async stop() {
    this.closing = true;
    await Promise.all([...this.runners.values()].map((runner) => runner.close()));
  }
}

export async function readProject(scope: WorkspaceScope) {
  return readDocument(join(scope.directory, "eda-project.json"), projectSchema);
}

export async function importProject(scope: WorkspaceScope, document: z.JSONType) {
  const rows = importProjectDocument(document, scope.cwd);
  if (rows.length !== 1) throw new Error("每个工作区导入一份 EDA 项目配置。");
  const input = rows[0].project;
  const path = join(scope.directory, "eda-project.json");
  await mkdir(scope.directory, { recursive: true, mode: 0o700 });
  return withFileLock(path, async () => {
    const current = await readProject(scope);
    const revision = current?.document.revision;
    const record = projectSchema.parse({
      name: input.name,
      document: JSON.parse(JSON.stringify({
        ...input,
        id: current?.document.id ?? `eda-${randomUUID()}`,
        revision: typeof revision === "number" ? revision + 1 : 1,
        workspace: scope.cwd,
      })),
    });
    await saveDocument(path, record);
    return record;
  });
}

export async function generateProject(scope: WorkspaceScope, options: Record<string, unknown>, signal?: AbortSignal) {
  const record = await readProject(scope);
  if (!record) throw new Error("请先在工作区面板导入 EDA 项目配置。");
  const project = { ...defaultEdaProject(scope.cwd), ...record.document };
  const bundle = await generateBundle(project, { ...options, workingDirectory: scope.cwd, signal });
  return JSON.parse(JSON.stringify(bundle, (key, value) => key === "content" ? undefined : value)) as z.JSONType;
}
