# 工作流与 EDA

适用于 Paseo **0.17.1** 和原生 Codex。插件在当前工作区管理画布、多个工作流运行、EDA 作业以及知识库。

## 本地构建

使用 Node.js 22.18 或更高版本。此目录保存原实现的源码。独立检出本仓库时，先从固定版本准备旧版构建所需的上游文件。以下命令在本仓库根目录执行。

```bash
upstream_commit=bc47b2d1c7f43a645330f3ce0f3bc467174d975c
upstream_dir="$(mktemp -d)"
archive_root="custom-dsh-plugin-$upstream_commit"
curl -fsSL "https://codeload.github.com/Little-W/custom-dsh-plugin/tar.gz/$upstream_commit" |
  tar -xz -C "$upstream_dir" --strip-components=1 \
    "$archive_root/plugins/visual-workflow/lib" \
    "$archive_root/plugins/visual-workflow/LICENSE" \
    "$archive_root/plugins/eda-project/index.js" \
    "$archive_root/plugins/eda-tools/eda-mcp.js"
export EDA_WORKFLOW_UPSTREAM_PLUGINS="$upstream_dir/plugins"
cd paseo/eda-workflow
```

```sh
npm ci
npm run typecheck
npm test
paseo plugin install "$PWD"
```

构建读取固定版本的图校验、知识服务、EDA 执行器和脚本生成器，将使用的部分放入本地 `server/vendor/`。安装运行时无需 DSH。保留上游临时目录供任何重复构建使用。更改源码后先重新构建，再运行 `paseo plugin reload eda-workflow`。

## 使用

1. 在目标工作区打开一个已选择模型的 Codex 会话。通过命令中心的「打开工作流与 EDA」打开面板。
2. 在「画布」新建或导入 DSH 流程。拖动卡片布局，选择来源节点、连线类型与目标节点。保存后选择父 Codex Agent 并运行。在「运行」中切换运行、节点、尝试和作业。
3. 在插件设置配置允许启动的 EDA 命令。需要运行 EDA 的角色可在画布开启 EDA 工具。已有 DSH EDA 项目可在「EDA 项目」导入或编辑 JSON，生成脚本、输入快照和执行清单。
4. 在「知识库」保存可复用的技能或已验证错误教训，按关键词检索。受管理的 Codex 节点可调用 `wf_knowledge_recall` 和 `wf_knowledge_capture`。同名生成技能的显式覆盖入口在面板。

首版运行支持无环流程、角色、阶段、任务上下文与通过／失败分支。包含 Team、子图、数据库或内容条件的导入模板可以查看，需调整到首版支持的节点和连线才能运行。节点使用所选父 Agent 的 Codex 模型和模式。工具许可由原生 Agent 会话处理。暂停发生在节点边界。遇到证据不足的尝试时，先检查原 Agent 和作业，再使用「重试待核对节点」。

运行、模板、项目配置与知识位于 daemon 的 `PASEO_HOME/plugin-data/eda-workflow/`，按工作区分开。EDA 快照在工作区的 `eda-scripts/`，作业目录在 `eda-jobs/`。只给受信任的工作流配置真实 EDA 可执行文件。作业显示的 PID 是程序启动进程，取消由拥有该进程的执行器确认。失去执行器后的进程需要在原主机核对。
