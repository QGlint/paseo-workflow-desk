import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { captureKnowledge, recallKnowledge, type Capture, type KnowledgeHit } from "../shared/contracts.ts";
import { Action, Box, errorText, Field, Label, Row } from "./ui.tsx";

const sources = {
  workflow_skill: "工作流技能", error_lesson: "错误教训",
} as const;

export function KnowledgePanel({ theme, workspaceId }: { theme: PluginSurfaceProps["theme"]; workspaceId: string }) {
  const capture = useRpc(captureKnowledge);
  const recall = useRpc(recallKnowledge);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<Capture["kind"]>("workflow_skill");
  const [filter, setFilter] = useState<Capture["kind"] | undefined>();
  const [hits, setHits] = useState<KnowledgeHit[]>([]);
  const [entry, setEntry] = useState<KnowledgeHit | null>(null);
  const [form, setForm] = useState(false);
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  const [third, setThird] = useState("");
  const [tags, setTags] = useState("");
  const [overwrite, setOverwrite] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function search(value = query, type = filter) {
    const result = await recall({ workspaceId, request: { action: "recall", query: value, kind: type, limit: 20 } });
    setHits(result.hits ?? []);
  }

  async function perform(operation: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await operation(); }
    catch (problem) { setError(errorText(problem)); }
    finally { setBusy(false); }
  }

  useEffect(() => { void perform(() => search(query, filter)); }, [workspaceId, filter]);

  return (
    <View style={{ gap: 12 }}>
      <Row>
        <Action theme={theme} title="新增知识" selected={form} onPress={() => setForm(!form)} />
        <Action theme={theme} title="全部" selected={!filter} onPress={() => { setFilter(undefined); }} />
        {(Object.keys(sources) as Capture["kind"][]).map((value) => <Action key={value} theme={theme}
          title={sources[value]} selected={filter === value} onPress={() => setFilter(value)} />)}
      </Row>
      {form && <Box theme={theme}>
        <Row>{(Object.keys(sources) as Capture["kind"][]).map((value) => <Action key={value} theme={theme}
          title={sources[value]} selected={kind === value} onPress={() => {
            setKind(value); setFirst(""); setSecond(""); setThird(""); setOverwrite(false);
          }} />)}</Row>
        <Field theme={theme} label={kind === "workflow_skill" ? "技能名称" : "问题现象"} value={first} onChangeText={setFirst} />
        <Field theme={theme} label={kind === "workflow_skill" ? "技能摘要" : "根因"} value={second} onChangeText={setSecond} />
        <Field theme={theme} label={kind === "workflow_skill" ? "技能 Markdown 正文" : "解决方法"} multiline value={third} onChangeText={setThird} />
        <Field theme={theme} label="标签，以逗号分隔" value={tags} onChangeText={setTags} />
        <Row>
          {kind === "workflow_skill" && <Action theme={theme} title="覆盖同名技能" selected={overwrite} onPress={() => setOverwrite(!overwrite)} />}
          <Action theme={theme} title="保存知识" disabled={busy} onPress={() => void perform(async () => {
            const labels = tags.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean);
            const record: Capture = kind === "workflow_skill"
              ? { kind, name: first, description: second, content: third, tags: labels, overwrite }
              : { kind, problem: first, rootCause: second, resolution: third, tags: labels };
            await capture({ workspaceId, entry: record });
            setForm(false); setFirst(""); setSecond(""); setThird(""); setTags(""); setOverwrite(false);
            await search("", filter);
          })} />
        </Row>
      </Box>}
      <Field theme={theme} label="检索知识" value={query} onChangeText={setQuery} onSubmitEditing={() => void perform(() => search())} />
      <Row><Action theme={theme} title="搜索" disabled={busy} onPress={() => void perform(() => search())} /></Row>
      {error ? <Label theme={theme}>{error}</Label> : null}
      {!hits.length && !busy && <Label theme={theme} muted>当前没有匹配的知识。</Label>}
      {hits.map((hit) => <Action key={hit.id} theme={theme} title={hit.name ?? hit.problem ?? hit.id}
        selected={entry?.id === hit.id} disabled={busy} onPress={() => void perform(async () => {
          const result = await recall({ workspaceId, request: { action: "read", ids: [hit.id] } });
          setEntry(result.entries?.[0] ?? null);
        })} />)}
      {entry && <Box theme={theme}>
        <Label theme={theme} strong>{entry.name ?? entry.problem ?? entry.id}</Label>
        {entry.description && <Label theme={theme}>{entry.description}</Label>}
        {entry.rootCause && <Label theme={theme}>{`根因 · ${entry.rootCause}`}</Label>}
        <Label theme={theme}>{String(entry.content ?? entry.resolution ?? "")}</Label>
        {entry.occurrences && <Label theme={theme} muted>{`记录次数 ${entry.occurrences}`}</Label>}
      </Box>}
    </View>
  );
}
