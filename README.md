# Workflow Desk for Paseo

A workspace panel for building and running visual workflows with Codex agents, local commands, external supervisors, and review gates. Keep multiple runs, job logs and evidence, and verified knowledge together in the workspace where work happens.

## Install

Use Paseo 0.18.2 or 0.18.1 and a configured native Codex provider. On the target daemon, enable plugins and install the repository:

```sh
paseo plugin add git:QGlint/paseo-workflow-desk
```

Click **工作流台** in the workspace header to switch to the workflow tab. On compact layouts, find the same entry in the workspace's **···** menu. The **看板** tab groups runs by active, needs attention, and finished. Open a run card to inspect its nodes, agents, jobs, and approvals. Use **模板** to load the connected example, move nodes and edit edges on the canvas, and run it with a Codex chat from the same workspace. Workspace knowledge is available under **知识库**.

## Run the example

1. In Settings → Plugins → Workflow Desk → 执行配置, register a command named `check`. Set its `executable` to the absolute path of Node.js on the daemon and its `args` to `["-e","console.log('local check passed')"]`.
2. Import [the combined gate template](examples/combined-gate.json) into the canvas and start it. A local command and an external job wait in parallel.
3. Choose the external job and submit `{"exitCode":0,"gate":"pass","summary":"External check passed"}`. A supervisor can instead call [the receipt helper](examples/submit-receipt.mjs) with the destination shown in the panel and a result JSON file.
4. When both jobs settle, approve the review node. The run finishes and its evidence stays available in the panel.

A command node refers to an execution profile chosen by the host operator. Per-node arguments require `allowNodeArgs: true` on that profile. Commands run on the daemon with the current workspace as their working directory, and the panel records the process, logs, exit code and expected evidence. External jobs use the supervisor's real exit code and gate result independently. A mirrored receipt is submitted at the daemon after its evidence is accessible inside the workspace. The same receipt can be submitted again without re-running the job.

Agent turns receive built-in instructions for verified results and evidence. Set additional instructions in the workflow template and per-role instructions on the node. The plugin injects them into managed Agent sessions and does not require a repository policy file. The optional notification on a join sends one compact result to the parent. Ordinary state changes update the panel. Run records and knowledge live in the daemon's plugin data directory. Workspaces with active runs are reconciled when the panel reconnects or a managed Agent reports after restart; a detached job with an unverified outcome is shown for review.

## Project tools in ordinary chats

Create `.paseo/workflow-desk.json` at the primary Git checkout to opt the project in. Its linked worktrees inherit the profile. Enable Paseo tool injection for Codex with `daemon.mcp.injectIntoAgents: true`. A profile is applied when a native Codex session opens, including sessions that have never opened the panel. Other projects use their existing session behavior. Keep the profile's instructions under project control.

```json
{
  "version": 1,
  "name": "Example project",
  "instructions": "Record the revision, configuration, input hashes and failure evidence.",
  "reports": "build/reports/workflow-desk",
  "templates": []
}
```

- Project templates use `{ "id": "<uuid>", "revision": 1, "graph": { … } }`. Bump the revision when you edit the graph. In the panel, project templates can be saved as workspace copies. In a chat, use `wf_project_templates` and `wf_start_template` to start a project template with the current chat as parent. Additional files in `inputs` are fingerprinted with the template inputs. Use `wf_run_status` for evidence and external job handoffs. `wf_run_approval` records the user's explicit decision.
- To run a standalone batch in an ordinary chat, call `wf_batch_create` with a stable UUID, configuration, declared input paths, and all expected member names. Run each job under a supervisor in its returned directory. On actual exit publish a [standard receipt](examples/submit-receipt.mjs) atomically to the returned `receiptFile`. The receipt includes `exitCode`, `gate`, a short summary, and workspace evidence paths. The plugin writes a summary after all members settle and sends one compact message to the registering chat. `wf_batch_status` reports the summary path and dispatch status. A retry of the same registration reuses the original locations.
- Callbacks continue while the panel is closed. After plugin or daemon restart, opening a project chat or panel reattaches the batch monitor. A dispatch in flight at restart is marked for review to avoid waking the chat twice.

## Migration and development

Import a DSH or Workflow Desk template as JSON in the canvas. The importer preserves old roles and edges, maps old file nodes to task nodes, and keeps aliases attached to their original roles. Older Paseo EDA Workflow templates, history, and knowledge also have a workspace import action. A DSH template that depends on native Team, database, or a subgraph requires explicit migration before it can run. EDA applications can run through configured commands or external receipts.

The root directory contains the current Paseo plugin. Its two entries share the graph and receipt contracts with the scheduler. See [the implementation design](DESIGN.md) and [upstream attribution](third-party/README.md).

```sh
npm ci
npm run typecheck
npm test
paseo plugin install "$PWD"
```
