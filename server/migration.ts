import { cp, mkdir, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { runSchema, templateSchema } from "../shared/contracts.ts";
import { documentPath, isMissing, listDocuments, readDocument, saveDocument, type WorkspaceScope } from "./storage.ts";

export async function importLegacyWorkspace(scope: WorkspaceScope) {
  const source = join(dirname(dirname(scope.directory)), "eda-workflow", basename(scope.directory));
  const counts = { templates: 0, runs: 0, knowledge: 0 };
  const templates = await listDocuments(join(source, "templates"), templateSchema);
  for (const template of templates) {
    const path = documentPath(scope, "templates", template.id);
    if (await readDocument(path, templateSchema)) continue;
    await saveDocument(path, template);
    counts.templates++;
  }
  const runs = await listDocuments(join(source, "runs"), runSchema);
  for (const run of runs) {
    const path = documentPath(scope, "runs", run.id);
    if (await readDocument(path, runSchema)) continue;
    await saveDocument(path, { ...run, status: "historical" });
    counts.runs++;
  }
  for (const name of ["knowledge", "knowledge-assets"]) {
    const from = join(source, name);
    const exists = await stat(from).then(() => true, (error) => { if (isMissing(error)) return false; throw error; });
    if (!exists) continue;
    const destination = join(scope.directory, name);
    await mkdir(scope.directory, { recursive: true, mode: 0o700 });
    if (await stat(destination).then(() => true, (error) => { if (isMissing(error)) return false; throw error; })) continue;
    await cp(from, destination, { recursive: true, errorOnExist: true, force: false });
    counts.knowledge++;
  }
  return counts;
}
