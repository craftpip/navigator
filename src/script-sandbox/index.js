/**
 * Script sandbox (plan 83) — runs a user extraction script (per-call
 * web_fetch `script`, web_fetch_setup managed scripts, static script hints,
 * /extract?hint=) without giving it the Node process.
 *
 * Layers:
 *   main thread  ScriptSandbox  — owns the deadline; spawns one worker per
 *                                 run and terminate()s it on timeout/abort
 *                PageBridge     — executes whitelisted page ops on the real
 *                                 Puppeteer page (URL policy enforced)
 *   worker       SandboxWorker  — vm context with no worker-realm objects;
 *                                 forwards page calls over parentPort
 *   vm context   bootstrapContext — the whole script-facing API, built
 *                                 inside the context realm (the membrane)
 *
 * Script-facing globals: page (whitelisted subset of the Puppeteer Page API,
 * values are JSON, no element handles), capturePageState(), console,
 * setTimeout/setInterval/clear*, queueMicrotask, URL, URLSearchParams, plus
 * the standard JavaScript built-ins. No require/import/process/fs/net.
 */
import { Worker } from "node:worker_threads";
import { compileScriptSource } from "./compile.js";
import { PageBridge } from "./page-bridge.js";

export { compileScriptSource } from "./compile.js";
export { PageBridge } from "./page-bridge.js";

const WORKER_URL = new URL("./worker.js", import.meta.url);
const WORKER_RESOURCE_LIMITS = Object.freeze({ maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 });

/** Error whose message is already user-facing ("Script hint …"). */
export class ScriptSandboxError extends Error {
  constructor(message, { timedOut = false } = {}) {
    super(message);
    this.name = "ScriptSandboxError";
    this.timedOut = timedOut;
  }
}

export class ScriptSandbox {
  /**
   * @param {object} options
   * @param {object} options.page - Puppeteer page the script drives
   * @param {number} options.timeoutMs - hard wall-clock budget (worker is killed at the deadline)
   * @param {() => Promise<object>} [options.capturePageState]
   * @param {AbortSignal} [options.signal]
   * @param {(level: string, text: string) => void} [options.onLog]
   * @param {object} [options.env] - env used for the URL policy
   */
  constructor({ page, timeoutMs, capturePageState, signal = null, onLog = null, env = process.env }) {
    this.page = page;
    this.timeoutMs = timeoutMs;
    this.capturePageState = capturePageState;
    this.signal = signal;
    this.onLog = onLog || ((level, text) => (console[level] || console.log)(`[script] ${text}`));
    this.env = env;
  }

  /** Run `source` (a function body). Resolves the script's JSON-round-tripped return value. */
  async run(source) {
    // Fail fast on syntax errors without a worker; the worker compiles again
    // through the same function, so the verdict cannot differ.
    try {
      compileScriptSource(source);
    } catch (error) {
      throw new ScriptSandboxError(`Script hint failed: ${error.message}`);
    }
    if (this.signal?.aborted) throw new ScriptSandboxError("Script extraction aborted before execution");

    const bridge = new PageBridge(this.page, {
      capturePageState: this.capturePageState,
      deadline: Date.now() + this.timeoutMs,
      env: this.env
    });
    let initialUrl = "";
    try { initialUrl = String(this.page.url() || ""); } catch {}

    const worker = new Worker(WORKER_URL, {
      workerData: { source, initialUrl },
      execArgv: ["--experimental-vm-modules", "--no-warnings"],
      env: {},
      resourceLimits: WORKER_RESOURCE_LIMITS
    });

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.signal?.removeEventListener?.("abort", onAbort);
        bridge.close();
        worker.terminate().catch(() => {});
        if (error) reject(error);
        else resolve(value);
      };
      const timer = setTimeout(
        () => finish(new ScriptSandboxError(`Script hint timed out after ${this.timeoutMs}ms`, { timedOut: true })),
        this.timeoutMs
      );
      const onAbort = () => finish(new ScriptSandboxError("Script extraction aborted during execution"));
      this.signal?.addEventListener?.("abort", onAbort, { once: true });

      worker.on("message", (message) => {
        if (settled || !message || typeof message !== "object") return;
        if (message.type === "call") this.serveCall(worker, bridge, message);
        else if (message.type === "log") this.onLog(message.level, message.text);
        else if (message.type === "done") {
          if (!message.ok) return finish(new ScriptSandboxError(`Script hint failed: ${message.message || "script error"}`));
          try {
            finish(null, message.json ? JSON.parse(message.json).v : undefined);
          } catch {
            finish(new ScriptSandboxError("Script hint failed: script result could not be decoded"));
          }
        }
      });
      worker.on("error", (error) => {
        const oom = error?.code === "ERR_WORKER_OUT_OF_MEMORY";
        finish(new ScriptSandboxError(`Script hint failed: ${oom ? "script exceeded its memory limit" : String(error?.message || error)}`));
      });
      worker.on("exit", (code) => finish(new ScriptSandboxError(`Script hint failed: script worker exited unexpectedly (code ${code})`)));
    });
  }

  async serveCall(worker, bridge, { id, op, payload }) {
    let reply;
    try {
      const value = await bridge.handle(String(op), String(payload));
      let text;
      try {
        text = JSON.stringify({ v: value });
      } catch {
        throw new Error(`page.${op} returned a value that is not JSON-serializable`);
      }
      reply = { type: "reply", id, ok: true, text: text ?? "", url: bridge.currentUrl() };
    } catch (error) {
      reply = { type: "reply", id, ok: false, text: String(error?.message || error), url: bridge.currentUrl() };
    }
    if (bridge.closed) return;
    try { worker.postMessage(reply); } catch {}
  }
}

/** Convenience: run one script with a fresh sandbox. */
export function runSandboxedScript(source, options) {
  return new ScriptSandbox(options).run(source);
}
