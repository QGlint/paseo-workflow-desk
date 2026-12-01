# Workflow Desk for Paseo

A workspace panel for building and running visual workflows with Codex agents, local commands, external supervisors, and review gates. Keep multiple runs, job logs and evidence, and verified knowledge together in the workspace where work happens.

## Install

Use Paseo 0.18.2 or 0.18.1 and a configured native Codex provider. On the target daemon, enable plugins and install the repository:

```sh
paseo plugin add git:QGlint/paseo-workflow-desk
```

Click **工作流台** in the workspace header or **画板** in the active chat's composer. The board opens on the same workspace. Its default view shows the primary chat and descendants as connected cards with live status, tool activity and brief results. Select a card to inspect it or open its native session. Same-host descendants in other workspaces remain visible under their parent. Use **启用流程控制** to choose and start a template. Managed runs use the same card canvas with their own dependency edges and node controls. Workspace knowledge is available under **知识库**.

## Run the example

1. In Settings → Plugins → Workflow Desk → 执行配置, register a command named `check`. Set its `executable` to the absolute path of Node.js on the daemon and its `args` to `["-e","console.log('local check passed')"]`.
2. Import [the combined gate template](examples/combined-gate.json) into the canvas and start it. A local command and an external job wait in parallel.
3. Choose the external job and submit `{"exitCode":0,"gate":"pass","summary":"External check passed"}`. A supervisor can instead call [the receipt helper](examples/submit-receipt.mjs) with the destination shown in the panel and a result JSON file.
4. When both jobs settle, approve the review node. The run finishes and its evidence stays available in the panel.

A command node refers to an execution profile chosen by the host operator. Per-node arguments require `allowNodeArgs: true` on that profile. Commands run on the daemon with the current workspace as their working directory, and the panel records the process, logs, exit code and expected evidence. External jobs record the tool exit and gate result separately. Set `exitCode: null` if the tool exit was not captured, and use `supervisor: { "exitCode": 143, "signal": "SIGTERM" }` for the wrapper result. With a passing gate and missing tool exit, the job stays in review. An external job can receive an evidence-backed review on its card while preserving its original receipt and dispatch history. A mirrored receipt is submitted at the daemon after its evidence is accessible inside the workspace. The same receipt can be submitted again without re-running the job.

Agent turns receive built-in instructions for verified results and evidence. Set additional instructions in the workflow template and per-role instructions on the node. The plugin injects them into managed Agent sessions and does not require a repository policy file. The optional notification on a join sends one compact result to the parent. Ordinary state changes update the panel. Run records and knowledge live in the daemon's plugin data directory. Workspaces with active runs are reconciled when the panel reconnects or a managed Agent reports after restart; a detached job with an unverified outcome is shown for review.

## Project tools in ordinary chats

Create `.paseo/workflow-desk.json` at the primary Git checkout to opt the project in. Its linked worktrees inherit the profile. Enable Paseo tool injection for Codex with `daemon.mcp.injectIntoAgents: true`. The profile is applied when a supported agent session opens, including sessions that have never opened the panel. Other projects use their existing session behavior. Keep the profile's instructions under project control.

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
- A project can opt its official template into managed acceptance with an `acceptance` definition. The backend assigns one candidate per project and design round key, checks the checkout and inputs, and launches each configured stage with a handoff bound to its job, mode, configuration, prerequisite receipts and approval. The host checks the required evidence and produces the authoritative receipt on process exit. The summary is sent once at round completion to the optional nominated chat. Managed acceptance can start from the panel with no chat or model. For chat use, `wf_start_template` and `wf_batch_create` share the same design round key. Human approvals are entered directly on the board.
- `AGENTS.md` is optional. A managed definition can explicitly pin an `agentsCommit` for traceability. The plugin always records the project policy fingerprint.
- Callbacks continue while the panel is closed. After plugin or daemon restart, opening a project chat or panel reattaches the batch monitor. A dispatch in flight at restart is marked for review to avoid waking the chat twice.

## Require callbacks for managed jobs

Set `callbackOnly` in the project profile to opt in to Linux process and filesystem isolation. Declare the workspace-relative directories that will contain work in progress. List only the provider state directories it needs to write under the operator's home.

```json
{
  "version": 1,
  "name": "Example project",
  "reports": "build/reports",
  "callbackOnly": {
    "protectedPaths": ["build"],
    "writableState": [".codebuddy"]
  }
}
```

The daemon needs bubblewrap at `/usr/bin/bwrap`, Node.js at `/usr/bin/node`, and a password-protected TCP endpoint. On the exact provider profile used for the receiver, set `paseoTools.enabled: false` to close direct access to the daemon's host tools. Start a new receiver session after enabling the project profile. The guarded session has a private process view and temporary directory, and its view of the workspace is read-only with the declared live paths hidden. For Codex profiles the launch guard also turns off native shell tools. Keep separately configured provider tools and network services within the same trust boundary.

Start the command-only workflow or the project's managed acceptance template from the workbench and select the protected receiver. The host checks its live isolation before starting. Active progress and approvals stay on the workbench. On completion the executor publishes a concise summary in `.paseo/callback-results/` and sends one callback to the receiver. Guarded jobs use daemon-owned execution. Generic manually started external nodes and model nodes require a separate unconstrained workflow.

## Migration and development

Import a DSH or Workflow Desk template as JSON in the canvas. The importer preserves old roles and edges, maps old file nodes to task nodes, and keeps aliases attached to their original roles. Older Paseo EDA Workflow templates, history, and knowledge also have a workspace import action. A DSH template that depends on native Team, database, or a subgraph requires explicit migration before it can run. EDA applications can run through configured commands or external receipts.

The root directory contains the current Paseo plugin. Its two entries share the graph and receipt contracts with the scheduler. See [the implementation design](DESIGN.md) and [upstream attribution](third-party/README.md).

```sh
npm ci
npm run typecheck
npm test
paseo plugin install "$PWD"
```
