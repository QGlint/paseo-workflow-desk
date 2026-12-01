import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { acceptanceDefinitionSchema, templateSchema } from "../shared/contracts.ts";
import { git } from "./context.ts";
import { validateRunnableGraph } from "./graph.ts";
import { isMissing } from "./storage.ts";

const relativePath = z.string().min(1).max(512).refine((path) =>
  !isAbsolute(path) && path.split(sep).every((part) => part && part !== "." && part !== ".."));
const profileSchema = z.object({
  version: z.literal(1),
  name: z.string().min(1).max(160),
  instructions: z.string().max(6000).default(""),
  reports: relativePath.optional(),
  templates: z.array(templateSchema).max(24).default([]),
  acceptance: acceptanceDefinitionSchema.optional(),
  callbackOnly: z.object({
    protectedPaths: z.array(relativePath).min(1).max(32),
    writableState: z.array(relativePath).max(12).default([]),
  }).optional(),
});

export async function projectProfile(cwd: string) {
  const common = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const root = common && basename(common) === ".git"
    ? await realpath(dirname(common))
    : await realpath(await git(cwd, ["rev-parse", "--show-toplevel"]) ?? cwd);
  const file = join(root, ".paseo", "workflow-desk.json");
  const contents = await readFile(file, "utf8").catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (contents === null) return null;
  const profile = profileSchema.parse(JSON.parse(contents));
  if (new Set(profile.templates.map((template) => template.id)).size !== profile.templates.length) {
    throw new Error("项目工作流模板的 ID 必须唯一。");
  }
  for (const template of profile.templates) validateRunnableGraph(template.graph);
  if (profile.acceptance && (!profile.reports || !profile.templates.some(({ id }) => id === profile.acceptance?.templateId))) {
    throw new Error("受管验收需要正式模板和报告目录。");
  }
  return { ...profile, root, fingerprint: createHash("sha256").update(contents).digest("hex") };
}

export function inside(root: string, target: string, allowRoot = false): boolean {
  const path = relative(root, target);
  return (allowRoot || path !== "") && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

export type ProjectProfile = NonNullable<Awaited<ReturnType<typeof projectProfile>>>;
