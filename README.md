# Workflow Desk for Paseo

A workspace panel for building and running visual workflows with native Paseo agents, local commands, external supervisors, and review gates. Keep multiple runs, job logs and evidence, and verified knowledge together in the workspace where work happens.

## Install

Use Paseo 0.18.1 or later and a configured provider, such as Codex or CodeBuddy. On the target daemon, enable plugins and install the repository:

```sh
paseo plugin add git:QGlint/paseo-workflow-desk
```

Click **看板** in the workspace header or the active chat's composer. Use **未完成**, **最近 10 个**, or **全部** to choose the workflows shown. Each dispatch parent stays visible above its child workflows. Sibling cards share a row and wrap when space runs out. Use the count on a parent card to collapse or expand its branch. Scroll to move through the board, or hold **Ctrl** while scrolling to zoom. Drag the background to pan and drag a card to adjust its position in the tab. Connections reroute around cards after a move. Open the conversation, mark the card as read, or open its flow directly on the card. **会话管理** shows flow controls beside a status list for switching child sessions in the same panel. Use **工作流知识库** to read workspace lessons and reference material.

## Plan and run a workflow

1. Discuss the project with a workspace agent. Ask it to use `wf_planning_context` to find saved roles and relevant lessons, then save the proposed graph with `wf_plan_workflow`. You can also use **草稿** on an ordinary conversation card to create an editable draft from its child sessions or its latest completed managed flow.
2. Review the graph in **会话管理**. Set roles, model selection, stage-specific prompts, subteams, initial team tasks, and retry limits. You can pin a saved role revision and give successive stages different prompts in the same idle Agent session by setting `reuseFrom` to the direct upstream stage. Save the reviewed template, choose a dispatch parent for Agent workflows, and start the run. Receipt-only and command-only workflows can start without a conversation. A run keeps its graph and resolved role revisions through completion.
3. Use the **团队** controls or `wf_team` to view node progress and retry counts, add or edit shared tasks, and leave messages for a subteam or a node. Tasks and messages stay with the run and appear in the next eligible stage's handoff. Messages themselves do not wake model sessions. The scheduler records actual node and gate results. The run owner can request pause, resume, or a retry of an eligible node with `wf_control_workflow`.
4. After investigating a problem, record the cause and a concrete improvement under **记录复盘**. The lesson keeps a link to the run and its recorded evidence. The next planning conversation can retrieve it with `wf_planning_context`.

Common workspace tools require Paseo tool injection and provider support. Guarded `callbackOnly` workers retain their isolated provider environment. Their run can still carry tasks, messages, results, and lessons in the panel.

## Run the example

1. In Settings → Plugins → Workflow Desk → 执行配置, register a command named `check`. Set its `executable` to the absolute path of Node.js on the daemon and its `args` to `["-e","console.log('local check passed')"]`.
2. Import [the combined gate template](examples/combined-gate.json) into the canvas and start it. A local command and an external job wait in parallel.
3. Choose the external job and submit `{"exitCode":0,"gate":"pass","summary":"External check passed"}`. A supervisor can instead call [the receipt helper](examples/submit-receipt.mjs) with the destination shown in the panel and a result JSON file.
4. When both jobs settle, approve the review node. The run finishes and its evidence stays available in the panel.

A command node refers to an execution profile chosen by the host operator. Per-node arguments require `allowNodeArgs: true` on that profile. Commands run on the daemon with the current workspace as their working directory, and the panel records the process, logs, exit code and expected evidence. External jobs record the tool exit and gate result separately. Set `exitCode: null` if the tool exit was not captured, and use `supervisor: { "exitCode": 143, "signal": "SIGTERM" }` for the wrapper result. With a passing gate and missing tool exit, the job stays in review. An external job can receive an evidence-backed review on its card while preserving its original receipt and dispatch history. A mirrored receipt is submitted at the daemon after its evidence is accessible inside the workspace. The same receipt can be submitted again without re-running the job.

Agent turns receive built-in instructions for verified results and evidence. Set additional instructions in the workflow template and per-role instructions on the node. The plugin injects them into managed Agent sessions and does not require a repository policy file. The optional notification on a join sends one compact result to the parent. Ordinary state changes update the panel. Run records and knowledge live in the daemon's plugin data directory. Workspaces with active runs are reconciled when the panel reconnects or a managed Agent reports after restart; a detached job with an unverified outcome is shown for review.

## Project tools in ordinary chats

Create `.paseo/workflow-desk.json` at the primary Git checkout to opt the project in. Its linked worktrees inherit the profile. Enable Paseo tool injection with `daemon.mcp.injectIntoAgents: true`. The profile is applied when a supported agent session opens, including sessions that have never opened the panel. Keep the profile's instructions under project control.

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

## Delegate a workflow and receive the result

