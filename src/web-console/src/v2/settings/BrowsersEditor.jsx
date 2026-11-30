import { useState } from "react";
import { builtinBrowserPrompt, parseBrowsersEntries, serializeBrowsersEntries } from "../../pages/manage/browser-utils.js";
import { JsonEditor } from "./JsonEditor.jsx";
import { Button, Check, Field, Modal, Segmented, Select, TextArea, TextInput } from "../ui.jsx";

export const KIND_LABEL = {
  inbuilt: "Built-in Chromium",
  "navigator-cdp": "Your browser (extension)",
  cdp: "Remote browser (CDP)",
};

const ROLES = [
  { id: "default", label: "Everything", help: "unless another browser has a specific role" },
  { id: "search", label: "Search" },
  { id: "fetch", label: "Fetching pages" },
  { id: "screenshot", label: "Screenshots" },
  { id: "devtools", label: "Driving tabs" },
];
const EXTENSION_BROWSERS = ["auto", "chrome", "chromium", "edge", "brave", "opera", "vivaldi", "firefox"];

function liveLabel(live) {
  if (live.connected) return "connected";
  if (live.type === "navigator-cdp") return live.paired === false ? "not paired" : "offline";
  if (live.type === "cdp" && live.status === "available") return "ready";
  return "offline";
}

export function rolesSummary(roles) {
  if (!roles?.length) return "Backup only";
  if (roles.includes("default")) return "Everything";
  return roles.map((r) => ROLES.find((x) => x.id === r)?.label || r).join(", ");
}

function BrowserForm({ initial, existingNames, onCancel, onSubmit }) {
  const [entry, setEntry] = useState(initial);
  const [tried, setTried] = useState(false); // errors show after the first submit attempt
  const isNew = !initial.name;
  const inbuilt = entry.type === "inbuilt";
  const set = (patch) => setEntry((e) => ({ ...e, ...patch }));
  const name = String(entry.name || "").trim();
  const nameTaken = name && existingNames.some((n) => n.toLowerCase() === name.toLowerCase() && n.toLowerCase() !== String(initial.name || "").toLowerCase());
  const nameError = !name ? "Give the browser a name." : nameTaken ? "Another browser already has this name." : /\s/.test(name) ? "Use a name without spaces." : "";
  const addressError = entry.type === "cdp" && !/^(wss?|https?):\/\/.+/i.test(String(entry.cdpUrl || "").trim()) ? "Enter a ws://, wss://, http:// or https:// address." : "";
  const toggleRole = (role, on) => {
    let roles = new Set(entry.role || []);
    if (on) roles.add(role); else roles.delete(role);
    if (role === "default" && on) roles = new Set(["default"]);
    if (role !== "default" && on) roles.delete("default");
    set({ role: [...roles] });
  };
  return (
    <Modal
      title={isNew ? "Add a browser" : `Edit ${initial.name}`}
      submitLabel={isNew ? "Add" : "Done"}
      onCancel={onCancel}
      onSubmit={() => {
        if ((!inbuilt && nameError) || addressError) { setTried(true); return; }
        onSubmit({ ...entry, name, cdpUrl: String(entry.cdpUrl || "").trim(), prompt: String(entry.prompt || "").trim() });
      }}
    >
      {inbuilt ? null : (
        <Field label="Kind">
          <Segmented
            label="Kind"
            value={entry.type}
            onChange={(type) => set({ type })}
            options={[{ value: "navigator-cdp", label: KIND_LABEL["navigator-cdp"] }, { value: "cdp", label: KIND_LABEL.cdp }]}
          />
        </Field>
      )}
      <Field label="Name" error={inbuilt || !tried ? "" : nameError} help={entry.type === "navigator-cdp" ? "Must match the name entered in the browser's extension." : "Agents pick a browser by this name."}>
        {(id) => <TextInput id={id} value={entry.name} onChange={(v) => set({ name: v })} disabled={inbuilt} mono placeholder={entry.type === "cdp" ? "cloakbrowser" : "my-laptop"} />}
      </Field>
      {entry.type === "cdp" ? (
        <Field label="Address" error={tried ? addressError : ""} help="Where navigator connects: a DevTools WebSocket (ws://…) or a CDP server (http://…).">
          {(id) => <TextInput id={id} value={entry.cdpUrl} onChange={(v) => set({ cdpUrl: v })} mono placeholder="http://cloak-browser:9222" />}
        </Field>
      ) : null}
      {entry.type === "navigator-cdp" ? (
        <Field label="Browser" help="Which browser the extension runs in. Auto detects it when it connects.">
          {(id) => <Select id={id} value={entry.plugin || "auto"} onChange={(v) => set({ plugin: v })} options={EXTENSION_BROWSERS.map((b) => ({ value: b, label: b === "auto" ? "Auto-detect" : b[0].toUpperCase() + b.slice(1) }))} />}
        </Field>
      ) : null}
      <Field label="Used for" help={entry.role?.length ? "" : "No roles: a backup, used only when no other browser can do the job."}>
        <div className="v2-checks">
          {ROLES.map((r) => (
            <Check key={r.id} checked={(entry.role || []).includes(r.id)} onChange={(on) => toggleRole(r.id, on)}>{r.label}</Check>
          ))}
        </div>
      </Field>
      {inbuilt ? null : (
        <Field label="Note for agents" help={entry.type === "navigator-cdp" ? "Shown in list_browsers. A description written in the extension replaces it." : "Shown in list_browsers, e.g. when to prefer this browser."}>
          {(id) => <TextArea id={id} value={entry.prompt} onChange={(v) => set({ prompt: v })} rows={2} placeholder="Use this browser for…" />}
        </Field>
      )}
    </Modal>
  );
}

