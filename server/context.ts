import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { Graph } from "../shared/contracts.ts";

const execute = promisify(execFile);

export async function evidencePath(cwd: string, input: string): Promise<string> {
  const target = await realpath(resolve(cwd, input));
  const path = relative(cwd, target);
  if (!path || isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`)) {
    throw new Error(`证据路径超出工作区：${input}`);
  }
  if (!(await stat(target)).isFile()) throw new Error(`证据路径不是文件：${input}`);
  return path;
}

export async function git(cwd: string, args: string[]) {
  try {
    return (await execute("git", ["-C", cwd, ...args], { timeout: 5000 })).stdout.trim() || null;
  } catch {
    return null;
  }
}

export async function sha256(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export async function freeze(cwd: string, graph: Graph) {
  const revision = await git(cwd, ["rev-parse", "HEAD"]);
  const instructionsFingerprint = graph.instructions?.trim()
    ? createHash("sha256").update(graph.instructions.trim()).digest("hex")
    : undefined;
  const paths = (graph.inputs ?? []).filter(Boolean);
  const inputs = await Promise.all(paths.map(async (value: string) => {
    const path = await evidencePath(cwd, value);
    return { path, sha256: await sha256(resolve(cwd, path)) };
  }));
  const inputFingerprint = createHash("sha256").update(JSON.stringify({ revision, inputs, graph })).digest("hex");
  return { revision, instructionsFingerprint, inputs, inputFingerprint };
}
