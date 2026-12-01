import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { z } from "zod";

export type WorkspaceScope = {
  id: string;
  cwd: string;
  directory: string;
};

export async function workspaceScope(paseo: PaseoApi, id: string): Promise<WorkspaceScope> {
  const workspace = await paseo.workspaces.ref(id).refresh();
  if (!workspace?.workspaceDirectory) throw new Error("工作区或工作目录不可用。");
  const cwd = await realpath(workspace.workspaceDirectory);
  return scopeForDirectory(id, cwd);
}

export function scopeForDirectory(id: string, cwd: string): WorkspaceScope {
  const home = resolve(process.env.PASEO_HOME || join(homedir(), ".paseo"));
  const key = createHash("sha256").update(JSON.stringify([id, cwd])).digest("hex");
  return { id, cwd, directory: join(home, "plugin-data", "workflow-desk", key) };
}

export function documentPath(scope: WorkspaceScope, directory: string, id: string): string {
  if (!/^[a-f\d-]{36}$/i.test(id)) throw new Error("无效的文档 ID。");
  return join(scope.directory, directory, `${id}.json`);
}

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

export async function readDocument<S extends z.ZodType>(path: string, schema: S): Promise<z.output<S> | null> {
  try {
    return schema.parse(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

export async function listDocuments<S extends z.ZodType>(directory: string, schema: S): Promise<z.output<S>[]> {
  const files = await readdir(directory).catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });
  const results = await Promise.all(files
    .filter((file) => /^[a-f\d-]{36}\.json$/i.test(file))
    .map((file) => readDocument(join(directory, file), schema)));
  return results.flatMap((result) => result === null ? [] : [result as z.output<S>]);
}

export async function saveDocument(path: string, value: unknown, createOnly = false): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600, flag: "wx" });
    if (createOnly) await link(temp, path);
    else await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}
