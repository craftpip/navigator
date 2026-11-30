/**
 * Main-thread half of the script sandbox (plan 83): executes a WHITELIST of
 * page operations on the real Puppeteer page on behalf of a sandboxed script.
 *
 * Every request arrives as an op name plus a JSON array of arguments built by
 * the in-context page API (context-bootstrap.js). Nothing else of the page —
 * no element handles, no CDP session, no browser — is reachable. Options are
 * picked field-by-field (primitives only), timeouts are clamped to the
 * script's remaining budget, and every URL that can start a navigation goes
 * through the URL policy (file:// is blocked unless ALLOW_FILE_URLS=1).
 */
import { assertAllowedUrl } from "../url-policy.js";

const DEFAULT_OP_TIMEOUT_MS = 30000;

function pick(options, keys) {
  const out = {};
  if (!options || typeof options !== "object" || Array.isArray(options)) return out;
  for (const key of keys) {
    const value = options[key];
    if (value === undefined || value === null) continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") out[key] = value;
    else if (key === "waitUntil" && Array.isArray(value) && value.every((v) => typeof v === "string")) out[key] = value;
  }
  return out;
}

function navigationSummary(response) {
  if (!response) return null;
  try {
    return { status: response.status?.() ?? null, url: response.url?.() ?? null, ok: response.ok?.() ?? null };
  } catch {
    return null;
  }
}

function asString(value, name) {
  if (typeof value !== "string") throw new TypeError(`${name} must be a string`);
  return value;
}

/** `(fn source)` applied to JSON args, evaluated in the page (CDP Runtime.evaluate — CSP-independent). */
function applyExpression(source, args) {
  return `(${source}).apply(null, ${JSON.stringify(Array.isArray(args) ? args : [])})`;
}

export class PageBridge {
  /** op name → method name. The ONLY page operations a script can reach. */
  static OPERATIONS = Object.freeze({
    title: "title",
    content: "content",
    goto: "goto",
    reload: "reload",
    goBack: "goBack",
    goForward: "goForward",
    waitForNavigation: "waitForNavigation",
    waitForNetworkIdle: "waitForNetworkIdle",
    waitForSelector: "waitForSelector",
    waitForFunction: "waitForFunction",
    evaluate: "evaluate",
    $eval: "evalOne",
    $$eval: "evalAll",
    click: "click",
    type: "type",
    focus: "focus",
    hover: "hover",
    select: "select",
    "keyboard.press": "keyboardPress",
    "keyboard.type": "keyboardType",
    "keyboard.down": "keyboardDown",
    "keyboard.up": "keyboardUp",
    "mouse.click": "mouseClick",
    "mouse.move": "mouseMove",
    "mouse.wheel": "mouseWheel",
    capturePageState: "capturePageState"
  });

  /**
   * @param {object} page - Puppeteer page
   * @param {{ capturePageState?: () => Promise<object>, deadline?: number, env?: object }} [options]
   */
  constructor(page, { capturePageState, deadline = Infinity, env = process.env } = {}) {
    this.page = page;
    this.captureState = capturePageState;
    this.deadline = deadline;
    this.env = env;
    this.closed = false;
  }

  close() {
    this.closed = true;
  }

  currentUrl() {
    try {
      const url = this.page.url();
      return typeof url === "string" ? url : "";
    } catch {
      return "";
    }
  }

  /** Dispatch one request. `payload` is the JSON argument array. */
  async handle(op, payload) {
    if (this.closed) throw new Error("script sandbox is closed");
    const method = Object.hasOwn(PageBridge.OPERATIONS, op) ? PageBridge.OPERATIONS[op] : null;
    if (!method) throw new Error(`page.${op} is not available in the script sandbox`);
    let args;
    try {
      args = JSON.parse(payload);
    } catch {
      throw new Error(`page.${op}: malformed arguments`);
    }
    if (!Array.isArray(args)) throw new Error(`page.${op}: malformed arguments`);
    return this[method](...args);
  }

  timeout(requested) {
    const remaining = this.deadline - Date.now();
    if (remaining <= 0) throw new Error("script time budget exhausted");
    const wanted = Number.isFinite(requested) && requested > 0 ? requested : DEFAULT_OP_TIMEOUT_MS;
    return Math.max(1, Math.min(wanted, remaining));
  }

  navOptions(options) {
    const picked = pick(options, ["waitUntil", "timeout"]);
    return { ...picked, timeout: this.timeout(picked.timeout) };
  }

  title() { return this.page.title(); }
  content() { return this.page.content(); }

