import { useEffect, useMemo, useRef, useState } from "react";
import { request } from "../../lib/request.js";
import { usePopup } from "../../components/popup.jsx";
import { validateEntryValue, normalizeDraftValue, compareDraftValue } from "../../pages/manage/validate.js";
import { Button, Select, Switch, TextInput } from "../ui.jsx";
import { META, SECTIONS, labelFor, layoutFor } from "./meta.js";
import { BrowsersEditor } from "./BrowsersEditor.jsx";
import { EnginesEditor } from "./EnginesEditor.jsx";
import { ModelsEditor, ToolsEditor } from "./ModelsEditor.jsx";
import "../v2.css";

const MASK = "********";

function rawFor(config, entry) {
  return config.configValues?.[entry.key] ?? config.env?.[entry.key] ?? entry.fallback ?? "";
}

function defaultFor(entry) {
  return Object.hasOwn(entry, "resetValue") ? entry.resetValue : entry.fallback;
}

function displayValue(entry, value) {
  if (value === MASK) return "saved key";
  const v = String(value ?? "");
  if (entry.type === "boolean") return v === "true" ? "On" : "Off";
  if (!v) return "(empty)";
  return v.length > 80 ? `${v.slice(0, 80)}…` : v;
}

/** The control for one plain setting (booleans, numbers, choices, text). */
function SettingControl({ entry, value, changed, invalid, onChange }) {
  const meta = META[entry.key] || {};
  const type = entry.type || "string";
  if (type === "boolean") {
    return <Switch checked={value === "true"} onChange={(on) => onChange(on ? "true" : "false")} changed={changed} label={value === "true" ? "On" : "Off"} />;
  }
  if (type === "enum") {
    const options = meta.options || (entry.values || []).map((v) => ({ value: v, label: v || "(none)" }));
    return <Select value={value} onChange={onChange} options={options} changed={changed} invalid={invalid} aria-label={labelFor(entry)} />;
  }
  if (type === "number" || type === "integer") {
    const input = <TextInput type="number" inputMode="numeric" value={value} onChange={onChange} changed={changed} invalid={invalid} aria-label={labelFor(entry)} />;
    return meta.unit ? <span className="v2-unit">{input}<span>{meta.unit}</span></span> : input;
  }
  return <TextInput value={value} onChange={onChange} changed={changed} invalid={invalid} mono={meta.mono} placeholder={meta.placeholder || String(defaultFor(entry) ?? "")} aria-label={labelFor(entry)} />;
}

function SettingRow({ entry, value, saved, error, onChange, onReset, showSection }) {
  const meta = META[entry.key] || {};
  const changed = !compareDraftValue(entry, value, saved);
  const def = normalizeDraftValue(entry, defaultFor(entry) ?? "");
  const atDefault = compareDraftValue(entry, value, def);
  return (
    <div className="v2-row" id={`setting-${entry.key}`}>
      <div>
        <div className="v2-row-label">
          <b>{labelFor(entry)}</b>
          <code>{entry.key}</code>
          {showSection ? <span className="v2-row-section">{showSection}</span> : null}
        </div>
        <div className="v2-row-help" title={entry.description}>
          {meta.help || entry.description}
          {!atDefault ? <span className="v2-default"> · Default: {displayValue(entry, def)}</span> : null}
        </div>
      </div>
      <div className="v2-row-control">
        <SettingControl entry={entry} value={value} changed={changed} invalid={Boolean(error)} onChange={onChange} />
        {error ? <div className="v2-error">{error}</div> : null}
      </div>
      <Button
        kind="ghost"
        size="small"
        icon
        title={atDefault ? "Already the default" : `Reset to default (${displayValue(entry, def)})`}
        aria-label={`Reset ${labelFor(entry)} to default`}
        disabled={atDefault}
        onClick={onReset}
      >↺</Button>
    </div>
  );
}

/**
 * Settings (plan 93) — the Manage page rebuilt as forms. Settings are grouped
 * by what they are for, shown with plain labels (env name alongside), edited in
 * place for simple values and in dedicated forms for lists (browsers, engines,
 * AI models, tools). Changes are staged and saved together after a review;
 * resets are staged too and sent as real resets (the key leaves .env).
 */
