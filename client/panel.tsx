import { useAgent, useAgents, usePaseo, useRpc, useSubscription, useTabState, useWorkspace, type AgentRef, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { z } from "zod";
import { cancelJob, controlRun, createFlowDraft, importLegacy, readEvidence, readJob, receiptSchema, reviewReceipt, saveTemplate, startRun, submitReceipt, workspaceState, workspaceUpdates,
  type BatchView, type Delivery, type Graph, type Job, type Run, type Template, type WorkspaceState } from "../shared/contracts.ts";
import { effectiveReceipt } from "../shared/receipt-outcome.ts";
import { ActivityBoard } from "./activity.tsx";
import { BatchDetail, callbackStatusText } from "./batch-detail.tsx";
import { DeliveryCard, deliveryLabels, modelLabel } from "./delivery.tsx";
import { RegisterBatch } from "./register-batch.tsx";
import { useWorkspaceAgentSelection } from "./selection.ts";
import { CanvasEditor, GraphCanvas, initialGraph, starterGraph, type CardDetail } from "./canvas.tsx";
import { KnowledgePanel } from "./knowledge.tsx";
import { TeamSetup, TeamWork } from "./team.tsx";
import { ParentAgentLink, withDispatchParent } from "./parent.tsx";
import { Action, Box, errorText, Field, Label, newId, Row, statusText } from "./ui.tsx";

const tabSchema = z.object({
  section: z.enum(["board", "canvas", "knowledge", "detail"]).default("board"),
  runId: z.string().nullable(),
  templateId: z.string().nullable().default(null),
  filter: z.enum(["pending", "recent", "all"]).default("pending"),
  read: z.record(z.string(), z.string()).default({}),
  collapsed: z.array(z.string()).default([]),
  positions: z.record(z.string(), z.object({ x: z.number(), y: z.number() })).default({}),
});
const defaultTab: z.infer<typeof tabSchema> = { section: "board", runId: null, templateId: null, filter: "pending", read: {}, collapsed: [], positions: {} };

function JobDetail({ theme, workspaceId, job }: { theme: PluginWorkspacePanelProps["theme"]; workspaceId: string; job: Job }) {
  const read = useRpc(readJob);
  const cancel = useRpc(cancelJob);
  const submit = useRpc(submitReceipt);
  const review = useRpc(reviewReceipt);
  const result = effectiveReceipt(job);
  const [receipt, setReceipt] = useState("");
  const [reviewing, setReviewing] = useState(false);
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
    <Label theme={theme}>{`主机 ${job.executionHost ?? "—"} · PID ${job.pid ?? "—"}`}</Label>
    {job.startedAt && <Label theme={theme} muted>{job.startedAt}</Label>}
    {result && <>
      <Label theme={theme}>{`验收门禁 ${{ pass: "通过", fail: "失败", unknown: "待核对" }[result.gate]}`}</Label>
      <Label theme={theme}>{`${result.processName ?? "工具"}退出 ${result.exitCode ?? result.signal ?? "未取得退出码"}${result.exitCode !== null && result.signal ? ` · ${result.signal}` : ""}`}</Label>
      {result.supervisor && <Label theme={theme} muted>{`外层执行器退出 ${result.supervisor.exitCode ?? "未取得退出码"}${result.supervisor.signal ? ` · ${result.supervisor.signal}` : ""}`}</Label>}
      <Label theme={theme}>{result.summary}</Label>
      {result.firstFailure && <Text selectable style={{ color: theme.colors.statusDanger }}>{result.firstFailure}</Text>}
      {result.evidence.map((path) => <Text key={path} selectable style={{ color: theme.colors.foreground }}>{path}</Text>)}
      {job.receiptReview && <Label theme={theme} muted>{`复核于 ${job.receiptReview.reviewedAt} · 原始回执退出码 ${job.receipt?.exitCode ?? "—"} · 原门禁 ${job.receipt?.gate}`}</Label>}
    </>}
    {job.type === "external" && result && ["failed", "review"].includes(job.status) && <>
      <Action theme={theme} title={reviewing ? "收起复核" : "核对回执"}
        onPress={() => { if (!reviewing) setReceipt(JSON.stringify(result, null, 2)); setReviewing(!reviewing); }} />
      {reviewing && <>
        <Field theme={theme} label="复核回执 JSON" multiline value={receipt} onChangeText={setReceipt} />
        <Action theme={theme} title="保存复核" disabled={busy} onPress={() => void perform(async () => {
          await review({ workspaceId, jobId: job.id, receipt: receiptSchema.parse(JSON.parse(receipt)) });
          setReviewing(false);
        })} />
      </>}
    </>}
    {job.type === "command" && <Row>
      <Action theme={theme} title="标准输出" disabled={busy} onPress={() => readPage("stdout.log")} />
      <Action theme={theme} title="错误输出" disabled={busy} onPress={() => readPage("stderr.log")} />
      {job.status === "running" && <Action theme={theme} title="取消作业" danger disabled={busy}
        onPress={() => void perform(async () => { await cancel({ workspaceId, jobId: job.id }); })} />}
    </Row>}
    {job.type === "external" && ["waiting", "running"].includes(job.status) && <>
      <Label theme={theme} muted>外部作业交接文件</Label>
      <Text selectable style={{ color: theme.colors.foreground }}>{job.directory}/handoff.json</Text>
      <Label theme={theme} muted>退出回执路径</Label>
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

function RunDetail({ theme, workspaceId, navigation, run, jobs, initialNodeId, initialAttempt, deliveries = [], recipients = [] }: Pick<PluginWorkspacePanelProps, "theme" | "workspaceId" | "navigation"> & {
  run: Run; jobs: Job[]; initialNodeId?: string; initialAttempt?: number; deliveries?: Delivery[]; recipients?: WorkspaceState["parents"];
}) {
  const control = useRpc(controlRun);
  const readArtifact = useRpc(readEvidence);
  const [artifact, setArtifact] = useState<{ path: string; text: string; nextOffset: number; size: number; binary: boolean } | null>(null);
  const [nodeId, setNode] = useState<string | null>(initialNodeId ?? null);
  const [attemptId, setAttempt] = useState<number | null>(initialAttempt ?? null);
  const [jobId, setJob] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const activeNode = run.nodes.find((node) => node.id === nodeId)
    ?? run.nodes.find((node) => ["dispatching", "running", "review", "approval"].includes(node.status))
    ?? [...run.nodes].reverse().find((node) => node.attempts.length)
    ?? run.nodes[0];
  const attempt = activeNode?.attempts.find((value) => value.number === attemptId) ?? activeNode?.attempts.at(-1);
  const retryLimit = run.template.graph.nodes.find(({ id }) => id === activeNode?.id)?.data.retryLimit;
  const attention = useAgent(attempt?.agentId ?? run.parentId ?? "", (agent) => agent.attentionReason);
  const parentTitle = useAgent(run.parentId ?? "", (agent) => agent.title);
  const dispatch = run.parentId ? withDispatchParent(run.template.graph, parentTitle || run.parentId,
    run.template.graph.nodes.filter(({ kind }) => kind === "start").map(({ id }) => id)) : undefined;
  const cards = new Map<string, CardDetail>(run.nodes.map((node) => [node.id, { summary: node.issue ?? node.output }]));
  if (dispatch) cards.set(dispatch.id, { badge: "父代理" });
  const nodeJobs = attempt ? jobs.filter((job) => job.id === attempt.jobId) : [];
  const job = nodeJobs.find((record) => record.id === jobId) ?? nodeJobs[0];

  function selectNode(id: string) {
    setNode(id); setAttempt(null); setJob(null); setArtifact(null);
  }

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
      {run.parentId ? <ParentAgentLink theme={theme} navigation={navigation} parentId={run.parentId} />
        : run.template.graph.nodes.some(({ kind }) => kind === "agent" || kind === "parent") &&
          <Label theme={theme} muted>原运行未记录父代理。</Label>}
      <Label theme={theme} muted>{`模板版本 ${run.template.revision} · ${run.createdAt}`}</Label>
      {run.acceptance && <Label theme={theme} muted>{`设计轮次 ${run.acceptance.key}`}</Label>}
      {run.context?.revision && <Text selectable style={{ color: theme.colors.foreground }}>{run.context.revision}</Text>}
      <Row>
        {["running", "paused", "review"].includes(run.status) && <Action theme={theme} title="取消运行" danger disabled={busy} onPress={() => void act("cancel")} />}
        {run.status === "running" && <Action theme={theme} title="暂停派发" disabled={busy} onPress={() => void act("pause")} />}
        {run.status === "paused" && <Action theme={theme} title="继续派发" disabled={busy} onPress={() => void act("resume")} />}
      </Row>
    </Box>
    <GraphCanvas theme={theme} graph={dispatch?.graph ?? run.template.graph} selected={activeNode?.id ?? null}
      select={(id) => {
        if (id !== dispatch?.id) selectNode(id);
        else if (run.parentId) navigation?.openAgent({ agentId: run.parentId });
      }}
      states={new Map(run.nodes.map((node) => [node.id, node.status]))} cards={cards} />
    <TeamWork theme={theme} workspaceId={workspaceId} run={run} nodeId={activeNode?.id} />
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
    {!deliveries.length && Object.values(run.notifications).includes("review") && <Label theme={theme}>有通知待核对。</Label>}
    {deliveries.map((delivery) => <DeliveryCard key={delivery.id} theme={theme} workspaceId={workspaceId} delivery={delivery} recipients={recipients} />)}
    {activeNode && <Label theme={theme} muted>{`已重试 ${Math.max(0, activeNode.attempts.length - 1)}${retryLimit === undefined ? " 次" : ` / ${retryLimit} 次`}`}</Label>}
    {activeNode?.status === "review" && <Row><Action theme={theme} title="重试待核对节点"
      disabled={busy || (retryLimit !== undefined && activeNode.attempts.length > retryLimit)} onPress={() => void act("retry")} /></Row>}
    {activeNode?.issue && <Label theme={theme}>{activeNode.issue}</Label>}
    {error && <Label theme={theme}>{error}</Label>}
    {activeNode && activeNode.attempts.length > 1 && <Row>
      {activeNode.attempts.map((value) => <Action key={value.number} theme={theme} title={`尝试 ${value.number}`}
        selected={attempt?.number === value.number} onPress={() => { setAttempt(value.number); setJob(null); }} />)}
    </Row>}
    {attempt?.agentId && <Box theme={theme}>
      <Label theme={theme} strong>Agent 输出</Label>
      <Label theme={theme} muted>{attempt.agentId}</Label>
      {attempt.model && <Label theme={theme} muted>{`派发模型 ${modelLabel(attempt.model)}`}</Label>}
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

type AgentFlow = { id: string; name: string; label: string; createdAt: string; priority: number } & (
  { run: Run; nodeId?: string; attempt?: number } | { batch: BatchView }
);
type AgentFlowsProps = Pick<PluginWorkspacePanelProps, "theme" | "workspaceId" | "navigation"> & { agentId: string };

function AgentFlows({ theme, workspaceId, navigation, agentId, data }: AgentFlowsProps & { data?: WorkspaceState }) {
  const [selectedId, select] = useState<string | null>(null);
  const agent = useAgent(agentId, ({ parentAgentId, title }) => ({ parentAgentId, title }));
  const flows = useMemo(() => {
    const options: AgentFlow[] = [];
    if (!data) return options;
    const delivered = new Set(data.deliveries.filter(({ recipient }) => recipient === agentId).map(({ source, sourceId }) => `${source}:${sourceId}`));
    for (const run of data.runs) {
      const owned = run.parentId === agentId || delivered.has(`run:${run.id}`);
      const node = owned ? undefined : run.nodes.filter(({ attempts }) => attempts.some((attempt) => attempt.agentId === agentId)).at(-1);
      if (!owned && !node) continue;
      const role = node && run.template.graph.nodes.find(({ id }) => id === node.id)?.data.label;
      const active = ["running", "paused", "review", "canceling"].includes(run.status);
      options.push({ id: `run:${run.id}`, name: run.template.graph.name, createdAt: run.createdAt,
        label: [role, statusText[run.status]].filter(Boolean).join(" · "), priority: (owned ? 0 : 2) + Number(!active),
        run, nodeId: node?.id, attempt: node?.attempts.find((attempt) => attempt.agentId === agentId)?.number });
    }
    for (const batch of data.batches.filter(({ recipient, batchId }) => recipient === agentId || delivered.has(`batch:${batchId}`))) {
      const delivery = data.deliveries.find((record) => record.source === "batch" && record.sourceId === batch.batchId);
      options.push({ id: `batch:${batch.batchId}`, name: batch.label, createdAt: batch.createdAt,
        label: delivery ? deliveryLabels[delivery.status] : callbackStatusText[batch.status], priority: Number(batch.status === "sent"), batch });
    }
    return options.sort((a, b) => a.priority - b.priority || b.createdAt.localeCompare(a.createdAt));
  }, [agentId, data]);
  const selected = flows.find(({ id }) => id === selectedId) ?? flows[0];
  const ancestry = agent?.parentAgentId ? <ParentAgentLink theme={theme} navigation={navigation} parentId={agent.parentAgentId} /> : null;
  if (!selected || !data) return <Box theme={theme}>
    <Label theme={theme} strong>{agent?.title || agentId}</Label>
    {ancestry}
    <Label theme={theme} muted>{data ? "此会话暂无受管工作流。" : "正在读取此会话的流程。"}</Label>
  </Box>;
  const nameCounts = new Map<string, number>();
  for (const flow of flows) nameCounts.set(flow.name, (nameCounts.get(flow.name) ?? 0) + 1);
  return <View style={{ gap: 10 }}>
    <Label theme={theme} strong>会话流程</Label>
    {"run" in selected && selected.run.parentId === agent?.parentAgentId ? null : ancestry}
    {flows.length > 1 && <Row>{flows.map((flow) => <Action key={flow.id} theme={theme} selected={flow.id === selected.id}
      title={`${flow.name}${nameCounts.get(flow.name)! > 1 ? ` ${flow.id.split(":")[1].slice(0, 8)}` : ""} · ${flow.label}`}
      onPress={() => select(flow.id)} />)}</Row>}
    {"run" in selected
      ? <RunDetail key={selected.id} theme={theme} navigation={navigation} workspaceId={selected.run.workspaceId ?? workspaceId}
        run={selected.run} jobs={data.jobs} initialNodeId={selected.nodeId} initialAttempt={selected.attempt}
        deliveries={data.deliveries.filter((entry) => entry.source === "run" && entry.sourceId === selected.run.id)}
        recipients={selected.run.workspaceId && selected.run.workspaceId !== workspaceId ? [] : data.parents} />
      : <BatchDetail key={selected.id} theme={theme} navigation={navigation} workspaceId={workspaceId} batch={selected.batch} recipients={data.parents}
        delivery={data.deliveries.find((entry) => entry.source === "batch" && entry.sourceId === selected.batch.batchId)} />}
  </View>;
}

function useWorkspaceSnapshot(hostId: string, workspaceId: string) {
  const getState = useRpc(workspaceState);
  const snapshot = useQuery({ queryKey: ["workflow-desk", hostId, workspaceId], queryFn: () => getState({ workspaceId }), gcTime: 0 });
  const refresh = () => { void snapshot.refetch(); };
  useSubscription(workspaceUpdates, { workspaceId }, refresh);
  return { snapshot, refresh };
}

function LinkedAgentFlows({ hostId, ...props }: AgentFlowsProps & { hostId: string }) {
  const { snapshot } = useWorkspaceSnapshot(hostId, props.workspaceId);
  if (snapshot.error) return <Label theme={props.theme}>{errorText(snapshot.error)}</Label>;
  return <AgentFlows {...props} data={snapshot.data} />;
}

function AgentRailRow({ theme, reference, selected, depth, isParent, choose }: {
  theme: PluginWorkspacePanelProps["theme"]; reference: AgentRef; selected: boolean; depth: number; isParent: boolean; choose(id: string, workspaceId: string): void;
}) {
  const agent = useAgent(reference, ({ title, status, attentionReason, workspaceId, parentAgentId }) =>
    ({ title, status, attentionReason, workspaceId, parentAgentId }));
  if (!agent) return null;
  const color = agent.attentionReason === "permission" ? theme.colors.statusWarning : agent.status === "error" ? theme.colors.statusDanger
    : ["running", "initializing"].includes(agent.status) ? theme.colors.accent : agent.attentionReason === "finished" ? theme.colors.statusSuccess : theme.colors.foregroundMuted;
  return <Pressable accessibilityRole="button" accessibilityState={{ selected }} onPress={() => choose(reference.id, agent.workspaceId)}
    accessibilityLabel={`${agent.title || reference.id} · ${isParent ? "父代理" : agent.parentAgentId ? "子代理" : "会话"}`}
    style={{ flexDirection: "row", gap: 8, alignItems: "center", padding: 8, marginLeft: Math.min(depth, 5) * 10,
      borderRadius: 7, backgroundColor: selected ? theme.colors.surface2 : undefined }}>
    <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: color }} />
    <Text numberOfLines={1} style={{ color: theme.colors.foreground, flex: 1 }}>{agent.title || reference.id}</Text>
    {isParent && <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>父代理</Text>}
  </Pressable>;
}

function AgentRail({ theme, host, workspaceId, selected, dispatchers, choose }: {
  theme: PluginWorkspacePanelProps["theme"]; host: string; workspaceId: string; selected?: string; dispatchers: Set<string>;
  choose(id: string, workspaceId: string): void;
}) {
  const agents = useAgents({ hosts: [host], where: ({ background }) => !background, groupBy: ({ parentAgentId }) => parentAgentId ?? "", orderBy: ["lastActivityAt", "desc"] });
  const local = useAgents({ hosts: [host], where: (agent) => agent.workspaceId === workspaceId && !agent.background, orderBy: ["lastActivityAt", "desc"] });
  const children = new Map(agents.map(({ key, items }) => [key, items]));
  const parents = new Map(agents.flatMap(({ key, items }) => key ? items.map(({ id }) => [id, key] as const) : []));
  const refs = new Map(agents.flatMap(({ items }) => items.map((ref) => [ref.id, ref] as const)));
  const eligible = new Set<string>();
  const pending = [...local];
  for (const ref of pending) {
    if (eligible.has(ref.id)) continue;
    eligible.add(ref.id);
    pending.push(...(children.get(ref.id) ?? []));
  }
  const roots = new Map<string, AgentRef>();
  for (const id of new Set([...eligible, ...dispatchers])) {
    let root = refs.get(id);
    if (!root) continue;
    const seenParents = new Set<string>();
    while (!seenParents.has(root.id)) {
      seenParents.add(root.id);
      eligible.add(root.id);
      const ancestor = refs.get(parents.get(root.id) ?? "");
      if (!ancestor) break;
      root = ancestor;
    }
    roots.set(root.id, root);
  }
  const seen = new Set<string>();
  const items: { reference: AgentRef; depth: number }[] = [];
  function add(reference: AgentRef, depth: number) {
    if (seen.has(reference.id) || !eligible.has(reference.id)) return;
    seen.add(reference.id);
    items.push({ reference, depth });
    for (const child of children.get(reference.id) ?? []) add(child, depth + 1);
  }
  for (const root of roots.values()) add(root, 0);
  return <>
    <Label theme={theme} strong>会话</Label>
    {items.map(({ reference, depth }) => <AgentRailRow key={reference.key} theme={theme} reference={reference} depth={depth}
      isParent={dispatchers.has(reference.id) || Boolean(children.get(reference.id)?.length)} selected={reference.id === selected} choose={choose} />)}
  </>;
}

export function Panel({ theme, layout, workspaceId, host, tab, navigation }: PluginWorkspacePanelProps) {
  const workspaceName = useWorkspace(workspaceId, (workspace) => workspace.title || workspace.name);
  const [tabState, setTabState] = useTabState(tab, tabSchema, defaultTab);
  const save = useRpc(saveTemplate);
  const migrate = useRpc(importLegacy);
  const [migration, setMigration] = useState("");
  const [showExtras, setShowExtras] = useState(false);
  const createDraft = useRpc(createFlowDraft);
  const [manager, setManager] = useState<{ agentId?: string; workspaceId: string; batchId?: string; nodeId?: string }>({ workspaceId });
  const [independent, setIndependent] = useState(false);
  const [compactSessions, setCompactSessions] = useState(false);
  const selection = useWorkspaceAgentSelection(usePaseo(), workspaceId);
  const preferredAgent = selection?.agentId;
  const [showInputs, setShowInputs] = useState(false);
  const [extraInputs, setExtraInputs] = useState("");
  const [roundKey, setRoundKey] = useState("");
  const [artifactInput, setArtifactInput] = useState("");
  const start = useRpc(startRun);
  const { snapshot, refresh } = useWorkspaceSnapshot(host.id, workspaceId);

  const [template, setTemplate] = useState<Template | null>(null);
  const [draft, setDraft] = useState<Graph>(starterGraph);
  const draftStart = useRef(draft);
  const [dirty, setDirty] = useState(false);
  const [parentId, setParentId] = useState<string | null>(null);
  const [showParents, setShowParents] = useState(false);
  const restored = useRef(false);
  const request = useRef<{ selection: string; id: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const currentRun = snapshot.data?.runs.find((run) => run.id === tabState.runId);
  const projectTemplates = snapshot.data?.projectTemplates ?? [];
  const savedTemplates = snapshot.data?.templates ?? [];
  const projectTemplate = projectTemplates.some((record) => record.id === template?.id);
  const managed = Boolean(template && template.id === snapshot.data?.acceptanceTemplate);
  const callbackOnly = Boolean(snapshot.data?.callbackOnly);
  const requiresParent = callbackOnly || draft.nodes.some(({ kind }) => kind === "agent" || kind === "parent");
  const standalone = independent && !requiresParent && !managed;
  const parents = snapshot.data?.parents ?? [];
  const parent = parents.find(({ id }) => id === parentId)
    ?? parents.find(({ id }) => id === (manager.agentId ?? preferredAgent))
    ?? (managed && !requiresParent ? undefined : parents[0]);
  const agentWorkspace = useAgent(manager.agentId ?? "", (agent) => agent.workspaceId) ?? manager.workspaceId;
  const dispatchers = new Set((snapshot.data?.runs ?? []).flatMap(({ parentId }) => parentId ? [parentId] : []));
  for (const { recipient } of snapshot.data?.batches ?? []) dispatchers.add(recipient);

  useEffect(() => {
    if (selection) setTabState({ ...tabState, section: "board" });
  }, [selection]);
  useEffect(() => {
    if (!snapshot.data || restored.current) return;
    restored.current = true;
    const templates = [...snapshot.data.projectTemplates, ...snapshot.data.templates];
    const saved = templates.find((record) => record.id === tabState.templateId) ?? templates[0];
    if (saved && !dirty) {
      draftStart.current = saved.graph;
      setTemplate(saved);
      setDraft(saved.graph);
    }
  }, [snapshot.data, tabState.templateId, dirty]);

  function changeDraft(graph: Graph) {
    restored.current = true;
    setDraft(graph); setDirty(true); tab.setModified(true);
  }
  function selectTemplate(record: Template | null, fresh = initialGraph) {
    restored.current = true;
    draftStart.current = record?.graph ?? fresh();
    setTemplate(record); setDraft(draftStart.current); setDirty(false); tab.setModified(false);
    setTabState({ ...tabState, templateId: record?.id ?? null });
  }
  async function perform(action: () => Promise<void>) {
    setBusy(true); setError("");
    try { await action(); refresh(); }
    catch (problem) { setError(errorText(problem)); }
    finally { setBusy(false); }
  }

  async function saveDraft() {
    const saved = await save({ workspaceId, graph: draft, templateId: projectTemplate ? undefined : template?.id, revision: projectTemplate ? undefined : template?.revision });
    selectTemplate(saved);
    return saved;
  }

  async function startDraft() {
    if (template?.draft || dirty || !template) return;
    const saved = template;
    const recipient = standalone ? null : parent?.id ?? null;
    const inputs = extraInputs.split("\n").map((path) => path.trim()).filter(Boolean);
    const selection = JSON.stringify([saved.id, saved.revision, recipient, inputs, roundKey, artifactInput]);
    const runId = request.current?.selection === selection ? request.current.id : newId();
    request.current = { selection, id: runId };
    const run = await start({ workspaceId, runId, templateId: saved.id, revision: saved.revision, parentId: recipient, inputs,
      roundKey: managed ? roundKey.trim() : undefined, artifact: managed ? artifactInput.trim() || undefined : undefined });
    request.current = null;
    setManager({ workspaceId });
    setTabState({ ...tabState, section: "detail", runId: run.id, templateId: saved.id });
  }

  const chosenBatch = snapshot.data?.batches.find((batch) => batch.batchId === manager.batchId);
  const contextParent = currentRun ? currentRun.parentId : chosenBatch?.recipient ?? parent?.id;
  const onBoard = tabState.section === "board";
  function openManager(target: { agentId?: string; runId?: string; batchId?: string; nodeId?: string }) {
    const run = snapshot.data?.runs.find(({ id }) => id === target.runId);
    setManager({ ...target, workspaceId: run?.workspaceId ?? workspaceId });
    setTabState({ ...tabState, section: "detail", runId: target.runId ?? null });
  }
  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0, padding: layout.compact ? 12 : 18, gap: 12 }}>
      <Row>
        <Action theme={theme} title="看板" selected={onBoard} onPress={() => setTabState({ ...tabState, section: "board" })} />
        <Action theme={theme} title="会话管理" selected={!onBoard} onPress={() => setTabState({ ...tabState, section: "detail" })} />
        {!onBoard && <>
          <Action theme={theme} title="模板与角色" selected={tabState.section === "canvas"} onPress={() => setTabState({ ...tabState, section: "canvas" })} />
          <Action theme={theme} title="工作流知识库" selected={tabState.section === "knowledge"} onPress={() => setTabState({ ...tabState, section: "knowledge" })} />
        </>}
        <Label theme={theme} muted>{workspaceName ?? "当前工作区"}</Label>
      </Row>
      {snapshot.error && <Label theme={theme}>{errorText(snapshot.error)}</Label>}
      {error && <Label theme={theme}>{error}</Label>}
      {onBoard ? <ActivityBoard theme={theme} hostId={host.id} workspaceId={workspaceId} navigation={navigation} data={snapshot.data}
        filter={tabState.filter} onFilter={(filter) => setTabState({ ...tabState, filter })} read={tabState.read}
        collapsed={tabState.collapsed} toggle={(id) => setTabState({ ...tabState, collapsed: tabState.collapsed.includes(id)
          ? tabState.collapsed.filter((key) => key !== id) : [...tabState.collapsed, id].slice(-500) })}
        offsets={tabState.positions} move={(id, offset) => setTabState({ ...tabState, positions: Object.fromEntries(
          [...Object.entries(tabState.positions).filter(([key]) => key !== id), [id, offset]].slice(-500)) })}
        mark={(id, stamp) => setTabState({ ...tabState, read: Object.fromEntries([...Object.entries(tabState.read).filter(([key]) => key !== id), [id, stamp]].slice(-500)) })}
        onOpen={openManager} onDraft={(agentId) => void perform(async () => {
          if (dirty) throw new Error("请先保存或放弃当前编辑。");
          const saved = await createDraft({ workspaceId, agentId });
          selectTemplate(saved);
          setTabState({ ...tabState, section: "canvas", templateId: saved.id });
        })} /> : <View style={{ flex: 1, minHeight: 0, flexDirection: layout.compact ? "column-reverse" : "row", gap: 12 }}>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 12 }}>
      {tabState.section === "detail" && layout.compact && <Action theme={theme} title="切换会话" onPress={() => setCompactSessions(!compactSessions)} />}
      {tabState.section === "canvas" && <>
        {snapshot.data?.projectIssue && <Label theme={theme}>{snapshot.data.projectIssue}</Label>}
        {snapshot.data?.externalRegistration && <RegisterBatch theme={theme} workspaceId={workspaceId} recipients={snapshot.data.parents} />}
        <Row>
          {projectTemplates.map((record) => <Action key={record.id} theme={theme} title={record.graph.name}
            selected={record.id === template?.id} disabled={dirty} onPress={() => selectTemplate(record)} />)}
          {savedTemplates.map((record) => <Action key={record.id} theme={theme} title={record.draft ? `草稿 · ${record.graph.name}` : record.graph.name}
            selected={record.id === template?.id} disabled={dirty} onPress={() => selectTemplate(record)} />)}
          <Action theme={theme} title="加载示例流程" disabled={busy || dirty} onPress={() => selectTemplate(null, starterGraph)} />
          <Action theme={theme} title="新建空白流程" disabled={busy || dirty} onPress={() => selectTemplate(null)} />
          <Action theme={theme} title={showExtras ? "收起导入" : "导入模板"} onPress={() => setShowExtras(!showExtras)} />
        </Row>
        {showExtras && <Row>
          <Action theme={theme} title="导入旧版工作区" disabled={busy} onPress={() => void perform(async () => {
            const counts = await migrate({ workspaceId });
            setMigration(`已导入模板 ${counts.templates}、历史运行 ${counts.runs}、知识目录 ${counts.knowledge}`);
          })} />
          {migration && <Label theme={theme}>{migration}</Label>}
        </Row>}
        <Row>
          <Text accessibilityRole="header" style={{ color: theme.colors.foreground, fontSize: 21, fontWeight: "700", flexGrow: 1 }}>{draft.name}</Text>
          <Action theme={theme} title={managed ? "登记并执行" : "启动已保存流程"} selected
            disabled={busy || dirty || !template || !!template.draft || (requiresParent && !parent) || (managed && (!roundKey.trim() || (snapshot.data?.requiresArtifact && !artifactInput.trim())))}
            onPress={() => void perform(startDraft)} />
          <Action theme={theme} title={projectTemplate ? "另存为工作区模板" : template?.draft ? "审核并保存模板" : "保存模板"} disabled={busy}
            onPress={() => void perform(async () => { await saveDraft(); })} />
          {dirty && <Action theme={theme} title="放弃本次编辑" onPress={() => selectTemplate(template, () => draftStart.current)} />}
        </Row>
        {!managed && !requiresParent && <Action theme={theme} title="独立运行外部作业"
          selected={standalone} onPress={() => setIndependent(!independent)} />}
        {parent && !standalone ? <Row>
          <ParentAgentLink theme={theme} navigation={navigation} parentId={parent.id} serverId={host.id} />
          {(managed || parents.length > 1) && <Action theme={theme} title="切换派发父代理" onPress={() => setShowParents(!showParents)} />}
        </Row> : requiresParent ? <Label theme={theme} muted>请先在此工作区打开派发父代理会话。</Label> : managed ? <Row>
          <Label theme={theme} muted>回调保存至轮次摘要</Label>
          {parents.length > 0 && <Action theme={theme} title="选择回调会话" onPress={() => setShowParents(!showParents)} />}
        </Row> : null}
        {managed && <>
          <Field theme={theme} label="设计轮次编号" value={roundKey} onChangeText={setRoundKey} placeholder="例如 Nexum-DDR11" />
          {snapshot.data?.requiresArtifact && <Field theme={theme} label="候选源包路径" value={artifactInput} onChangeText={setArtifactInput} />}
        </>}
        {showParents && <Row>{parents.map((value) => <Action theme={theme} key={value.id} title={value.title}
          selected={value.id === parent?.id} onPress={() => { setParentId(value.id); setShowParents(false); }} />)}</Row>}
        <Row><Action theme={theme} title={showInputs ? "收起本次输入" : "指定本次输入"} onPress={() => setShowInputs(!showInputs)} /></Row>
        {showInputs && <Field theme={theme} label="额外冻结输入，每行一个工作区内的文件路径" multiline
          value={extraInputs} onChangeText={setExtraInputs} />}
        <TeamSetup key={draft.id} theme={theme} graph={draft} change={changeDraft} />
        <CanvasEditor key={draft.id} theme={theme} graph={draft} change={changeDraft} workspaceId={workspaceId} />
      </>}
      {tabState.section === "detail" && <>
        {currentRun
          ? <RunDetail key={`${currentRun.id}:${manager.nodeId ?? ""}`} theme={theme} workspaceId={currentRun.workspaceId ?? workspaceId} navigation={navigation} run={currentRun} jobs={snapshot.data?.jobs ?? []}
            initialNodeId={manager.nodeId} deliveries={snapshot.data?.deliveries.filter((entry) => entry.source === "run" && entry.sourceId === currentRun.id)}
            recipients={currentRun.workspaceId && currentRun.workspaceId !== workspaceId ? [] : snapshot.data?.parents} />
          : chosenBatch ? <BatchDetail key={chosenBatch.batchId} theme={theme} navigation={navigation} workspaceId={workspaceId} batch={chosenBatch}
            recipients={parents} delivery={snapshot.data?.deliveries.find((entry) => entry.sourceId === chosenBatch.batchId)} />
            : manager.agentId ? (agentWorkspace === workspaceId
              ? <AgentFlows key={manager.agentId} theme={theme} workspaceId={workspaceId} agentId={manager.agentId} navigation={navigation} data={snapshot.data} />
              : <LinkedAgentFlows key={manager.agentId} theme={theme} workspaceId={agentWorkspace} agentId={manager.agentId} navigation={navigation} hostId={host.id} />)
              : <Label theme={theme} muted>从会话列表或看板选择一个流程。</Label>}
      </>}
      {tabState.section === "knowledge" && <>
        {contextParent && <ParentAgentLink theme={theme} navigation={navigation} parentId={contextParent} serverId={host.id} />}
        <KnowledgePanel theme={theme} workspaceId={workspaceId} />
      </>}
      </ScrollView>
      {tabState.section === "detail" && (!layout.compact || compactSessions) && <ScrollView style={{
        width: layout.compact ? undefined : 232, maxHeight: layout.compact ? 240 : undefined,
        backgroundColor: theme.colors.surface1, borderRadius: 8, flexGrow: 0,
      }} contentContainerStyle={{ gap: 4, padding: 9 }}>
        <AgentRail theme={theme} host={host.id} workspaceId={workspaceId} selected={manager.agentId ?? currentRun?.parentId ?? chosenBatch?.recipient} dispatchers={dispatchers}
          choose={(agentId, owner) => {
            setManager({ workspaceId: owner, agentId }); setCompactSessions(false);
            setTabState({ ...tabState, section: "detail", runId: null });
          }} />
      </ScrollView>}
      </View>}
    </View>
  );
}
