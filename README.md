# Workflow Desk for Paseo

Workflow Desk brings the original visual workflow model and the Paseo workflow panel into one plugin. The new version is designed for Paseo 0.18.1 and native Codex. It will manage workflow templates, runs, jobs, gates, and evidence inside a single workspace.

## What is in this repository

| Entry | Contents |
| --- | --- |
| [Workflow Desk design](DESIGN.md) | The unified graph and scheduler, the migration of both existing flows, workspace interactions, recovery, optional integrations, and release criteria. |
| [Existing Paseo plugin](paseo/eda-workflow/) | The implemented EDA workflow baseline for Paseo 0.17.1, including the drag-and-drop canvas, run panel, Codex integration, EDA jobs, knowledge, and tests. |
| [Build the baseline](paseo/eda-workflow/README.md#本地构建) | Instructions for preparing the older plugin from pinned upstream inputs and running its tests. |

The baseline comes from commit `471a52f98edb8425417f975e9b4429261cbc84b7` in the original working repository. Its source is tracked here so the implementation can be reviewed beside the design. The new Workflow Desk runtime and its Paseo 0.18.1 adaptation are still at the design stage.

## 中文

这里同时提供[已实现的 Paseo 插件源码](paseo/eda-workflow/)和[新版单插件设计](DESIGN.md)。新版将原 DSH Flow 的通用能力与现有 Paseo 画布和运行面板归入同一仓库。当前可构建的是 Paseo 0.17.1 的旧版基线，0.18.1 的通用版尚待实现。
