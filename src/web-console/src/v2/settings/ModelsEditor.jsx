import { useState } from "react";
import { Button, Check, Field, Modal, Segmented, TextArea, TextInput } from "../ui.jsx";
import { JsonEditor } from "./JsonEditor.jsx";

const KINDS = [
  { value: "chat", label: "Chat API", help: "OpenAI-compatible POST <base URL>/chat/completions (e.g. reader-lm)." },
  { value: "mineru", label: "MinerU", help: "POST {html} to <base URL>/extract (the MinerU-HTML sidecar)." },
  { value: "api", label: "Custom API", help: "Any HTTP endpoint: you describe the request body and where the answer is." },
];
const INPUTS = ["html", "text", "image"];
const NUMERIC = ["maxTokens", "maxInputChars", "timeoutMs"];

function parseModels(raw) {
  try {
    const parsed = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed.filter((e) => e && typeof e === "object") : [];
  } catch {
    return null;
  }
}

/** Serialize one model, keeping fields this form does not know (e.g. `label`). */
function cleanModel(entry) {
  const out = {};
  for (const [k, v] of Object.entries(entry)) {
    if (v === "" || v === undefined || v === null) continue;
    if (NUMERIC.includes(k)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) out[k] = n;
      continue;
    }
    if ((k === "body" || k === "headers") && typeof v === "string") {
      try { out[k] = JSON.parse(v); } catch { out[k] = v; }
      continue;
    }
    out[k] = v;
  }
  if (!Array.isArray(out.inputs) || !out.inputs.length) out.inputs = ["html"];
  return out;
}