From a normal workspace chat, use `wf_project_templates` to list project templates and templates saved from the workbench, then dispatch one with `wf_start_template`. The tool registers the run and returns its ID. Workflow Desk advances the nodes and sends one outcome callback to the registered chat. Use the same `roundKey` for managed retries or the same `runId` for ordinary retries. The workbench shows progress, evidence and approvals while the chat waits.

Set `callbackOnly` in the project profile to isolate model workers. Declare the directories that hold live work and the provider state directories the workers need under the operator's home.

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

The main chat keeps its normal provider, tools and workspace access. Select an explicit provider and model for each guarded Agent node. Use a provider profile that supports Paseo's launch wrapper and disables host tools with `paseoTools.enabled: false`. Model workers require bubblewrap at `/usr/bin/bwrap`, Node.js at `/usr/bin/node`, and a password-protected Paseo TCP endpoint. Each worker has a private process view and temporary directory, with a read-only workspace and the declared live paths hidden. The wrapper also disables the native Codex shell tool when that provider is selected. Keep other provider tools and network services within the same trust boundary.

Guarded workflows run jobs through host command profiles or the project's authorized acceptance stages. Agent nodes can review inputs and produce structured verdicts. Human workflow approvals happen on the board. Native provider permission prompts follow the configured provider mode. The plugin publishes a concise outcome in `.paseo/callback-results/` and sends the summary location to the main chat. The workbench can also start the same template with a selected callback recipient.

## Frozen decisions and external supervisors

Managed acceptance registers a candidate once per project and design scope. A second round name reuses the original run if the frozen revision, inputs, execution configuration, policy, and workflow agree. Set `acceptance.designScope` in the project profile to name the scope. The original recipient and job approvals remain attached to the run.

For independent external work, choose **登记外部批次** in the workbench, call `wf_register_external_batch` from a project chat, or use the `batch.register` RPC. Supply a design scope, a stable batch UUID, an acceptance configuration, frozen input paths, and every expected member. A second UUID for the same decision returns the existing manifest. A different member list for an existing decision is rejected. This interface registers an independent batch. Official acceptance stages still use their authorized handoffs.

Start each trusted supervisor from the registered checkout. Give it the manifest and its member name, and publish one atomic receipt to the member's `receiptFile`. Preserve the real command exit and supervisor result in separate fields when applicable. The manifest declares `deliveryOwner: "workflow-desk"`. A supervisor using this manifest publishes receipts and leaves conversation delivery to Workflow Desk. Intermediate receipts update the board. After all members settle, Workflow Desk creates a summary and one delivery record. Use [submit-receipt.mjs](examples/submit-receipt.mjs) for the portable receipt format.

For a workflow graph, use `delivery: "manual"` to hold automated decision messages for user approval. At a join, set `decisionRecipient` to `"owner"` or the ID of a directly upstream Agent node to request that session's assessment. An approval node still requires its own decision. Delegated flows otherwise deliver the end-of-round outcome to the registered chat.

## Delivery and continuation

The board distinguishes an available summary, a held delivery, a notification accepted by Paseo, and a matching conversation turn when Paseo supplies that evidence. Uncertain submissions enter review and require reconciliation through the conversation. Approval and handoff preserve the original decision and recipient in the delivery record. A short continuation starts a new session in the same workspace with only the saved handoff path. The handoff contains the frozen candidate, a bounded set of results, the next decision, and evidence locations.

When Paseo exposes its durable message queue API, a callback to an active native Codex turn uses steering. Other recipients use queued delivery. After `wf_start_template` returns, end the dispatch turn and let the callback drive the next action.

On Paseo 0.18, reopening the workbench or its recipient session after a daemon restart resumes watching receipts on disk. Already submitted deliveries retain their IDs and uncertain submissions stay in review.

Workflow Desk records provider, model, and reasoning selection when it registers a recipient or dispatches a node. Before automatic delivery it compares the recipient's current settings with that record. A mismatch holds the message until a user approves the current settings, selects another recipient, or starts a short continuation. For Paseo profiles whose agents should delegate without changing other sessions' settings, configure `paseoTools.disabledTools: ["update_agent"]` on the exact provider ID. This is a Paseo host-tool policy. The operator retains native UI controls. [Paseo provider tool policies](https://github.com/getpaseo/paseo/blob/v0.18.1/public-docs/mcp.md#limit-paseo-tools-by-provider)

## Migration and development

Import a DSH or Workflow Desk template as JSON in the canvas. The importer preserves old roles and edges, maps old file nodes to task nodes, and keeps aliases attached to their original roles. Older Paseo EDA Workflow templates, history, and knowledge also have a workspace import action. A DSH template that depends on native Team, database, or a subgraph requires explicit migration before it can run. EDA applications can run through configured commands or external receipts.

The root directory contains the current Paseo plugin. Its two entries share the graph and receipt contracts with the scheduler. See [the implementation design](DESIGN.md) and [upstream attribution](third-party/README.md).

```sh
npm ci
npm run typecheck
npm test
paseo plugin install "$PWD"
```
