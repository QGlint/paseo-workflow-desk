import { randomUUID } from "node:crypto";
import { mkdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createPaseoClient, type PaseoApi } from "@getpaseo/client";
import type { PluginLaunchWrap } from "@getpaseo/plugin/server";
import type { Template } from "../shared/contracts.ts";
import { git } from "./context.ts";
import { inside, type ProjectProfile } from "./projects.ts";
import { isMissing, saveDocument, type WorkspaceScope } from "./storage.ts";

const sandbox = "/usr/bin/bwrap";
const launcher = "/usr/bin/node";

function daemonHome(scope: WorkspaceScope) {
  return resolve(dirname(scope.directory), "..", "..");
}

export async function requireCallbackHost(scope: WorkspaceScope) {
  const file = join(daemonHome(scope), "config.json");
  const config = JSON.parse(await readFile(file, "utf8"));
  if (typeof config.daemon?.auth?.password !== "string" || !config.daemon.auth.password) {
    throw new Error("强制回调要求 daemon 启用密码认证，避免 Agent 通过宿主 API 访问实时作业。");
  }
  const listen = process.env.PASEO_LISTEN || config.daemon?.listen;
  if (typeof listen !== "string" || !/^(?:\[[^\]]+\]|[^:/]+):\d+$/.test(listen)) {
    throw new Error("强制回调无法验证 daemon 的 TCP 认证端点。");
  }
  const url = new URL(`ws://${listen}/ws`);
  if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1";
  if (url.hostname === "[::]") url.hostname = "[::1]";
  const probe = createPaseoClient({ url: url.href, clientId: `workflow-desk-auth-${randomUUID()}`,
    connectTimeoutMs: 2000, reconnect: { enabled: false } });
  try {
    await probe.connect();
  } catch (error) {
    if (error instanceof Error && /password required/i.test(error.message)) return;
    throw new Error("强制回调无法确认 daemon 已加载密码认证。");
  } finally {
    await probe.dispose();
  }
  throw new Error("daemon 当前接受未认证连接，请重启加载密码后再使用强制回调。");
}
const guardProcess = `
const { spawn } = require("node:child_process");
const { readFileSync, readlinkSync, writeFileSync, renameSync } = require("node:fs");
const [marker, sandbox, serialized, flavor, ...command] = process.argv.slice(1);
if (!command.length) process.exit(64);
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PASEO_")));
if (flavor === "codex") command.splice(1, 0, "--disable", "shell_tool", "-c", "mcp_servers={}");
const child = spawn(sandbox, [...JSON.parse(serialized), "--info-fd", "3", "--", ...command],
  { env, stdio: ["inherit", "inherit", "inherit", "pipe"] });
let info = "";
child.stdio[3].setEncoding("utf8").on("data", (chunk) => { info += chunk; });
child.stdio[3].on("end", () => {
  try {
    const { "child-pid": pid } = JSON.parse(info);
    const contents = readFileSync("/proc/" + pid + "/stat", "utf8").split(") ").at(-1).split(" ");
    const ns = (kind) => readlinkSync("/proc/" + pid + "/ns/" + kind);
    const pending = marker + ".tmp";
    writeFileSync(pending, JSON.stringify({ pid, start: contents[19], pidNs: ns("pid"), mountNs: ns("mnt") }), { mode: 0o600 });
    renameSync(pending, marker);
  } catch { /* the host requires a live attestation before it starts work */ }
});
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => child.kill(signal));
child.on("error", (error) => { console.error(error.message); process.exit(1); });
child.on("exit", (code, signal) => { process.exitCode = code ?? (signal === "SIGTERM" ? 143 : 1); });
`;

type Mode = NonNullable<ProjectProfile["callbackOnly"]>;
type Guard = { stamp: string; profile: string; provider: string; wrap: PluginLaunchWrap };

function overlap(left: string, right: string) {
  return inside(left, right, true) || inside(right, left, true);
}