/**
 * The BROWSERS setting as an ordered list (order = fallback chain) with a form
 * per browser. Paired browsers that are not saved yet are offered, never added
 * silently (the old page added them and showed an unsaved change nobody made).
 */
export function BrowsersEditor({ value, savedValue, onChange, health }) {
  const entries = parseBrowsersEntries(value || "[]");
  const saved = parseBrowsersEntries(savedValue || "[]");
  const savedByName = new Map(saved.map((e) => [e.name, JSON.stringify({ ...e, index: 0 })]));
  const [editing, setEditing] = useState(null); // { index | null, entry }
  const [jsonOpen, setJsonOpen] = useState(false);
  const write = (next) => onChange(serializeBrowsersEntries(next));
  const names = entries.map((e) => e.name);
  const unsavedPaired = (health?.browsers || []).filter((b) => b.configured === false && b.type === "navigator-cdp" && !names.some((n) => n.toLowerCase() === String(b.name).toLowerCase()));
  const move = (from, to) => {
    if (to < 0 || to >= entries.length) return;
    const next = [...entries];
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item);
    write(next);
  };
  const status = (name) => (health?.browsers || []).find((b) => b.name === name);
  return (
    <>
      <div className="v2-table-wrap">
        <table className="v2-table">
          <thead>
            <tr><th style={{ width: 28 }}>#</th><th>Browser</th><th>Used for</th><th>Connection</th><th /></tr>
          </thead>
          <tbody>
            {entries.map((e, i) => {
              const changed = savedByName.get(e.name) !== JSON.stringify({ ...e, index: 0 }) || saved[i]?.name !== e.name;
              const live = status(e.name);
              return (
                <tr key={`${e.name}-${i}`} className={changed ? "changed" : ""}>
                  <td className="v2-muted">{i + 1}</td>
                  <td>
                    <div className="v2-cell-main">{e.name}</div>
                    <div className="v2-cell-sub" title={e.type === "inbuilt" ? builtinBrowserPrompt(entries, i) : undefined}>{KIND_LABEL[e.type] || e.type}{e.type === "navigator-cdp" && e.plugin !== "auto" ? ` · ${e.plugin}` : ""}{e.type === "inbuilt" ? ` · #${i + 1} of ${entries.length}${i > 0 ? ", used when those above are unavailable" : ", tried first"}` : ""}</div>
                  </td>
                  <td>{rolesSummary(e.role)}</td>
                  <td>
                    {e.type === "cdp" ? <code>{e.cdpUrl}</code> : null}
                    {live ? <span className={`v2-chip ${live.connected ? "brand" : live.type === "cdp" && live.status === "available" ? "accent" : ""}`} style={{ marginLeft: e.type === "cdp" ? 6 : 0 }} title={live.type === "cdp" && !live.connected && live.status === "available" ? "Reachable; connects the first time work is routed to it" : undefined}>{liveLabel(live)}</span> : null}
                  </td>
                  <td className="v2-actions">
                    <Button size="small" icon aria-label={`Move ${e.name} up`} title="Move up (tried earlier)" disabled={i === 0} onClick={() => move(i, i - 1)}>↑</Button>
                    <Button size="small" icon aria-label={`Move ${e.name} down`} title="Move down (tried later)" disabled={i === entries.length - 1} onClick={() => move(i, i + 1)}>↓</Button>
                    <Button size="small" onClick={() => setEditing({ index: i, entry: e })}>Edit</Button>
                    {e.type !== "inbuilt" ? <Button size="small" icon title="Duplicate" aria-label={`Duplicate ${e.name}`} onClick={() => { const copy = { ...e, name: `${e.name}_copy` }; const next = [...entries]; next.splice(i + 1, 0, copy); write(next); }}>⧉</Button> : null}
                    {e.type !== "inbuilt" ? <Button size="small" kind="danger" onClick={() => write(entries.filter((_, j) => j !== i))}>Remove</Button> : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="v2-list-actions">
        <Button onClick={() => setEditing({ index: null, entry: { name: "", type: "navigator-cdp", role: ["default"], plugin: "auto", cdpUrl: "", prompt: "" } })}>+ Add browser</Button>
        <Button kind="ghost" onClick={() => setJsonOpen(true)}>Edit as JSON</Button>
        {unsavedPaired.length ? (
          <span className="v2-muted">
            Paired but not saved here: <b>{unsavedPaired.map((b) => b.name).join(", ")}</b>{" "}
            <Button size="small" onClick={() => write([...entries, ...unsavedPaired.map((b) => ({ name: b.name, type: "navigator-cdp", role: Array.isArray(b.role) && b.role.length ? b.role : ["default"], plugin: b.plugin || "auto", cdpUrl: "", prompt: "" }))])}>Add {unsavedPaired.length === 1 ? "it" : "them"}</Button>
          </span>
        ) : null}
      </div>
      {jsonOpen ? (
        <JsonEditor
          title="Browsers as JSON"
          value={value}
          help={'Each entry: {"name", "role": [], "type": "inbuilt" | "cdp" | "navigator-cdp", "cdpUrl", "plugin", "prompt"}. Order = fallback chain.'}
          onCancel={() => setJsonOpen(false)}
          onSubmit={(json) => { write(parseBrowsersEntries(json)); setJsonOpen(false); }}
        />
      ) : null}
      {editing ? (
        <BrowserForm
          initial={editing.entry}
          existingNames={names}
          onCancel={() => setEditing(null)}
          onSubmit={(entry) => {
            const next = editing.index === null ? [...entries, entry] : entries.map((e, i) => (i === editing.index ? entry : e));
            write(next);
            setEditing(null);
          }}
        />
      ) : null}
    </>
  );
}
