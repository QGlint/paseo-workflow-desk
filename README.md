# Workflow Desk for Paseo

A workspace panel for building and running visual workflows with Codex agents, local commands, external supervisors, and review gates. Keep multiple runs, job logs and evidence, and verified knowledge together in the workspace where work happens.

## Install

Use Paseo 0.18.2 or 0.18.1 and a configured native Codex provider. On the target daemon, enable plugins and install the repository:

```sh
paseo plugin add git:QGlint/paseo-workflow-desk
```

Click **工作流台** in the workspace header to switch to the workflow tab. On compact layouts, find the same entry in the workspace's **···** menu. A workspace without saved templates opens a connected example on the canvas. Use **保存并运行** with an existing Codex agent in that workspace to try it. In **画布**, drag nodes and connect them with flow, pass, failure, or context edges. Use **运行** to switch runs, see status on the workflow graph, inspect agents and jobs, and approve or reject a gate.

## Run the example

1. In Settings → Plugins → Workflow Desk → 执行配置, register a command named `check`. Set its `executable` to the absolute path of Node.js on the daemon and its `args` to `["-e","console.log('local check passed')"]`.
2. Import [the combined gate template](examples/combined-gate.json) into the canvas and start it. A local command and an external job wait in parallel.
3. Choose the external job and submit `{"exitCode":0,"gate":"pass","summary":"External check passed"}`. A supervisor can instead call [the receipt helper](examples/submit-receipt.mjs) with the destination shown in the panel and a result JSON file.
4. When both jobs settle, approve the review node. The run finishes and its evidence stays available in the panel.

A command node refers to an execution profile chosen by the host operator. Per-node arguments require `allowNodeArgs: true` on that profile. Commands run on the daemon with the current workspace as their working directory, and the panel records the process, logs, exit code and expected evidence. External jobs use the supervisor's real exit code and gate result independently. A mirrored receipt is submitted at the daemon after its evidence is accessible inside the workspace. The same receipt can be submitted again without re-running the job.

Agent turns receive built-in instructions for verified results and evidence. Set additional instructions in the workflow template and per-role instructions on the node. The plugin injects them into managed Agent sessions and does not require a repository policy file. The optional notification on a join sends one compact result to the parent. Ordinary state changes update the panel. Run records and knowledge live in the daemon's plugin data directory. Workspaces with active runs are reconciled when the panel reconnects or a managed Agent reports after restart; a detached job with an unverified outcome is shown for review.

## Migration and development

Import a DSH or Workflow Desk template as JSON in the canvas. The importer preserves old roles and edges, maps old file nodes to task nodes, and keeps aliases attached to their original roles. Older Paseo EDA Workflow templates, history, and knowledge also have a workspace import action. A DSH template that depends on native Team, database, or a subgraph requires explicit migration before it can run. EDA applications can run through configured commands or external receipts.

The root directory contains the current Paseo plugin. Its two entries share the graph and receipt contracts with the scheduler. See [the implementation design](DESIGN.md) and [upstream attribution](third-party/README.md).

```sh
npm ci
npm run typecheck
npm test
paseo plugin install "$PWD"
```
