/**
 * The in-context half of the script sandbox membrane (plan 83).
 *
 * `bootstrapContext` is NEVER called in the worker's own realm. The worker
 * takes its source text (`bootstrapContext.toString()`) and evaluates it
 * inside the vm context, so every object it creates — `page`, `console`,
 * timers, URL, promises, errors, the result — belongs to the context realm.
 * Walking `.constructor.constructor` from any of them reaches the context's
 * own `Function`, whose global has no `process`/`require`.
 *
 * The only worker-realm value the context ever holds is `bridge`, captured in
 * this closure and never exposed. Bridge calls carry primitives only (numbers
 * and JSON strings), and the bridge returns a string or undefined — never an
 * object, never a thrown host error (any throw is replaced by a fresh
 * context-realm Error below).
 *
 * Rules for editing this function:
 *  - it must not reference anything from module scope (it is re-evaluated
 *    from source in another realm — module bindings do not exist there);
 *  - never pass `bridge`, or anything the worker returned other than a
 *    primitive, to user-reachable code;
 *  - use the intrinsics captured at the top, not live globals, so user code
 *    that patches JSON/Promise/Map after bootstrap cannot redirect us.
 */
export function bootstrapContext(bridge, initialUrl) {
  "use strict";
  const global = globalThis;
  const $Promise = Promise;
  const $then = Promise.prototype.then;
  const $apply = Reflect.apply;
  const $stringify = JSON.stringify;
  const $parse = JSON.parse;
  const $String = String;
  const $Error = Error;
  const $TypeError = TypeError;
  const $fnToString = Function.prototype.toString;
  const $Map = Map;
  const $WeakMap = WeakMap;
  const mapGet = Map.prototype.get;
  const mapSet = Map.prototype.set;
  const mapHas = Map.prototype.has;
  const mapDelete = Map.prototype.delete;
  const wmGet = WeakMap.prototype.get;
  const wmSet = WeakMap.prototype.set;
  const $defineProperty = Object.defineProperty;
  const $freeze = Object.freeze;
  const $isArray = Array.isArray;
  const $push = Array.prototype.push;
  const $join = Array.prototype.join;
  const $slice = String.prototype.slice;
  const MAX_LOG_CHARS = 4000;

  // Structured CallSites (Error.prepareStackTrace) are a classic way to grab
  // `this`/function values from frames below the context. Lock it off.
  try {
    $defineProperty($Error, "prepareStackTrace", { value: undefined, writable: false, configurable: false });
  } catch {}

  function send(op, a, b, c) {
    let out;
    try {
      out = bridge(op, a, b, c);
    } catch {
      // Never let a host error object into the context.
      throw new $Error("script sandbox bridge failure");
    }
    return typeof out === "string" ? out : undefined;
  }

  function messageOf(error) {
    try {
      if (error && typeof error === "object" && typeof error.message === "string") return error.message;
      return $String(error);
    } catch {
      return "unknown error";
    }
  }

  // ── Async page calls ──────────────────────────────────────────────
  let nextCallId = 1;
  const pending = new $Map();
  let currentUrl = typeof initialUrl === "string" ? initialUrl : "";

  function call(op, args) {
    let payload;
    try {
      payload = $stringify(args);
    } catch (error) {
      return $Promise.reject(new $TypeError(`page.${op}: arguments must be JSON-serializable (${messageOf(error)})`));
    }
    const id = nextCallId++;
    return new $Promise((resolve, reject) => {
      $apply(mapSet, pending, [id, { resolve, reject }]);
      send("call", id, op, payload);
    });
  }

  function deliver(id, ok, text, url) {
    if (!$apply(mapHas, pending, [id])) return;
    const entry = $apply(mapGet, pending, [id]);
    $apply(mapDelete, pending, [id]);
    if (typeof url === "string") currentUrl = url;
    if (ok === 1) {
      let value;
      try {
        value = typeof text === "string" && text ? $parse(text).v : undefined;
      } catch {
        value = undefined;
      }
      entry.resolve(value);
    } else {
      entry.reject(new $Error(typeof text === "string" ? text : "page call failed"));
    }
  }

  // ── Timers (real timers live in the worker; callbacks stay here) ──
  let nextTimerId = 1;
  const timers = new $Map();

  function addTimer(fn, ms, args, repeat) {
    if (typeof fn !== "function") throw new $TypeError("timer callback must be a function");
    const id = nextTimerId++;
    let delay = +ms;
    if (!(delay >= 0)) delay = 0;
    $apply(mapSet, timers, [id, { fn, args, repeat }]);
    send("timer", id, delay, repeat ? 1 : 0);
    return id;
  }

  function clearTimer(id) {
    if (typeof id !== "number" || !$apply(mapHas, timers, [id])) return;
    $apply(mapDelete, timers, [id]);
    send("clearTimer", id);
  }

  function fireTimer(id) {
    if (!$apply(mapHas, timers, [id])) return;
    const timer = $apply(mapGet, timers, [id]);
    if (!timer.repeat) $apply(mapDelete, timers, [id]);
    try {
      $apply(timer.fn, undefined, timer.args);
    } catch (error) {
      log("error", ["Uncaught error in timer callback:", error]);
    }
  }

  // ── console ───────────────────────────────────────────────────────
  function formatArg(value) {
    if (typeof value === "string") return value;
    try {
      if (value instanceof $Error) return `${value.name}: ${value.message}`;
      const json = $stringify(value);
      return json === undefined ? $String(value) : json;
    } catch {
      try {
        return $String(value);
      } catch {
        return "[unprintable]";
      }
    }
  }

  function log(level, args) {
    const parts = [];
    for (let i = 0; i < args.length; i++) $apply($push, parts, [formatArg(args[i])]);
    let text = $apply($join, parts, [" "]);
    if (text.length > MAX_LOG_CHARS) text = `${$apply($slice, text, [0, MAX_LOG_CHARS])}…`;
    send("log", level, text);
  }

  const consoleApi = $freeze({
    log: (...args) => log("log", args),
    info: (...args) => log("info", args),
    warn: (...args) => log("warn", args),
    error: (...args) => log("error", args),
    debug: (...args) => log("debug", args)
  });

  // ── URL / URLSearchParams (parsing done by the worker's WHATWG URL) ─
  function urlOp(request) {
    const out = send("url", $stringify(request));
    if (out === undefined) throw new $TypeError("URL operation failed");
    const reply = $parse(out);
    if (typeof reply.error === "string") throw new $TypeError(reply.error);
    return reply;
  }

  const URL_KEYS = ["href", "origin", "protocol", "username", "password", "host", "hostname", "port", "pathname", "search", "hash"];
  const urlState = new $WeakMap();
  const paramsState = new $WeakMap();

  function stateOf(map, self, name) {
    const state = $apply(wmGet, map, [self]);
    if (!state) throw new $TypeError(`Illegal invocation of ${name}`);
    return state;
  }

  class URLSearchParams {
    constructor(init) {
      let pairs = [];
      if (init instanceof URLSearchParams) {
        const src = stateOf(paramsState, init, "URLSearchParams").pairs;
        for (let i = 0; i < src.length; i++) $apply($push, pairs, [[src[i][0], src[i][1]]]);
      } else if (typeof init === "string") {
        pairs = urlOp({ op: "params.parse", input: init }).pairs;
      } else if (init && typeof init === "object") {
        if ($isArray(init)) {
          for (let i = 0; i < init.length; i++) {
            const pair = init[i];
            if (!pair || pair.length !== 2) throw new $TypeError("Each query pair must be an iterable [name, value] tuple");
            $apply($push, pairs, [[$String(pair[0]), $String(pair[1])]]);
          }
        } else {
          const keys = Object.keys(init);
          for (let i = 0; i < keys.length; i++) $apply($push, pairs, [[keys[i], $String(init[keys[i]])]]);
        }
      } else if (init !== undefined && init !== null) {
        pairs = urlOp({ op: "params.parse", input: $String(init) }).pairs;
      }
      $apply(wmSet, paramsState, [this, { pairs, owner: null }]);
    }
    get size() { return stateOf(paramsState, this, "URLSearchParams").pairs.length; }
    append(name, value) {
      const state = stateOf(paramsState, this, "URLSearchParams");
      $apply($push, state.pairs, [[$String(name), $String(value)]]);
      syncOwner(state, this);
    }
    delete(name, value) {
      const state = stateOf(paramsState, this, "URLSearchParams");
      const key = $String(name);
      const kept = [];
      for (let i = 0; i < state.pairs.length; i++) {
        const pair = state.pairs[i];
        if (pair[0] === key && (value === undefined || pair[1] === $String(value))) continue;
        $apply($push, kept, [pair]);
      }
      state.pairs = kept;
      syncOwner(state, this);
    }
    get(name) {
      const key = $String(name);
      const pairs = stateOf(paramsState, this, "URLSearchParams").pairs;
      for (let i = 0; i < pairs.length; i++) if (pairs[i][0] === key) return pairs[i][1];
      return null;
    }
    getAll(name) {
      const key = $String(name);
      const pairs = stateOf(paramsState, this, "URLSearchParams").pairs;
      const out = [];
      for (let i = 0; i < pairs.length; i++) if (pairs[i][0] === key) $apply($push, out, [pairs[i][1]]);
      return out;
    }
    has(name, value) {
      const key = $String(name);
      const pairs = stateOf(paramsState, this, "URLSearchParams").pairs;
      for (let i = 0; i < pairs.length; i++) {
        if (pairs[i][0] === key && (value === undefined || pairs[i][1] === $String(value))) return true;
      }
      return false;
    }
    set(name, value) {
      const state = stateOf(paramsState, this, "URLSearchParams");
      const key = $String(name);
      const out = [];
      let placed = false;
      for (let i = 0; i < state.pairs.length; i++) {
        const pair = state.pairs[i];
        if (pair[0] !== key) $apply($push, out, [pair]);
        else if (!placed) {
          $apply($push, out, [[key, $String(value)]]);
          placed = true;
        }
      }
      if (!placed) $apply($push, out, [[key, $String(value)]]);
      state.pairs = out;
      syncOwner(state, this);
    }
    sort() {
      const state = stateOf(paramsState, this, "URLSearchParams");
      // Stable insertion sort by name (spec: stable, by code units).
      const arr = state.pairs;
      for (let i = 1; i < arr.length; i++) {
        const cur = arr[i];
        let j = i - 1;
        while (j >= 0 && arr[j][0] > cur[0]) {
          arr[j + 1] = arr[j];
          j--;
        }
        arr[j + 1] = cur;
      }
      syncOwner(state, this);
    }
    forEach(callback, thisArg) {
      const pairs = stateOf(paramsState, this, "URLSearchParams").pairs;
      for (let i = 0; i < pairs.length; i++) $apply(callback, thisArg, [pairs[i][1], pairs[i][0], this]);
    }
    *entries() {
      const pairs = stateOf(paramsState, this, "URLSearchParams").pairs;
      for (let i = 0; i < pairs.length; i++) yield [pairs[i][0], pairs[i][1]];
    }
    *keys() { for (const [key] of this.entries()) yield key; }
    *values() { for (const [, value] of this.entries()) yield value; }
    [Symbol.iterator]() { return this.entries(); }
    toString() {
      const pairs = stateOf(paramsState, this, "URLSearchParams").pairs;
      if (!pairs.length) return "";
      return urlOp({ op: "params.serialize", pairs }).value;
    }
  }

  function syncOwner(state, params) {
    if (!state.owner) return;
    const owner = stateOf(urlState, state.owner, "URL");
    const search = params.toString();
    owner.parts = urlOp({ op: "set", href: owner.parts.href, key: "search", value: search });
  }

  class URL {
    constructor(input, base) {
      const request = { op: "parse", input: $String(input) };
      if (base !== undefined) request.base = $String(base);
      $apply(wmSet, urlState, [this, { parts: urlOp(request), params: null }]);
    }
    static canParse(input, base) {
      try {
        new URL(input, base);
        return true;
      } catch {
        return false;
      }
    }
    get searchParams() {
      const state = stateOf(urlState, this, "URL");
      if (!state.params) {
        state.params = new URLSearchParams(state.parts.search);
        stateOf(paramsState, state.params, "URLSearchParams").owner = this;
      }
      return state.params;
    }
    toString() { return stateOf(urlState, this, "URL").parts.href; }
    toJSON() { return stateOf(urlState, this, "URL").parts.href; }
  }
  for (let i = 0; i < URL_KEYS.length; i++) {
    const key = URL_KEYS[i];
    const descriptor = {
      configurable: true,
      enumerable: true,
      get() { return stateOf(urlState, this, "URL").parts[key]; }
    };
    if (key !== "origin") {
      descriptor.set = function (value) {
        const state = stateOf(urlState, this, "URL");
        state.parts = urlOp({ op: "set", href: state.parts.href, key, value: $String(value) });
        if (state.params) {
          stateOf(paramsState, state.params, "URLSearchParams").pairs = urlOp({ op: "params.parse", input: state.parts.search }).pairs;
        }
      };
    }
    $defineProperty(URL.prototype, key, descriptor);
  }

  // ── page API ──────────────────────────────────────────────────────
  function sourceOf(fn, name) {
    if (typeof fn === "function") return { source: $apply($fnToString, fn, []), isFunction: true };
    if (typeof fn === "string") return { source: fn, isFunction: false };
    throw new $TypeError(`${name}: expected a function or an expression string`);
  }

  function unsupported(name, hint) {
    return () => $Promise.reject(new $Error(`page.${name} is not available in the script sandbox — ${hint}`));
  }

  const page = $freeze({
    url: () => currentUrl,
    title: () => call("title", []),
    content: () => call("content", []),
    goto: (url, options) => call("goto", [$String(url), options ?? null]),
    reload: (options) => call("reload", [options ?? null]),
    goBack: (options) => call("goBack", [options ?? null]),
    goForward: (options) => call("goForward", [options ?? null]),
    waitForNavigation: (options) => call("waitForNavigation", [options ?? null]),
    waitForNetworkIdle: (options) => call("waitForNetworkIdle", [options ?? null]),
    waitForSelector: (selector, options) => call("waitForSelector", [$String(selector), options ?? null]),
    waitForFunction: (fn, options, ...args) => {
      const { source, isFunction } = sourceOf(fn, "page.waitForFunction");
      return call("waitForFunction", [source, isFunction, options ?? null, args]);
    },
    evaluate: (fn, ...args) => {
      const { source, isFunction } = sourceOf(fn, "page.evaluate");
      return call("evaluate", [source, isFunction, args]);
    },
    $eval: (selector, fn, ...args) => {
      const { source } = sourceOf(fn, "page.$eval");
      return call("$eval", [$String(selector), source, args]);
    },
    $$eval: (selector, fn, ...args) => {
      const { source } = sourceOf(fn, "page.$$eval");
      return call("$$eval", [$String(selector), source, args]);
    },
    click: (selector, options) => call("click", [$String(selector), options ?? null]),
    type: (selector, text, options) => call("type", [$String(selector), $String(text), options ?? null]),
    focus: (selector) => call("focus", [$String(selector)]),
    hover: (selector) => call("hover", [$String(selector)]),
    select: (selector, ...values) => call("select", [$String(selector), values]),
    $: unsupported("$", "element handles cannot cross the sandbox; use page.$eval / page.evaluate"),
    $$: unsupported("$$", "element handles cannot cross the sandbox; use page.$$eval / page.evaluate"),
    keyboard: $freeze({
      press: (key, options) => call("keyboard.press", [$String(key), options ?? null]),
      type: (text, options) => call("keyboard.type", [$String(text), options ?? null]),
      down: (key) => call("keyboard.down", [$String(key)]),
      up: (key) => call("keyboard.up", [$String(key)])
    }),
    mouse: $freeze({
      click: (x, y, options) => call("mouse.click", [+x, +y, options ?? null]),
      move: (x, y, options) => call("mouse.move", [+x, +y, options ?? null]),
      wheel: (options) => call("mouse.wheel", [options ?? null])
    })
  });

  function install(name, value) {
    $defineProperty(global, name, { value, writable: true, configurable: true, enumerable: false });
  }
  install("page", page);
  install("capturePageState", () => call("capturePageState", []));
  install("console", consoleApi);
  install("setTimeout", (fn, ms, ...args) => addTimer(fn, ms, args, false));
  install("setInterval", (fn, ms, ...args) => addTimer(fn, ms, args, true));
  install("clearTimeout", clearTimer);
  install("clearInterval", clearTimer);
  install("queueMicrotask", (fn) => {
    if (typeof fn !== "function") throw new $TypeError("queueMicrotask callback must be a function");
    $apply($then, $Promise.resolve(), [() => fn()]);
  });
  install("URL", URL);
  install("URLSearchParams", URLSearchParams);

  // ── Result hand-off ───────────────────────────────────────────────
  function settle(promise) {
    const onValue = (value) => {
      let json;
      try {
        json = $stringify({ v: value });
      } catch (error) {
        send("done", 0, `script result is not JSON-serializable (${messageOf(error)})`);
        return;
      }
      send("done", 1, json);
    };
    const onError = (error) => send("done", 0, messageOf(error));
    try {
      $apply($then, promise, [onValue, onError]);
    } catch (error) {
      onError(error);
    }
  }

  function makeError(message) {
    return new $Error($String(message));
  }

  return $freeze({ deliver, fireTimer, settle, makeError });
}
