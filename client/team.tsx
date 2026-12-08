import { useRpc, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { runLesson, runTeam, type Graph, type Run, type TeamOperation, type TeamState } from "../shared/contracts.ts";
import { Action, Box, Field, Label, Row, errorText, newId } from "./ui.tsx";

type Theme = PluginWorkspacePanelProps["theme"];

export function TeamSetup({ theme, graph, change }: { theme: Theme; graph: Graph; change(graph: Graph): void }) {
  const [visible, show] = useState(false);
  const [name, setName] = useState("");
  const [parentId, setParent] = useState<string>();
  const [title, setTitle] = useState("");
  const [nodeId, setNode] = useState<string>();
  const teams = graph.teams ?? [];
  const tasks = graph.teamTasks ?? [];
  return <Box theme={theme}>
    <Action theme={theme} title={visible ? "收起团队配置" : "子团队与预置任务"} onPress={() => show(!visible)} />
    {visible && <>
      <Row>{teams.map((team) => <Action key={team.id} theme={theme} title={team.name} selected={parentId === team.id}
        onPress={() => setParent(parentId === team.id ? undefined : team.id)} />)}</Row>
      <Field theme={theme} label={parentId ? "下级团队名称" : "子团队名称"} value={name} onChangeText={setName} />
      <Action theme={theme} title="添加子团队" disabled={!name.trim() || teams.length >= 24} onPress={() => {
        change({ ...graph, teams: [...teams, { id: newId(), name: name.trim().slice(0, 160), parentId }] }); setName("");
      }} />
      <Field theme={theme} label="预置任务" value={title} onChangeText={setTitle} />
      <Row>{graph.nodes.filter(({ kind }) => kind === "agent" || kind === "parent").map((node) =>
        <Action key={node.id} theme={theme} title={node.data.label} selected={nodeId === node.id} onPress={() => setNode(nodeId === node.id ? undefined : node.id)} />)}</Row>
      <Action theme={theme} title="添加预置任务" disabled={!title.trim() || tasks.length >= 80} onPress={() => {
        change({ ...graph, teamTasks: [...tasks, { title: title.trim().slice(0, 160), detail: "", nodeId }] }); setTitle("");
      }} />
      {tasks.map((task, index) => <Row key={index}>
        <Label theme={theme}>{task.title} · {graph.nodes.find(({ id }) => id === task.nodeId)?.data.label ?? "共享"}</Label>
        <Action theme={theme} title="移除任务" onPress={() => change({ ...graph, teamTasks: tasks.filter((_, i) => i !== index) })} />
      </Row>)}
    </>}
  </Box>;
}

export function TeamWork({ theme, workspaceId, run, nodeId }: { theme: Theme; workspaceId: string; run: Run; nodeId?: string }) {
  const update = useRpc(runTeam);
  const capture = useRpc(runLesson);
  const [section, setSection] = useState<"tasks" | "messages" | "lesson">("tasks");
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [target, setTarget] = useState(false);
  const [problem, setProblem] = useState("");
  const [cause, setCause] = useState("");
  const [resolution, setResolution] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [team, setTeam] = useState<TeamState>();
  const active = ["running", "paused", "review"].includes(run.status);
  const labels = { open: "待处理", doing: "进行中", done: "完成", blocked: "阻塞" } as const;
  const nodeName = (id?: string) => run.template.graph.nodes.find((node) => node.id === id)?.data.label;
  useEffect(() => {
    let current = true;
    void update({ workspaceId, runId: run.id, operation: { action: "status" } }).then((value) => {
      if (current) setTeam(value);
    }, (error) => { if (current) setNotice(errorText(error)); });
    return () => { current = false; };
  }, [update, workspaceId, run.id, run.updatedAt]);
  async function perform(action: () => Promise<unknown>, done?: () => void) {
    setBusy(true); setNotice("");
    try { await action(); done?.(); } catch (error) { setNotice(errorText(error)); } finally { setBusy(false); }
  }
  const act = (operation: TeamOperation, done?: () => void) => perform(() => update({ workspaceId, runId: run.id, operation }), done);
  return <Box theme={theme}>
    <Row>{([["tasks", "团队任务"], ["messages", "团队消息"], ["lesson", "记录复盘"]] as const).map(([key, label]) =>
      <Action key={key} theme={theme} title={label} selected={section === key} onPress={() => { setNotice(""); setSection(key); }} />)}</Row>
    {section === "tasks" && <>
      {team?.tasks.map((task) => <Box key={task.id} theme={theme}>
        <Label theme={theme} strong>{task.title} · {labels[task.status]}</Label>
        <Label theme={theme} muted>{nodeName(task.nodeId) ?? "共享"}{task.detail ? ` · ${task.detail}` : ""}</Label>
        {active && <Row>{(Object.entries(labels) as [keyof typeof labels, string][]).map(([status, label]) =>
          <Action key={status} theme={theme} title={label} selected={task.status === status} disabled={busy || task.status === status}
            onPress={() => void act({ action: "edit", id: task.id, revision: task.revision, status })} />)}</Row>}
      </Box>)}
      {active && <>
        <Field theme={theme} label="新增团队任务" value={title} onChangeText={setTitle} />
        <Action theme={theme} title="加入共享任务" disabled={busy || !title.trim()} onPress={() => void act(
          { action: "add", id: newId(), title, detail: "" }, () => setTitle(""))} />
      </>}
    </>}
    {section === "messages" && <>
      {team?.messages.slice(-30).map((entry) => <Box theme={theme} key={entry.id}>
        <Label theme={theme} muted>{nodeName(entry.from) ?? "协调者"} → {nodeName(entry.to) ?? (entry.teamId
          ? run.template.graph.teams?.find(({ id }) => id === entry.teamId)?.name : "团队")}</Label>
        <Label theme={theme}>{entry.text}</Label>
      </Box>)}
      {active && <>
        <Field theme={theme} label="消息" value={message} onChangeText={setMessage} multiline />
        <Row>
          {nodeId && <Action theme={theme} title={`发给 ${nodeName(nodeId)}`} selected={target} onPress={() => setTarget(!target)} />}
          <Action theme={theme} title={target && nodeId ? "发送节点消息" : "发送团队消息"} disabled={busy || !message.trim()}
            onPress={() => void act({ action: "message", id: newId(), to: target ? nodeId : undefined, text: message }, () => setMessage(""))} />
        </Row>
      </>}
    </>}
    {section === "lesson" && <>
      <Field theme={theme} label="遇到的问题" value={problem} onChangeText={setProblem} />
      <Field theme={theme} label="已核实的原因" value={cause} onChangeText={setCause} />
      <Field theme={theme} label="下次可复用的改进" value={resolution} onChangeText={setResolution} multiline />
      <Action theme={theme} title="保存到工作流知识库" disabled={busy || !problem.trim() || !cause.trim() || !resolution.trim()}
        onPress={() => void perform(() => capture({ workspaceId, runId: run.id, problem, rootCause: cause, resolution }),
          () => { setProblem(""); setCause(""); setResolution(""); setNotice("已保存复盘。"); })} />
    </>}
    {notice && <Label theme={theme}>{notice}</Label>}
  </Box>;
}