  async goto(url, options) {
    assertAllowedUrl(asString(url, "page.goto url"), "page.goto url", this.env);
    const extra = pick(options, ["referer"]);
    return navigationSummary(await this.page.goto(url, { ...this.navOptions(options), ...extra }));
  }

  async reload(options) { return navigationSummary(await this.page.reload(this.navOptions(options))); }
  async goBack(options) { return navigationSummary(await this.page.goBack(this.navOptions(options))); }
  async goForward(options) { return navigationSummary(await this.page.goForward(this.navOptions(options))); }
  async waitForNavigation(options) { return navigationSummary(await this.page.waitForNavigation(this.navOptions(options))); }

  async waitForNetworkIdle(options) {
    const picked = pick(options, ["idleTime", "timeout", "concurrency"]);
    await this.page.waitForNetworkIdle({ ...picked, timeout: this.timeout(picked.timeout) });
    return null;
  }

  /** Resolves `true` when the element is found (`null` when `hidden` resolved on absence). No handles cross. */
  async waitForSelector(selector, options) {
    const picked = pick(options, ["visible", "hidden", "timeout"]);
    const handle = await this.page.waitForSelector(asString(selector, "selector"), { ...picked, timeout: this.timeout(picked.timeout) });
    if (!handle) return null;
    try { await handle.dispose?.(); } catch {}
    return true;
  }

  async waitForFunction(source, isFunction, options, args) {
    const picked = pick(options, ["polling", "timeout"]);
    const expression = isFunction ? applyExpression(asString(source, "function"), args) : asString(source, "expression");
    const handle = await this.page.waitForFunction(expression, { ...picked, timeout: this.timeout(picked.timeout) });
    let value = true;
    try { value = await handle?.jsonValue?.(); } catch {}
    try { await handle?.dispose?.(); } catch {}
    return value;
  }

  evaluate(source, isFunction, args) {
    const expression = isFunction ? applyExpression(asString(source, "function"), args) : asString(source, "expression");
    return this.page.evaluate(expression);
  }

  evalOne(selector, source, args) {
    const sel = JSON.stringify(asString(selector, "selector"));
    return this.page.evaluate(`(() => {
      const __el = document.querySelector(${sel});
      if (!__el) throw new Error("failed to find element matching selector " + JSON.stringify(${sel}));
      return (${asString(source, "function")}).apply(null, [__el].concat(${JSON.stringify(Array.isArray(args) ? args : [])}));
    })()`);
  }

  evalAll(selector, source, args) {
    const sel = JSON.stringify(asString(selector, "selector"));
    return this.page.evaluate(`(() => {
      const __els = Array.from(document.querySelectorAll(${sel}));
      return (${asString(source, "function")}).apply(null, [__els].concat(${JSON.stringify(Array.isArray(args) ? args : [])}));
    })()`);
  }

  async click(selector, options) { await this.page.click(asString(selector, "selector"), pick(options, ["button", "count", "clickCount", "delay"])); return null; }
  async type(selector, text, options) { await this.page.type(asString(selector, "selector"), asString(text, "text"), pick(options, ["delay"])); return null; }
  async focus(selector) { await this.page.focus(asString(selector, "selector")); return null; }
  async hover(selector) { await this.page.hover(asString(selector, "selector")); return null; }

  select(selector, values) {
    const list = Array.isArray(values) ? values.map((v) => String(v)) : [];
    return this.page.select(asString(selector, "selector"), ...list);
  }

  async keyboardPress(key, options) { await this.page.keyboard.press(asString(key, "key"), pick(options, ["delay"])); return null; }
  async keyboardType(text, options) { await this.page.keyboard.type(asString(text, "text"), pick(options, ["delay"])); return null; }
  async keyboardDown(key) { await this.page.keyboard.down(asString(key, "key")); return null; }
  async keyboardUp(key) { await this.page.keyboard.up(asString(key, "key")); return null; }

  async mouseClick(x, y, options) { await this.page.mouse.click(Number(x), Number(y), pick(options, ["button", "count", "clickCount", "delay"])); return null; }
  async mouseMove(x, y, options) { await this.page.mouse.move(Number(x), Number(y), pick(options, ["steps"])); return null; }
  async mouseWheel(options) { await this.page.mouse.wheel(pick(options, ["deltaX", "deltaY"])); return null; }

  async capturePageState() {
    if (typeof this.captureState !== "function") throw new Error("capturePageState is not available");
    const state = await this.captureState();
    return {
      html: String(state?.html ?? ""),
      url: String(state?.url ?? ""),
      title: String(state?.title ?? ""),
      browserText: String(state?.browserText ?? "")
    };
  }
}
