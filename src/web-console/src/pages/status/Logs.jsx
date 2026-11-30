import { useState } from "react";
import { classifyError } from "../../lib/request.js";
import { Panel, Empty, Pill } from "../../components/ui.jsx";

export const ERROR_FILTERS = ["All", "Web Browsing", "DevTools", "System"];

// The newest few errors answer "is something wrong right now?"; the rest is a
// click away instead of a screen-long list under the dashboard.
const COLLAPSED_ERRORS = 6;

export function Logs({ logs }) {
  const [filter, setFilter] = useState("All");
  const [showAll, setShowAll] = useState(false);
  const counts = { All: logs.length };
  ERROR_FILTERS.slice(1).forEach((family) => {
    counts[family] = logs.filter((entry) => classifyError(entry).family === family).length;
  });
  const filtered =
    filter === "All"
      ? logs
      : logs.filter((entry) => classifyError(entry).family === filter);
  return (
    <Panel title="Recent errors" sub="latest tool failures" wide>
      <div className="log-filter">
        {ERROR_FILTERS.map((name) => (
          <button
            key={name}
            className={filter === name ? "active" : ""}
            onClick={() => setFilter(name)}
          >
            {name} <b>{counts[name]}</b>
          </button>
        ))}
      </div>
      {filtered.length ? (
        <div className="logs">
          {(showAll ? filtered : filtered.slice(0, COLLAPSED_ERRORS)).map((entry, index) => {
            const info = classifyError(entry);
            return (
              <div className="log-entry" key={`${entry.ts}-${index}`}>
                <div className="log-row">
                  <b>{entry.tool || entry.level || "error"}</b>
                  <Pill
                    tone={
                      info.critical
                        ? "err"
                        : info.expected
                          ? "off"
                          : "info"
                    }
                  >
                    {info.expected
                      ? "expected input"
                      : info.critical
                        ? "critical"
                        : info.family}
                  </Pill>
                  <span>{entry.ts || ""}</span>
                </div>
                <div className="item-detail">
                  {entry.error || entry.message || "Unknown error"}
                </div>
              </div>
            );
          })}
          {filtered.length > COLLAPSED_ERRORS && (
            <button type="button" className="button small logs-more" onClick={() => setShowAll(!showAll)}>
              {showAll ? "Show fewer" : `Show all ${filtered.length}`}
            </button>
          )}
        </div>
      ) : (
        <Empty>No tool errors match this filter.</Empty>
      )}
    </Panel>
  );
}