function ModelForm({ initial, existingIds, onCancel, onSubmit }) {
  const [m, setM] = useState(() => ({
    ...initial,
    body: typeof initial.body === "object" ? JSON.stringify(initial.body, null, 2) : initial.body ?? "",
    headers: typeof initial.headers === "object" ? JSON.stringify(initial.headers, null, 2) : initial.headers ?? "",
  }));
  const set = (patch) => setM((x) => ({ ...x, ...patch }));
  const [tried, setTried] = useState(false); // errors show after the first submit attempt
  const isNew = !initial.id;
  const id = String(m.id || "").trim();
  const idError = !id ? "Give the model an id — hints refer to it." : !/^[A-Za-z0-9_.-]+$/.test(id) ? "Letters, digits, _ . - only." : existingIds.includes(id) && id !== initial.id ? "Another model already uses this id." : "";
  const urlError = !/^https?:\/\/.+/i.test(String(m.baseUrl || "").trim()) ? "Enter the http(s) base URL of the model server." : "";
  const jsonError = (v) => { if (!String(v || "").trim()) return ""; try { JSON.parse(v); return ""; } catch (e) { return `Not valid JSON: ${e.message}`; } };
  const bodyError = m.kind === "api" ? jsonError(m.body) : "";
  const headersError = m.kind === "api" ? jsonError(m.headers) : "";
  const inputs = Array.isArray(m.inputs) && m.inputs.length ? m.inputs : ["html"];
  return (
    <Modal
      title={isNew ? "Add an AI model" : `Edit ${initial.id}`}
      submitLabel={isNew ? "Add" : "Done"}
      onCancel={onCancel}
      onSubmit={() => {
        if (idError || urlError || bodyError || headersError) { setTried(true); return; }
        onSubmit(cleanModel({ ...m, id, baseUrl: String(m.baseUrl).trim() }));
      }}
    >
      <Field label="Kind" help={KINDS.find((k) => k.value === (m.kind || "chat"))?.help}>
        <Segmented label="Kind" value={m.kind || "chat"} onChange={(kind) => set({ kind })} options={KINDS} />
      </Field>
      <div className="v2-field-row">
        <Field label="Id" error={tried ? idError : ""}>{(fid) => <TextInput id={fid} value={m.id} onChange={(v) => set({ id: v })} mono placeholder="reader_lm" />}</Field>
        <Field label="Display name">{(fid) => <TextInput id={fid} value={m.label} onChange={(v) => set({ label: v })} placeholder="reader-lm 0.5b" />}</Field>
      </div>
      <Field label="Base URL" error={tried ? urlError : ""}>{(fid) => <TextInput id={fid} value={m.baseUrl} onChange={(v) => set({ baseUrl: v })} mono placeholder="http://host.docker.internal:8000/v1" />}</Field>
      {m.kind !== "mineru" ? <Field label="Model name">{(fid) => <TextInput id={fid} value={m.model} onChange={(v) => set({ model: v })} mono placeholder="jinaai/reader-lm-0.5b" />}</Field> : null}
      <Field label="Sends the model" help="What the post-processor passes in.">
        <div className="v2-checks">
          {INPUTS.map((input) => (
            <Check key={input} checked={inputs.includes(input)} onChange={(on) => set({ inputs: on ? [...new Set([...inputs, input])] : inputs.filter((x) => x !== input) })}>
              {input === "html" ? "Page HTML" : input === "text" ? "Extracted text" : "Screenshot"}
            </Check>
          ))}
        </div>
      </Field>
      <div className="v2-field-row">
        {m.kind === "chat" ? <Field label="Max output tokens">{(fid) => <TextInput id={fid} type="number" value={m.maxTokens} onChange={(v) => set({ maxTokens: v })} placeholder="8192" />}</Field> : null}
        {m.kind === "chat" ? <Field label="Max input chars">{(fid) => <TextInput id={fid} type="number" value={m.maxInputChars} onChange={(v) => set({ maxInputChars: v })} placeholder="60000" />}</Field> : null}
        <Field label="Timeout (ms)">{(fid) => <TextInput id={fid} type="number" value={m.timeoutMs} onChange={(v) => set({ timeoutMs: v })} placeholder="60000" />}</Field>
      </div>
      {m.kind === "api" ? (
        <>
          <div className="v2-field-row">
            <Field label="Path">{(fid) => <TextInput id={fid} value={m.path} onChange={(v) => set({ path: v })} mono placeholder="/extract" />}</Field>
            <Field label="Answer field">{(fid) => <TextInput id={fid} value={m.outputField} onChange={(v) => set({ outputField: v })} mono placeholder="text" />}</Field>
          </div>
          <Field label="Request body" error={tried ? bodyError : ""} help="JSON; {{input}} is replaced with the page content.">{(fid) => <TextArea id={fid} value={m.body} onChange={(v) => set({ body: v })} rows={3} placeholder='{"input":"{{input}}"}' />}</Field>
          <Field label="Headers" error={tried ? headersError : ""}>{(fid) => <TextArea id={fid} value={m.headers} onChange={(v) => set({ headers: v })} rows={2} placeholder='{"Authorization":"Bearer …"}' />}</Field>
        </>
      ) : null}
      <Field label="Prompt" help="Optional instruction sent with the content.">{(fid) => <TextArea id={fid} value={m.prompt} onChange={(v) => set({ prompt: v })} rows={2} placeholder="Extract all readable content…" />}</Field>
    </Modal>
  );
}