export async function callbackPaths(scope: WorkspaceScope, profile: ProjectProfile) {
  const paths: string[] = [];
  for (const path of profile.callbackOnly?.protectedPaths ?? []) {
    let current = scope.cwd;
    for (const part of path.split(sep)) {
      current = join(current, part);
      await mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
      const physical = await realpath(current);
      if (physical !== current) throw new Error("强制回调保护目录不能经过符号链接。");
    }
    if (overlap(current, join(scope.cwd, ".paseo", "callback-results"))) {
      throw new Error("强制回调的结算摘要目录须保留在保护目录之外。");
    }
    paths.push(current);
  }
  return [...new Set(paths)];
}

export async function validateCallbackTemplate(scope: WorkspaceScope, profile: ProjectProfile, template: Template) {
  const protectedPaths = await callbackPaths(scope, profile);
  function protectedFile(path: string) { return protectedPaths.some((root) => inside(root, resolve(scope.cwd, path), true)); }
  const acceptance = profile.acceptance?.templateId === template.id;
  if (acceptance) {
    if (!profile.reports || !protectedFile(profile.reports)) throw new Error("受管报告目录须在强制回调保护范围内。");
  }
  for (const node of template.graph.nodes) {
    if (["agent", "parent", "proxy"].includes(node.kind) || (!acceptance && node.kind === "external")) {
      throw new Error("强制回调流程只接受由 daemon 托管的作业和控制节点。");
    }
    if (node.kind === "command" && (node.data.evidence ?? []).some((path) => !protectedFile(path))) {
      throw new Error("强制回调的命令证据须写到受保护的目录。");
    }
  }
}

export class CallbackGuard {
  private readonly launches = new Map<string, Guard>();

  async providerAllowed(paseo: PaseoApi, provider: string) {
    const id = provider.split("/")[0];
    const { config } = await paseo.config.get();
    if (config.mcp.injectIntoAgents && config.mcp.enabled !== false && config.providers[id]?.paseoTools?.enabled !== false) {
      throw new Error(`强制回调要求为 provider ${id} 关闭 Paseo MCP 主机工具。请选择专用 provider 配置。`);
    }
    const seen = new Set<string>();
    let base = id;
    while (!seen.has(base) && typeof config.providers[base]?.extends === "string") {
      seen.add(base);
      base = String(config.providers[base].extends);
    }
    return base;
  }

  async wrap(scope: WorkspaceScope, profile: ProjectProfile, provider: string, agentId: string, cwd: string, flavor: string, purpose: "interactive" | "history" = "interactive"): Promise<PluginLaunchWrap> {
    if (process.platform !== "linux") throw new Error("强制回调需要 Linux 和 bubblewrap。");
    await Promise.all([stat(sandbox), stat(launcher)]);
    const mode = profile.callbackOnly!;
    const roots = await this.relatedCheckouts(scope.cwd, profile.root);
    const sensitive = [
      daemonHome(scope), join(homedir(), ".paseo"),
      "/run", "/sys/fs/cgroup", join(homedir(), ".ssh"), join(homedir(), ".gnupg"),
      ...await Promise.all(roots.map((root) => callbackPaths({ ...scope, cwd: root }, profile))).then((entries) => entries.flat()),
    ];
    const existing = new Set(await Promise.all(sensitive.map((path) => realpath(path).catch((error) => {
      if (isMissing(error)) return null;
      throw error;
    }))));
    const masks = [...existing].filter((path) => path !== null).sort((a, b) => a.length - b.length)
      .filter((path, index, all) => !all.slice(0, index).some((root) => inside(root, path, true)));
    const state = await this.statePaths(mode, roots, masks);
    const base = join(scope.directory, "callback-guard");
    await mkdir(base, { recursive: true, mode: 0o700 });
    const arena = join(base, "tmp");
    if (inside("/tmp", scope.cwd, true)) throw new Error("强制回调工作区须位于系统临时目录之外。");
    await mkdir(arena, { recursive: true, mode: 0o700 });
    const args = ["--unshare-user", "--unshare-pid", "--unshare-ipc", "--disable-userns", "--new-session", "--die-with-parent",
      "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--bind", arena, "/tmp",
      ...state.flatMap((path) => ["--bind", path, path]),
      ...masks.filter((path) => !inside("/tmp", path, true)).flatMap((path) => ["--tmpfs", path]),
      "--chdir", cwd];
    const key = `${purpose}:${agentId}`;
    const previous = this.launches.get(key);
    const serialized = JSON.stringify(args);
    if (previous?.profile === profile.fingerprint && previous.provider === provider && previous.wrap.at(-2) === serialized && previous.wrap.at(-1) === flavor) return previous.wrap;
    const stamp = join(base, `${randomUUID()}.json`);
    const wrap: PluginLaunchWrap = [launcher, "-e", guardProcess, "--", stamp, sandbox, serialized, flavor];
    this.launches.set(key, { stamp, provider, profile: profile.fingerprint, wrap });
    return wrap;
  }