export function Settings({ config = {}, health = {}, reload }) {
  const { confirm } = usePopup();
  const schema = config.schema || [];
  const byKey = useMemo(() => new Map(schema.map((e) => [e.key, e])), [schema]);
  const groups = useMemo(() => layoutFor(schema), [schema]);
  const baseline = useMemo(() => {
    const out = {};
    for (const entry of schema) out[entry.key] = normalizeDraftValue(entry, rawFor(config, entry));
    return out;
  }, [config]);
  const [draft, setDraft] = useState({});
  const [resets, setResets] = useState(() => new Set());
  const [section, setSection] = useState(() => new URLSearchParams(location.search).get("section") || "browsers");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null); // { kind, text }
  const [reviewing, setReviewing] = useState(false);
  const signature = useRef("");
  useEffect(() => {
    const sig = JSON.stringify(baseline);
    if (sig === signature.current) return;
    signature.current = sig;
    setDraft(baseline);
    setResets(new Set());
  }, [baseline]);
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    params.set("section", section);
    history.replaceState(null, "", `${location.pathname}?${params}`);
  }, [section]);

  if (!schema.length) return <div className="v2 v2-page"><div className="v2-toolbar"><span className="v2-title">Manage</span><span className="v2-muted">Loading…</span></div></div>;

  const engineIds = new Set((config.availableEngines || config.engines || []).map((e) => e.id));
  const valueOf = (key) => draft[key] ?? baseline[key] ?? "";
  const errorOf = (entry) => {
    const r = validateEntryValue(entry, valueOf(entry.key), engineIds);
    return r.ok ? "" : r.message;
  };
  const changedKeys = schema.filter((e) => !compareDraftValue(e, valueOf(e.key), baseline[e.key])).map((e) => e.key);
  const invalidKeys = schema.filter((e) => errorOf(e)).map((e) => e.key);
  const setValue = (key, value) => {
    setDraft((d) => ({ ...d, [key]: value }));
    setResets((r) => { if (!r.has(key)) return r; const n = new Set(r); n.delete(key); return n; });
  };
  const patch = (obj) => { for (const [k, v] of Object.entries(obj)) setValue(k, v); };
  const resetKey = (entry) => {
    setDraft((d) => ({ ...d, [entry.key]: normalizeDraftValue(entry, defaultFor(entry) ?? "") }));
    setResets((r) => new Set([...r, entry.key]));
  };
  const pendingCount = new Set([...changedKeys, ...resets]).size;

  const save = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const updates = Object.fromEntries(changedKeys.filter((k) => !resets.has(k)).map((k) => [k, valueOf(k)]));
      const result = await request("/console/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ updates, reset: [...resets] }),
      });
      await reload?.();
      const warnings = Array.isArray(result.warnings) ? result.warnings : [];
      const restart = Array.isArray(result.restartRequired) ? result.restartRequired : [];
      setNotice({
        kind: warnings.length ? "" : "ok",
        text: `Saved ${pendingCount} setting${pendingCount === 1 ? "" : "s"}.`
          + (restart.length ? ` Restart navigator to apply: ${restart.join(", ")}.` : " Applied now.")
          + (warnings.length ? ` Note: ${warnings.join("; ")}` : ""),
      });
      setReviewing(false);
    } catch (error) {
      setNotice({ kind: "err", text: `Not saved: ${error.message}` });
    } finally {
      setBusy(false);
    }
  };
  const discard = () => { setDraft(baseline); setResets(new Set()); setReviewing(false); };
  const undoLastSave = async () => {
    if (!(await confirm("Restore the settings from before the last save? Current values are replaced immediately.", { okLabel: "Restore" }))) return;
    setBusy(true);
    try {
      await request("/console/config", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ revert: true }) });
      await reload?.();
      setNotice({ kind: "ok", text: "Restored the settings from before the last save." });
    } catch (error) {
      setNotice({ kind: "err", text: error.message });
    } finally {
      setBusy(false);
    }
  };

  const q = query.trim().toLowerCase();
  const matches = (entry) => !q || [entry.key, labelFor(entry), META[entry.key]?.help, entry.description].some((t) => String(t || "").toLowerCase().includes(q));
  const sectionLabel = (id) => SECTIONS.find((s) => s.id === id)?.label || id;
  const visibleGroups = groups
    .filter((g) => (q ? true : g.section === section))
    .map((g) => ({ ...g, entries: g.keys.map((k) => byKey.get(k)).filter(Boolean) }))
    .filter((g) => {
      if (!g.entries.length) return false;
      if (!q) return true;
      // Search: a list editor shows when its title or any of its settings match;
      // plain groups show only their matching rows (filtered in renderGroup).
      return g.entries.some(matches) || (g.custom && g.title.toLowerCase().includes(q));
    });
  const sectionChanged = (id) => groups.some((g) => g.section === id && g.keys.some((k) => changedKeys.includes(k) || resets.has(k)));

  const renderGroup = (g) => {
    let body;
    if (g.custom === "browsers") {
      body = <BrowsersEditor value={valueOf("BROWSERS")} savedValue={baseline.BROWSERS} onChange={(v) => setValue("BROWSERS", v)} health={health} />;
    } else if (g.custom === "engines") {
      body = (
        <EnginesEditor
          engines={config.availableEngines || config.engines || []}
          draft={Object.fromEntries(g.keys.map((k) => [k, valueOf(k)]))}
          saved={baseline}
          onPatch={patch}
          onResetAll={() => g.keys.forEach((k) => { const entry = byKey.get(k); if (entry) resetKey(entry); })}
        />
      );
    } else if (g.custom === "models") {
      body = <ModelsEditor value={valueOf("POST_PROCESSOR_MODELS")} savedValue={baseline.POST_PROCESSOR_MODELS} onChange={(v) => setValue("POST_PROCESSOR_MODELS", v)} />;
    } else if (g.custom === "tools") {
      body = <ToolsEditor value={valueOf("DISABLE_TOOLS")} savedValue={baseline.DISABLE_TOOLS} tools={config.tools || []} onChange={(v) => setValue("DISABLE_TOOLS", v)} />;
    } else {
      body = g.entries.filter(matches).map((entry) => (
        <SettingRow
          key={entry.key}
          entry={entry}
          value={valueOf(entry.key)}
          saved={baseline[entry.key]}
          error={errorOf(entry)}
          onChange={(v) => setValue(entry.key, v)}
          onReset={() => resetKey(entry)}
          showSection={q ? sectionLabel(g.section) : ""}
        />
      ));
    }
    return (
      <section className="v2-group" key={g.id}>
        <div className="v2-group-head">
          <h3>{g.title}</h3>
          {g.help ? <p>{g.help}</p> : null}
          {q && g.custom ? <span className="v2-row-section">{sectionLabel(g.section)}</span> : null}
        </div>
        {body}
      </section>
    );
  };

  return (
    <div className="v2 v2-page">
      <div className="v2-toolbar">
        <span className="v2-title">Manage<small>saved to {String(config.envPath || ".env").split(/[\\/]/).pop()}</small></span>
        <a className="v2-classic-link" href="/console/manage-classic" title="The previous Manage page, kept as a fallback">Classic view</a>
        <span className="v2-spacer" />
        <TextInput className="v2-search" type="search" value={query} onChange={setQuery} placeholder="Find a setting…" aria-label="Find a setting" />
        <Button kind="ghost" onClick={undoLastSave} disabled={busy} title="Restore the .env backup taken before the last save">Undo last save</Button>
      </div>
      {notice ? <div className={`v2-notice ${notice.kind}`} role="status">{notice.text}</div> : null}
      <div className="v2-settings">
        <nav className="v2-nav" aria-label="Settings sections">
          {SECTIONS.map((s) => (
            <div key={s.id}>
              {s.separated ? <div className="v2-nav-sep" /> : null}
              <button
                type="button"
                className={!q && section === s.id ? "active" : ""}
                aria-current={!q && section === s.id ? "page" : undefined}
                onClick={() => { setQuery(""); setSection(s.id); }}
              >
                <span className="v2-nav-label">{s.label}</span>
                {sectionChanged(s.id) ? <span className="v2-nav-dot" title="Unsaved changes" /> : null}
              </button>
            </div>
          ))}
        </nav>
        <div className="v2-content">
          {visibleGroups.length ? visibleGroups.map(renderGroup) : <p className="v2-group v2-muted">No setting matches “{query}”.</p>}
        </div>
      </div>
      {pendingCount ? (
        <div className="v2-savebar-wrap">
          {reviewing ? (
            <ul className="v2-diff" aria-label="Changes to save">
              {[...new Set([...changedKeys, ...resets])].map((key) => {
                const entry = byKey.get(key);
                return (
                  <li key={key}>
                    <span><b>{labelFor(entry)}</b> <code className="v2-muted">{key}</code></span>
                    <span>
                      {resets.has(key) ? <ins>reset to default</ins> : (
                        <><del>{displayValue(entry, baseline[key])}</del> → <ins>{displayValue(entry, valueOf(key))}</ins></>
                      )}
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : null}
          <div className="v2-savebar">
            <b>{pendingCount} unsaved change{pendingCount === 1 ? "" : "s"}</b>
            <Button kind="ghost" size="small" onClick={() => setReviewing((r) => !r)}>{reviewing ? "Hide" : "Review"}</Button>
            {invalidKeys.length ? <span className="v2-error">Fix {invalidKeys.length} invalid value{invalidKeys.length === 1 ? "" : "s"} first.</span> : null}
            <span className="v2-spacer" />
            <Button onClick={discard} disabled={busy}>Discard</Button>
            <Button kind="primary" onClick={save} disabled={busy || invalidKeys.length > 0}>{busy ? "Saving…" : "Save changes"}</Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
