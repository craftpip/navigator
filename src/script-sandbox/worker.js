/**
 * Script sandbox worker (plan 83).
 *
 * One worker per script run. The main thread can `worker.terminate()` it at
 * the deadline — a real kill that also stops `while (true) await 0;` and
 * synchronous loops, which a vm `timeout` alone cannot.
 *
 * Inside, the user script runs in a vm context that receives no worker-realm
 * objects: `bootstrapContext` is evaluated from source inside the context and
 * builds the whole script-facing API there (see context-bootstrap.js). This
 * module only exchanges primitives with it.
 *
 * Page calls are forwarded to the main thread over `parentPort`, which holds
 * the real Puppeteer page and executes a whitelist (page-bridge.js).
 */
import vm from "node:vm";
import { parentPort, workerData } from "node:worker_threads";
import { compileScriptSource } from "./compile.js";
import { bootstrapContext } from "./context-bootstrap.js";

const MAX_LOG_CHARS = 4000;
const LOG_LEVELS = new Set(["log", "info", "warn", "error", "debug"]);
const URL_SETTABLE = new Set(["href", "protocol", "username", "password", "host", "hostname", "port", "pathname", "search", "hash"]);

// A floating promise the script never awaited must not crash the worker
// (and must not be inspected here — the reason is a context-realm value).
process.on("unhandledRejection", () => {});

class SandboxWorker {
  constructor({ source, initialUrl }) {
    this.source = source;
    this.initialUrl = typeof initialUrl === "string" ? initialUrl : "";
    this.timers = new Map();
    this.finished = false;
    this.api = null;
    this.context = vm.createContext(Object.create(null), {
      name: "script-hint",
      // Dynamic import() would otherwise reject with a worker-realm Node
      // error (a constructor chain to `process`). Reject it with a
      // context-realm error instead — also covers eval'd code.
      importModuleDynamically: () => this.denyImport()
    });
  }

  denyImport() {
    throw this.api ? this.api.makeError("import() is not available in scripts") : undefined;
  }

  /** The one function the context can call. Primitives in, string|undefined out, never throws. */
  bridge(op, a, b, c) {
    try {
      switch (op) {
        case "call":
          if (typeof a === "number" && typeof b === "string" && typeof c === "string") {
            parentPort.postMessage({ type: "call", id: a, op: b, payload: c });
          }
          return undefined;
        case "log":
          if (typeof a === "string" && LOG_LEVELS.has(a) && typeof b === "string") {
            parentPort.postMessage({ type: "log", level: a, text: b.slice(0, MAX_LOG_CHARS) });
          }
          return undefined;
        case "timer":
          if (typeof a === "number" && typeof b === "number") this.startTimer(a, b, c === 1);
          return undefined;
        case "clearTimer":
          if (typeof a === "number") this.stopTimer(a);
          return undefined;
        case "url":
          return typeof a === "string" ? urlOperation(a) : undefined;
        case "done":
          this.finish(a === 1, typeof b === "string" ? b : "");
          return undefined;
        default:
          return undefined;
      }
    } catch {
      return undefined;
    }
  }

  startTimer(id, delay, repeat) {
    const fire = () => {
      if (!repeat) this.timers.delete(id);
      this.api?.fireTimer(id);
    };
    const handle = repeat ? setInterval(fire, Math.max(1, delay)) : setTimeout(fire, delay);
    this.timers.set(id, { handle, repeat });
  }

  stopTimer(id) {
    const timer = this.timers.get(id);
    if (!timer) return;
    this.timers.delete(id);
    if (timer.repeat) clearInterval(timer.handle);
    else clearTimeout(timer.handle);
  }

  finish(ok, text) {
    if (this.finished) return;
    this.finished = true;
    for (const id of [...this.timers.keys()]) this.stopTimer(id);
    parentPort.postMessage(ok ? { type: "done", ok: true, json: text } : { type: "done", ok: false, message: text });
  }

  onMessage(message) {
    if (!message || message.type !== "reply" || !this.api) return;
    const id = typeof message.id === "number" ? message.id : -1;
    const text = typeof message.text === "string" ? message.text : "";
    const url = typeof message.url === "string" ? message.url : undefined;
    this.api.deliver(id, message.ok === true ? 1 : 0, text, url);
  }

  start() {
    parentPort.on("message", (message) => this.onMessage(message));

    const bootstrap = new vm.Script(`(${bootstrapContext.toString()})`, { filename: "sandbox-bootstrap" });
    const install = bootstrap.runInContext(this.context);
    this.api = install((op, a, b, c) => this.bridge(op, a, b, c), this.initialUrl);

    let compiled;
    try {
      compiled = compileScriptSource(this.source, { importModuleDynamically: () => this.denyImport() });
    } catch (error) {
      this.finish(false, String(error?.message || error));
      return;
    }
    let promise;
    try {
      promise = compiled.runInContext(this.context);
    } catch {
      // The wrapper is an async IIFE, so user errors arrive as rejections;
      // a synchronous throw here is an engine-level failure (stack overflow).
      this.finish(false, "script failed to start");
      return;
    }
    this.api.settle(promise);
  }
}

function urlParts(u) {
  return {
    href: u.href,
    origin: u.origin,
    protocol: u.protocol,
    username: u.username,
    password: u.password,
    host: u.host,
    hostname: u.hostname,
    port: u.port,
    pathname: u.pathname,
    search: u.search,
    hash: u.hash
  };
}

function urlOperation(json) {
  try {
    const request = JSON.parse(json);
    switch (request?.op) {
      case "parse":
        return JSON.stringify(urlParts(request.base === undefined ? new URL(String(request.input)) : new URL(String(request.input), String(request.base))));
      case "set": {
        const u = new URL(String(request.href));
        if (URL_SETTABLE.has(request.key)) u[request.key] = String(request.value);
        return JSON.stringify(urlParts(u));
      }
      case "params.parse":
        return JSON.stringify({ pairs: [...new URLSearchParams(String(request.input ?? ""))] });
      case "params.serialize": {
        const pairs = Array.isArray(request.pairs) ? request.pairs.map((p) => [String(p?.[0]), String(p?.[1])]) : [];
        return JSON.stringify({ value: new URLSearchParams(pairs).toString() });
      }
      default:
        return JSON.stringify({ error: "unknown URL operation" });
    }
  } catch (error) {
    return JSON.stringify({ error: String(error?.message || error) });
  }
}

new SandboxWorker(workerData || {}).start();
