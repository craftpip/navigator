import { formatBytes } from "../../lib/format.js";
import { Trend } from "../../components/ui.jsx";

/**
 * Runtime strip (plan 93): page capacity, search windows, cache and server as
 * one compact row under the overview. It used to be a tall "Activity" card that
 * sat alone in its grid row and left most of the row empty.
 */
export function Runtime({ health, stats, history }) {
  const limiter = health.pageLimiter || {};
  const windows = health.searchWindows || {};
  const cache = stats.cache || {};
  const hits = stats.counters?.cacheHits || 0;
  const misses = stats.counters?.cacheMisses || 0;
  const cells = [
    {
      label: "Page capacity",
      value: `${limiter.inUse ?? 0} / ${limiter.maxConcurrentPageOps ?? "?"}`,
      detail: limiter.queued ? `${limiter.queued} waiting` : "slots in use",
      tone: limiter.queued ? "warn" : "",
      trend: <Trend label="" values={history.slots} color="var(--blue)" />,
    },
    { label: "Search windows", value: windows.total || 0, detail: "open across routes" },
    {
      label: "Cache",
      value: cache.total || 0,
      detail: hits + misses ? `entries · ${Math.round((hits / (hits + misses)) * 100)}% hits` : "entries · nothing cached yet",
    },
    {
      label: "Server",
      value: formatBytes(stats.memory?.rss),
      detail: `memory · ${stats.sessions ?? 0} MCP client${stats.sessions === 1 ? "" : "s"}`,
      trend: <Trend label="" values={history.memory} color="var(--blue)" />,
    },
  ];
  return (
    <section className="runtime-strip" aria-label="Runtime">
      {cells.map((cell) => (
        <div key={cell.label} className={`runtime-cell${cell.tone ? ` ${cell.tone}` : ""}`}>
          <div className="runtime-text">
            <span className="runtime-label">{cell.label}</span>
            <span className="runtime-value">{cell.value}</span>
            <span className="runtime-detail">{cell.detail}</span>
          </div>
          {cell.trend ? <div className="runtime-trend">{cell.trend}</div> : null}
        </div>
      ))}
    </section>
  );
}