  forget(agentId: string) {
    this.launches.delete(`interactive:${agentId}`);
    this.launches.delete(`history:${agentId}`);
  }

  async requireLive(agentId: string, provider: string, fingerprint: string) {
    const launch = this.launches.get(`interactive:${agentId}`);
    if (launch?.provider === provider && launch.profile === fingerprint) {
      try {
        const result = JSON.parse(await readFile(launch.stamp, "utf8"));
        const proc = `/proc/${Number(result.pid)}`;
        const fields = (await readFile(join(proc, "stat"), "utf8")).split(") ").at(-1)!.split(" ");
        const [pidNs, mountNs, ownPid, ownMount] = await Promise.all([
          readlink(join(proc, "ns/pid")), readlink(join(proc, "ns/mnt")), readlink("/proc/self/ns/pid"), readlink("/proc/self/ns/mnt"),
        ]);
        if (fields[19] === result.start && pidNs === result.pidNs && mountNs === result.mountNs
          && pidNs !== ownPid && mountNs !== ownMount) return;
      } catch { /* no verified guard */ }
    }
    throw new Error("回调会话尚未在受保护的运行环境中打开。请使用该项目的专用会话，再登记作业。");
  }

  private async relatedCheckouts(cwd: string, root: string) {
    const listed = (await git(cwd, ["worktree", "list", "--porcelain", "-z"]))?.split("\0") ?? [];
    const paths = [cwd, root, ...listed.filter((value) => value.startsWith("worktree ")).map((value) => value.slice(9))];
    const existing = await Promise.all(paths.map((path) => realpath(path).catch((error) => {
      if (isMissing(error)) return null;
      throw error;
    })));
    return [...new Set(existing.filter((path) => path !== null))];
  }

  private async statePaths(mode: Mode, roots: string[], masks: string[]) {
    const home = await realpath(homedir());
    const state = [];
    for (const name of mode.writableState) {
      const path = resolve(home, name);
      if (!inside(home, path) || !relative(home, path).split(sep)[0].startsWith(".")
        || isAbsolute(name) || [...roots, ...masks].some((root) => overlap(root, path))) {
        throw new Error("provider 写入目录须使用主目录下的独立状态目录。");
      }
      const physical = await realpath(path);
      if (physical !== path || !(await stat(path)).isDirectory()) throw new Error("provider 写入目录须是真实目录。");
      state.push(path);
    }
    return state;
  }
}


export async function publishCallbackSummary(scope: WorkspaceScope, id: string, summary: unknown) {
  let directory = scope.cwd;
  for (const part of [".paseo", "callback-results"]) {
    directory = join(directory, part);
    await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    if (await realpath(directory) !== directory) throw new Error("回调摘要目录不能通过符号链接。");
  }
  const path = join(directory, `${id}.json`);
  await saveDocument(path, summary);
  return path;
}