export function ModelsEditor({ value, savedValue, onChange }) {
  const models = parseModels(value);
  const saved = parseModels(savedValue) || [];
  const [editing, setEditing] = useState(null);
  const [jsonOpen, setJsonOpen] = useState(false);
  if (models === null) {
    return (
      <>
        <div className="v2-notice err">The saved value is not valid JSON, so it cannot be shown as a list. <Button size="small" onClick={() => setJsonOpen(true)}>Fix as JSON</Button></div>
        {jsonOpen ? <JsonEditor title="AI models as JSON" value={value} onCancel={() => setJsonOpen(false)} onSubmit={(json) => { onChange(json); setJsonOpen(false); }} /> : null}
      </>
    );
  }
  const write = (next) => onChange(JSON.stringify(next, null, 2));
  const ids = models.map((m) => String(m.id || ""));
  return (
    <>
      {models.length ? (
        <div className="v2-table-wrap">
          <table className="v2-table">
            <thead><tr><th>Model</th><th>Kind</th><th>Server</th><th>Sends</th><th /></tr></thead>
            <tbody>
              {models.map((m, i) => (
                <tr key={`${m.id}-${i}`} className={JSON.stringify(saved[i]) !== JSON.stringify(m) ? "changed" : ""}>
                  <td><div className="v2-cell-main">{m.label || m.id}</div><div className="v2-cell-sub"><code>{m.id}</code>{m.model ? <> · {m.model}</> : null}</div></td>
                  <td>{KINDS.find((k) => k.value === (m.kind || "chat"))?.label}</td>
                  <td><code>{m.baseUrl}</code></td>
                  <td className="v2-muted">{(m.inputs || ["html"]).join(", ")}</td>
                  <td className="v2-actions">
                    <Button size="small" onClick={() => setEditing({ index: i, entry: m })}>Edit</Button>
                    <Button size="small" icon title="Duplicate" aria-label={`Duplicate ${m.id}`} onClick={() => { const next = [...models]; next.splice(i + 1, 0, { ...m, id: `${m.id}_copy` }); write(next); }}>⧉</Button>
                    <Button size="small" kind="danger" onClick={() => write(models.filter((_, j) => j !== i))}>Remove</Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <p className="v2-muted">No AI models yet. Extraction works without them.</p>}
      <div className="v2-list-actions">
        <Button onClick={() => setEditing({ index: null, entry: { id: "", kind: "chat", inputs: ["html"] } })}>+ Add model</Button>
        <Button kind="ghost" onClick={() => setJsonOpen(true)}>Edit as JSON</Button>
      </div>
      {jsonOpen ? (
        <JsonEditor
          title="AI models as JSON"
          value={value}
          help={'Each entry: {"id", "label", "model", "baseUrl", "kind": "chat" | "mineru" | "api", "inputs": ["html"], …}.'}
          onCancel={() => setJsonOpen(false)}
          onSubmit={(json) => { onChange(json); setJsonOpen(false); }}
        />
      ) : null}
      {editing ? (
        <ModelForm
          initial={editing.entry}
          existingIds={ids}
          onCancel={() => setEditing(null)}
          onSubmit={(entry) => {
            write(editing.index === null ? [...models, entry] : models.map((m, i) => (i === editing.index ? entry : m)));
            setEditing(null);
          }}
        />
      ) : null}
    </>
  );
}

/** DISABLE_TOOLS as a checklist: checked = available to agents. */
export function ToolsEditor({ value, savedValue, tools, onChange }) {
  const off = new Set(String(value || "").split(",").map((t) => t.trim().toLowerCase()).filter(Boolean));
  const savedOff = new Set(String(savedValue || "").split(",").map((t) => t.trim().toLowerCase()).filter(Boolean));
  const web = (tools || []).filter((t) => t.startsWith("web_") || t === "list_browsers");
  const dev = (tools || []).filter((t) => !web.includes(t));
  const toggle = (tool, available) => {
    const next = new Set(off);
    if (available) next.delete(tool.toLowerCase()); else next.add(tool.toLowerCase());
    onChange([...(tools || [])].filter((t) => next.has(t.toLowerCase())).join(","));
  };
  const group = (title, list) => (
    <>
      <div className="v2-row-section">{title}</div>
      <div className="v2-tool-grid">
        {list.map((t) => {
          const isOff = off.has(t.toLowerCase());
          return (
            <Check key={t} checked={!isOff} onChange={(on) => toggle(t, on)}>
              <code style={isOff !== savedOff.has(t.toLowerCase()) ? { color: "var(--v2-accent)", fontWeight: 700 } : isOff ? { textDecoration: "line-through", opacity: 0.6 } : undefined}>{t}</code>
            </Check>
          );
        })}
      </div>
    </>
  );
  return (
    <>
      {group("Web tools", web)}
      {group("Browser-driving tools", dev)}
    </>
  );
}
