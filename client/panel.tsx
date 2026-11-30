import { useAgent, useRpc, useSubscription, useTabState, useWorkspace, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { z } from "zod";
import { cancelJob, controlRun, importLegacy, readEvidence, readJob, receiptSchema, saveTemplate, startRun, submitReceipt, workspaceState, workspaceUpdates,
  type Graph, type Job, type Run, type Template } from "../shared/contracts.ts";
import { CanvasEditor, initialGraph } from "./canvas.tsx";
import { KnowledgePanel } from "./knowledge.tsx";
import { Action, Box, errorText, Field, Label, newId, Row, statusText } from "./ui.tsx";

const tabSchema = z.object({ view: z.enum(["runs", "canvas", "knowledge"]), runId: z.string().nullable() });
const defaultTab: z.infer<typeof tabSchema> = { view: "canvas", runId: null };
const views = { runs: "运行", canvas: "画布", knowledge: "知识库" } as const;

function JobDetail({ theme, workspaceId, job }: { theme: PluginWorkspacePanelProps["theme"]; workspaceId: string; job: Job }) {
  const read = useRpc(readJob);
  const cancel = useRpc(cancelJob);
  const submit = useRpc(submitReceipt);
  const [receipt, setReceipt] = useState("");
  const [page, setPage] = useState<{ file: "stdout.log" | "stderr.log"; text: string; offset: number; complete: boolean } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function perform(action: () => Promise<void>) {
    setBusy(true); setError("");
    try { await action(); }
    catch (problem) { setError(errorText(problem)); }
    finally { setBusy(false); }
  }

  function readPage(file: "stdout.log" | "stderr.log", offset = 0) {
    void perform(async () => {
      const result = await read({ workspaceId, jobId: job.id, file, offset });
      setPage({ file, text: result.text, offset: result.nextOffset, complete: result.complete });
    });
  }

  return <Box theme={theme}>
    <Label theme={theme} strong>{job.tool} · {statusText[job.status]}</Label>
    <Label theme={theme}>{`作业 ${job.id}`}</Label>
    <Label theme={theme}>{`主机 ${job.executionHost ?? "—"} · PID ${job.pid ?? "—"} · 退出码 ${job.receipt?.exitCode ?? "—"}`}</Label>
    {job.startedAt && <Label theme={theme} muted>{job.startedAt}</Label>}
    {job.receipt && <>
      <Label theme={theme}>{job.receipt.summary}</Label>
      {job.receipt.firstFailure && <Text selectable style={{ color: theme.colors.statusDanger }}>{job.receipt.firstFailure}</Text>}
      {job.receipt.evidence.map((path) => <Text key={path} selectable style={{ color: theme.colors.foreground }}>{path}</Text>)}
    </>}
    {job.type === "command" && <Row>
      <Action theme={theme} title="标准输出" disabled={busy} onPress={() => readPage("stdout.log")} />
      <Action theme={theme} title="错误输出" disabled={busy} onPress={() => readPage("stderr.log")} />
      {job.status === "running" && <Action theme={theme} title="取消作业" danger disabled={busy}
        onPress={() => void perform(async () => { await cancel({ workspaceId, jobId: job.id }); })} />}
    </Row>}
    {job.status === "waiting" && <>
      <Label theme={theme} muted>Supervisor 可原子写入这份收据路径。</Label>
      <Text selectable style={{ color: theme.colors.foreground }}>{job.receiptFile}</Text>
      <Field theme={theme} label="收据 JSON" multiline value={receipt} onChangeText={setReceipt} />
      <Action theme={theme} title="提交收据" disabled={busy || !receipt.trim()} onPress={() => void perform(async () => {
        await submit({ workspaceId, jobId: job.id, receipt: receiptSchema.parse(JSON.parse(receipt)) });
      })} />
    </>}
    {page && <>
      <Label theme={theme} strong>{page.file}</Label>
      <Text selectable style={{ color: theme.colors.foreground, fontFamily: "monospace", fontSize: 12 }}>{page.text || "暂无输出"}</Text>
      <Row>
        <Action theme={theme} title="刷新日志" disabled={busy} onPress={() => readPage(page.file)} />
        {!page.complete && <Action theme={theme} title="下一页" disabled={busy} onPress={() => readPage(page.file, page.offset)} />}
      </Row>
    </>}
    {error && <Label theme={theme}>{error}</Label>}
  </Box>;
}

function RunDetail({ theme, workspaceId, navigation, run, jobs }: Pick<PluginWorkspacePanelProps, "theme" | "workspaceId" | "navigation"> & {
  run: Run; jobs: Job[];
}) {
  const control = useRpc(controlRun);
  const readArtifact = useRpc(readEvidence);
  const [artifact, setArtifact] = useState<{ path: string; text: string; nextOffset: number; size: number; binary: boolean } | null>(null);
  const [nodeId, setNode] = useState<string | null>(null);
  const [attemptId, setAttempt] = useState<number | null>(null);
  const [jobId, setJob] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const activeNode = run.nodes.find((node) => node.id === nodeId)
    ?? run.nodes.find((node) => ["dispatching", "running", "review"].includes(node.status))
    ?? [...run.nodes].reverse().find((node) => node.attempts.length)
    ?? run.nodes[0];
  const attempt = activeNode?.attempts.find((value) => value.number === attemptId) ?? activeNode?.attempts.at(-1);
  const attention = useAgent(attempt?.agentId ?? run.parentId, (agent) => agent.attentionReason);
  const nodeJobs = attempt ? jobs.filter((job) => job.id === attempt.jobId) : [];
  const job = nodeJobs.find((record) => record.id === jobId) ?? nodeJobs[0];

  async function act(action: "pause" | "resume" | "retry" | "approve" | "reject" | "cancel") {
    setError(""); setBusy(true);
    try { await control({ workspaceId, runId: run.id, action, nodeId: activeNode?.id }); }
    catch (problem) { setError(errorText(problem)); }
    finally { setBusy(false); }
  }

  async function showEvidence(path: string, offset = 0) {
    if (!activeNode) return;
    setError("");
    try { setArtifact({ path, ...await readArtifact({ workspaceId, runId: run.id, nodeId: activeNode.id, path, offset }) }); }
    catch (problem) { setError(errorText(problem)); }
  }

  return <View style={{ gap: 12 }}>
    <Box theme={theme}>
      <Label theme={theme} strong>{run.template.graph.name} · {statusText[run.status]}</Label>
      <Label theme={theme} muted>{`模板版本 ${run.template.revision} · ${run.createdAt}`}</Label>
      {run.context?.revision && <Text selectable style={{ color: theme.colors.foreground }}>{run.context.revision}</Text>}
      <Row>
        {["running", "paused", "review"].includes(run.status) && <Action theme={theme} title="取消运行" danger disabled={busy} onPress={() => void act("cancel")} />}
        {run.status === "running" && <Action theme={theme} title="暂停派发" disabled={busy} onPress={() => void act("pause")} />}
        {run.status === "paused" && <Action theme={theme} title="继续派发" disabled={busy} onPress={() => void act("resume")} />}
        {navigation && <Action theme={theme} title="打开父 Agent" onPress={() => navigation.openAgent({ agentId: run.parentId })} />}
      </Row>
    </Box>
    <Label theme={theme} strong>节点</Label>
    <Row>{run.nodes.map((node) => <Action key={node.id} theme={theme} selected={node.id === activeNode?.id}
      title={`${run.template.graph.nodes.find(({ id }) => id === node.id)?.data.label ?? node.id} · ${statusText[node.status]}`}
      onPress={() => { setNode(node.id); setAttempt(null); setJob(null); setArtifact(null); }} />)}</Row>
    {activeNode?.status === "approval" && <Row>
      <Action theme={theme} title="批准" disabled={busy} onPress={() => void act("approve")} />
      <Action theme={theme} title="拒绝" danger disabled={busy} onPress={() => void act("reject")} />
    </Row>}
    {activeNode?.output && <Label theme={theme}>{activeNode.output}</Label>}
    {activeNode?.evidence.map((path) => <Row key={path}>
      <Text selectable style={{ color: theme.colors.foreground }}>{path}</Text>
      <Action theme={theme} title="查看证据" onPress={() => void showEvidence(path)} />
    </Row>)}
    {artifact && <Box theme={theme}>
      <Label theme={theme} strong>{artifact.path} · {artifact.size} bytes</Label>
      <Text selectable style={{ color: theme.colors.foreground, fontFamily: "monospace" }}>{artifact.binary ? "二进制文件，请按路径打开。" : artifact.text}</Text>
      <Row>
        {!artifact.binary && artifact.nextOffset < artifact.size &&
          <Action theme={theme} title="下一页" onPress={() => void showEvidence(artifact.path, artifact.nextOffset)} />}
        <Action theme={theme} title="收起证据" onPress={() => setArtifact(null)} />
      </Row>
    </Box>}
    {Object.values(run.notifications).includes("review") && <Label theme={theme}>有通知待核对。</Label>}
    {activeNode?.status === "review" && <Row><Action theme={theme} title="重试待核对节点" disabled={busy} onPress={() => void act("retry")} /></Row>}
    {activeNode?.issue && <Label theme={theme}>{activeNode.issue}</Label>}
    {error && <Label theme={theme}>{error}</Label>}
    {activeNode && activeNode.attempts.length > 1 && <Row>
      {activeNode.attempts.map((value) => <Action key={value.number} theme={theme} title={`尝试 ${value.number}`}
        selected={attempt?.number === value.number} onPress={() => { setAttempt(value.number); setJob(null); }} />)}
    </Row>}
    {attempt?.agentId && <Box theme={theme}>
      <Label theme={theme} strong>Agent 输出</Label>
      <Label theme={theme} muted>{attempt.agentId}</Label>
      {attention === "permission" && <Label theme={theme}>正在等待原生 Agent 会话中的权限确认。</Label>}
      {navigation && <Row><Action theme={theme} title="打开 Agent" onPress={() => navigation.openAgent({ agentId: attempt.agentId! })} /></Row>}
      <Text selectable style={{ color: theme.colors.foreground }}>{attempt.result?.output || "等待轮次输出…"}</Text>
    </Box>}
    {nodeJobs.length > 0 && <>
      <Label theme={theme} strong>作业</Label>
      <Row>{nodeJobs.map((record) => <Action key={record.id} theme={theme} title={`${record.tool} · ${record.id.slice(0, 8)}`}
        selected={job?.id === record.id} onPress={() => setJob(record.id)} />)}</Row>
    </>}
    {job && <JobDetail key={job.id} theme={theme} workspaceId={workspaceId} job={job} />}
  </View>;
}

export function Panel({ theme, layout, workspaceId, host, tab, navigation }: PluginWorkspacePanelProps) {
  const workspaceName = useWorkspace(workspaceId, (workspace) => workspace.title || workspace.name);
  const [tabState, setTabState] = useTabState(tab, tabSchema, defaultTab);
  const getState = useRpc(workspaceState);
  const save = useRpc(saveTemplate);
  const migrate = useRpc(importLegacy);
  const [migration, setMigration] = useState("");
  const start = useRpc(startRun);
  const snapshot = useQuery({ queryKey: ["workflow-desk", host.id, workspaceId], queryFn: () => getState({ workspaceId }) });
  const refresh = () => { void snapshot.refetch(); };
  useSubscription(workspaceUpdates, { workspaceId }, refresh);

  const [template, setTemplate] = useState<Template | null>(null);
  const [draft, setDraft] = useState<Graph>(() => initialGraph());
  const [dirty, setDirty] = useState(false);
  const [parentId, setParentId] = useState<string | null>(null);
  const request = useRef<{ selection: string; id: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const currentRun = snapshot.data?.runs.find((run) => run.id === tabState.runId) ?? snapshot.data?.runs[0];
  const parents = snapshot.data?.parents ?? [];
  const parent = parents.find(({ id }) => id === parentId) ?? parents[0];

  function changeDraft(graph: Graph) {
    setDraft(graph); setDirty(true); tab.setModified(true);
  }
  function selectTemplate(record: Template | null) {
    setTemplate(record); setDraft(record?.graph ?? initialGraph()); setDirty(false); tab.setModified(false);
  }
  async function perform(action: () => Promise<void>) {
    setBusy(true); setError("");
    try { await action(); refresh(); }
    catch (problem) { setError(errorText(problem)); }
    finally { setBusy(false); }
  }

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ padding: layout.compact ? 12 : 20, gap: 14 }}>
      <Row>
        <Label theme={theme} strong>{workspaceName ?? "当前工作区"}</Label>
        <Action theme={theme} title="刷新" disabled={snapshot.isFetching} onPress={refresh} />
      </Row>
      <Row>
        {(Object.keys(views) as (keyof typeof views)[]).map((view) => <Action key={view} theme={theme} title={views[view]}
          selected={tabState.view === view} onPress={() => { setError(""); setTabState({ ...tabState, view }); }} />)}
      </Row>
      {snapshot.error && <Label theme={theme}>{errorText(snapshot.error)}</Label>}
      {error && <Label theme={theme}>{error}</Label>}
      {tabState.view === "canvas" && <>
        <Row>
          <Action theme={theme} title="导入旧版工作区" disabled={busy} onPress={() => void perform(async () => {
            const counts = await migrate({ workspaceId });
            setMigration(`已导入模板 ${counts.templates}、历史运行 ${counts.runs}、知识目录 ${counts.knowledge}`);
          })} />
          <Action theme={theme} title="新建模板" disabled={dirty} onPress={() => selectTemplate(null)} />
          {(snapshot.data?.templates ?? []).map((record) => <Action key={record.id} theme={theme} title={record.graph.name}
            selected={record.id === template?.id} disabled={dirty} onPress={() => selectTemplate(record)} />)}
        </Row>
        {migration && <Label theme={theme}>{migration}</Label>}
        <CanvasEditor key={template?.id ?? "new"} theme={theme} graph={draft} change={changeDraft} />
        <Row>
          <Action theme={theme} title="保存模板" disabled={busy} onPress={() => void perform(async () => {
            selectTemplate(await save({ workspaceId, graph: draft, templateId: template?.id, revision: template?.revision }));
          })} />
          {dirty && <Action theme={theme} title="放弃本次编辑" onPress={() => selectTemplate(template)} />}
        </Row>
        <Box theme={theme}>
          <Label theme={theme} strong>选择父 Codex Agent</Label>
          {parents.length ? <Row>{parents.map((value) => <Action theme={theme} key={value.id} title={value.title}
            selected={value.id === parent?.id} onPress={() => setParentId(value.id)} />)}</Row> :
            <Label theme={theme} muted>在当前工作区打开一个 Codex 会话后刷新。</Label>}
          <Row><Action theme={theme} title="运行已保存模板" disabled={busy || dirty || !template || !parent} onPress={() => void perform(async () => {
            if (!template || !parent) return;
            const selection = `${template.id}:${template.revision}:${parent.id}`;
            const runId = request.current?.selection === selection ? request.current.id : newId();
            request.current = { selection, id: runId };
            const run = await start({ workspaceId, runId, templateId: template.id, revision: template.revision, parentId: parent.id });
            request.current = null;
            setTabState({ view: "runs", runId: run.id });
          })} /></Row>
        </Box>
      </>}
      {tabState.view === "runs" && <>
        <Row>{snapshot.data?.runs.map((run) => <Action key={run.id} theme={theme}
          title={`${run.template.graph.name} · ${run.id.slice(0, 8)} · ${statusText[run.status]}`}
          selected={run.id === currentRun?.id} onPress={() => setTabState({ view: "runs", runId: run.id })} />)}</Row>
        {currentRun
          ? <RunDetail key={currentRun.id} theme={theme} workspaceId={workspaceId} navigation={navigation} run={currentRun} jobs={snapshot.data?.jobs ?? []} />
          : <Label theme={theme} muted>{snapshot.isPending ? "正在读取运行…" : "在画布保存并启动模板后，运行会出现在这里。"}</Label>}
      </>}
      {tabState.view === "knowledge" && <KnowledgePanel theme={theme} workspaceId={workspaceId} />}
    </ScrollView>
  );
}
