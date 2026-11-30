import { useState } from "react";
import { Button, Switch, TextInput } from "../ui.jsx";

const MASK = "********";
const DEFAULT_KEY_VAR = { exa_api: "EXA_API_KEY", linkup_api: "LINKUP_API_KEY", tavily_api: "TAVILY_API_KEY", firecrawl_api: "FIRECRAWL_API_KEY" };
const toList = (value) => String(value || "").split(",").map((t) => t.trim()).filter(Boolean);
const label = (id) => id.replace(/_api$/, "").replace(/^\w/, (c) => c.toUpperCase()) + (id.endsWith("_api") ? " API" : "");

function KeyCell({ value, savedValue, onChange }) {
  const [replacing, setReplacing] = useState(false);
  const isSaved = value === MASK;
  if (isSaved && !replacing) {
    return (
      <span className="v2-unit">
        <span className="v2-chip brand">Key saved</span>
        <Button size="small" onClick={() => setReplacing(true)}>Replace</Button>
        <Button size="small" kind="danger" onClick={() => onChange("")}>Remove</Button>
      </span>
    );
  }
  return (
    <span className="v2-unit">
      <TextInput
        type="password"
        autoComplete="off"
        value={value === MASK ? "" : value}
        onChange={onChange}
        changed={value !== savedValue}
        placeholder={savedValue === MASK ? "New key (empty removes it)" : "Paste API key"}
        aria-label="API key"
      />
      {replacing ? <Button size="small" onClick={() => { setReplacing(false); if (value !== savedValue) onChange(savedValue); }}>Keep old</Button> : null}
    </span>
  );
}

/**
 * Search engines: which ones web_search may use, which keep a window warm, and
 * the keys hosted engines need. An API engine without a key cannot be switched
 * on; entering a key switches it on (the usual reason to add one).
 */
export function EnginesEditor({ engines, draft, saved, onPatch, onResetAll }) {
  const enabled = toList(draft.SEARCH_ENABLED_ENGINES);
  const warm = toList(draft.SEARCH_ROUTE_WARMUP_ENGINES);
  const keyVar = (e) => e.keyVar || DEFAULT_KEY_VAR[e.id] || null;
  const hasKey = (e) => !keyVar(e) || Boolean(String(draft[keyVar(e)] || "").trim());
  const ordered = [...(engines || [])].sort((a, b) => Number(Boolean(keyVar(a))) - Number(Boolean(keyVar(b))));
  const setIn = (list, id, on) => (on ? [...new Set([...list, id])] : list.filter((x) => x !== id)).join(",");
  return (
    <>
    <div className="v2-table-wrap">
      <table className="v2-table">
        <thead>
          <tr><th>Engine</th><th>Kind</th><th style={{ width: 70 }}>Use</th><th style={{ width: 96 }}>Warm start</th><th>API key</th></tr>
        </thead>
        <tbody>
          {ordered.map((e) => {
            const kv = keyVar(e);
            const on = enabled.includes(e.id);
            const canUse = hasKey(e);
            const changedRow = on !== toList(saved.SEARCH_ENABLED_ENGINES).includes(e.id)
              || warm.includes(e.id) !== toList(saved.SEARCH_ROUTE_WARMUP_ENGINES).includes(e.id)
              || (kv && draft[kv] !== saved[kv]);
            return (
              <tr key={e.id} className={changedRow ? "changed" : ""}>
                <td className="v2-cell-main">{label(e.id)}</td>
                <td className="v2-muted">{e.isBrowser ? "Browser" : "API"}</td>
                <td>
                  <Switch
                    checked={on && canUse}
                    disabled={!canUse}
                    onChange={(v) => onPatch({ SEARCH_ENABLED_ENGINES: setIn(enabled, e.id, v) })}
                    label={!canUse ? "needs key" : ""}
                  />
                </td>
                <td>{e.isBrowser ? <Switch checked={warm.includes(e.id)} onChange={(v) => onPatch({ SEARCH_ROUTE_WARMUP_ENGINES: setIn(warm, e.id, v) })} /> : <span className="v2-muted">—</span>}</td>
                <td>
                  {kv ? (
                    <KeyCell
                      value={draft[kv] ?? ""}
                      savedValue={saved[kv] ?? ""}
                      onChange={(v) => {
                        const patch = { [kv]: v };
                        if (String(v).trim() && !on) patch.SEARCH_ENABLED_ENGINES = setIn(enabled, e.id, true);
                        if (!String(v).trim() && on) patch.SEARCH_ENABLED_ENGINES = setIn(enabled, e.id, false);
                        onPatch(patch);
                      }}
                    />
                  ) : <span className="v2-muted">not needed</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
    {onResetAll ? (
      <div className="v2-list-actions">
        <Button kind="ghost" onClick={onResetAll} title="Engine choice, warm start and API keys back to their defaults (staged until you save)">Reset search engines to defaults</Button>
      </div>
    ) : null}
    </>
  );
}
