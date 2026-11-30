import { mkdir, readFile, writeFile, copyFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const sourceDirectory = process.env.EDA_WORKFLOW_UPSTREAM_PLUGINS;
const plugins = sourceDirectory
  ? pathToFileURL(resolve(sourceDirectory) + sep)
  : new URL("../../plugins/", import.meta.url);
const vendor = new URL("./server/vendor/", import.meta.url);

function slice(source, start, end, from = 0) {
  const first = source.indexOf(start, from);
  const last = source.indexOf(end, first + start.length);
  if (first < 0 || last < 0) throw new Error(`Missing source boundary: ${start} / ${end}`);
  return source.slice(first, last);
}

function replaceOnce(source, before, after) {
  if (source.split(before).length !== 2) throw new Error(`Expected one source match: ${before}`);
  return source.replace(before, () => after);
}

async function write(name, source) {
  const target = new URL(name, vendor);
  await mkdir(dirname(fileURLToPath(target)), { recursive: true });
  await writeFile(target, source);
}

const workflow = new URL("visual-workflow/", plugins);
const portableFiles = [
  "graph/validate.js", "graph/model.js", "graph/dag.js", "shared/protocol.js",
  "knowledge/service.js", "knowledge/store.js", "knowledge/constants.js", "knowledge/prompt.js",
  "orchestrator/errors.js", "system-language.js"
];
for (const name of portableFiles) {
  await write(name, await readFile(new URL(`lib/${name}`, workflow), "utf8"));
}
await copyFile(new URL("LICENSE", workflow), new URL("visual-workflow.LICENSE", vendor));

// Release artifacts are the repository's maintained inputs. Pull the portable EDA sections
// into the plugin without loading DSH's framework, HTTP routes or MCP process entry.
const schemaImport = 'import { z as external_exports } from "zod";\n';
const runner = await readFile(new URL("eda-tools/eda-mcp.js", plugins), "utf8");
let jobs = slice(runner, "// src/eda/jobs.ts", "// src/prompts/eda-tools.ts");
jobs = replaceOnce(jobs, 'import { spawn } from "node:child_process";', 'import { spawn } from "node:child_process";\nimport { hostname } from "node:os";');
jobs = replaceOnce(jobs, "      child.stdout.pipe(stdout);", `      job.pid = child.pid ?? null;
      job.executionHost = hostname();
      job.startedAt = new Date().toISOString();
      child.stdout.pipe(stdout);`);
jobs = replaceOnce(jobs,
  "        if (child.exitCode !== null || child.signalCode !== null) return;",
  '        if (process.platform === "win32" && (child.exitCode !== null || child.signalCode !== null)) return;');
jobs = replaceOnce(jobs, "      const done = new Promise((resolve) => {", `      const started = this.save(job);
      void started.catch(() => stop2("cancelled"));
      const done = new Promise((resolve) => {`);
jobs = replaceOnce(jobs, "            job.exitCode = code;", "            await started.catch(() => {});\n            job.exitCode = code;");
jobs = replaceOnce(jobs, "      return structuredClone(job);", "      await started;\n      return structuredClone(job);");
await write("eda-jobs.js", schemaImport + jobs + "\nexport { EdaJobs, runSchema, synthesisSchema, readSchema };\n");

const project = await readFile(new URL("eda-project/index.js", plugins), "utf8");
const prologue = slice(project, "// src/eda-project/project-store.ts", "// ../../node_modules/.pnpm/zod");
const projectCore = slice(project, "// src/eda-project/tcl.ts", "// src/eda-project/client-api.ts");
await write("eda-project.js", schemaImport + prologue + projectCore +
  "\nexport { importProjectDocument, defaultEdaProject, generateBundle, withFileLock };\n");
