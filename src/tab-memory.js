/**
 * Remembers navigator's own (agent) tabs across a restart.
 *
 * Navigator's target registry lives in memory, but the tabs it opens on an
 * external browser (cloakbrowser, lightpanda, a relay browser) outlive the
 * process. Without a record, a restart left every such tab open for good and
 * nothing could ever close it. Each tab is stored with the browser's own
 * target id, so after a restart it can be found again: re-bound when an agent
 * uses its id, or closed once it has been idle past the timeout.
 *
 * Stored as one JSON value in the app_state table of navigator.db. Every call
 * is best-effort: a missing or failing database never breaks a devtools call.
 */
import * as db from "./db.js";

const KEY = "devtools.rememberedTabs";

function ready() {
  try {
    return typeof db.isDbReady === "function" && db.isDbReady();
  } catch {
    return false;
  }
}

/** The remembered tabs, or null while the database is not ready yet. */
export function loadRememberedTabs() {
  if (!ready()) return null;
  try {
    const raw = db.getAppState(KEY);
    if (!raw) return [];
    const list = JSON.parse(raw);
    return Array.isArray(list)
      ? list.filter((r) => r && typeof r.targetId === "string" && typeof r.realId === "string" && r.backend)
      : [];
  } catch {
    return [];
  }
}

/** Replace the remembered tabs. Returns false when nothing could be written. */
export function saveRememberedTabs(records) {
  if (!ready()) return false;
  try {
    db.setAppState(KEY, JSON.stringify(records));
    return true;
  } catch {
    return false;
  }
}
