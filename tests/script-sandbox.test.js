// Plan 83 — script sandbox: membrane, real kill on timeout, page whitelist.
import { describe, it, expect, vi } from "vitest";
import { ScriptSandbox, ScriptSandboxError, PageBridge, compileScriptSource } from "../src/script-sandbox/index.js";
import { validateScript } from "../src/domain-hints.js";

function makePage(overrides = {}) {
  let current = "https://example.com/start";
  return {
    url: () => current,
    title: vi.fn(async () => "Example"),
    content: vi.fn(async () => "<html><body>hi</body></html>"),
    evaluate: vi.fn(async () => "evaluated"),
    goto: vi.fn(async (url) => { current = url; return { status: () => 200, url: () => url, ok: () => true }; }),
    waitForSelector: vi.fn(async () => ({ dispose: async () => {} })),
    click: vi.fn(async () => {}),
    type: vi.fn(async () => {}),
    keyboard: { press: vi.fn(async () => {}), type: vi.fn(async () => {}), down: vi.fn(), up: vi.fn() },
    mouse: { click: vi.fn(async () => {}), move: vi.fn(), wheel: vi.fn() },
    ...overrides
  };
}

function run(source, { page = makePage(), timeoutMs = 5000, signal, env = {} } = {}) {
  const sandbox = new ScriptSandbox({
    page,
    timeoutMs,
    signal,
    env,
    onLog: () => {},
    capturePageState: async () => ({ html: "<p>x</p>", url: page.url(), title: "Example", browserText: "x" })
  });
  return sandbox.run(source);
}

// Every escape attempt reports what it reached; "object" would mean host `process`.
const ESCAPES = {
  "Object.constructor": 'return Object.constructor("return typeof process")();',
  "Array.constructor": 'return [].constructor.constructor("return typeof process")();',
  "Promise.constructor": 'return Promise.constructor("return typeof process")();',
  "Error.constructor": 'return new Error("x").constructor.constructor("return typeof process")();',
  "this.constructor": 'return this === undefined ? "undefined" : this.constructor.constructor("return typeof process")();',
  "globalThis proto": 'return Object.getPrototypeOf(globalThis).constructor.constructor("return typeof process")();',
  "console": 'return console.log.constructor("return typeof process")();',
  "console object": 'return console.constructor.constructor("return typeof process")();',
  "page": 'return page.constructor.constructor("return typeof process")();',
  "page.method": 'return page.evaluate.constructor("return typeof process")();',
  "page.keyboard": 'return page.keyboard.press.constructor("return typeof process")();',
  "capturePageState": 'return capturePageState.constructor("return typeof process")();',
  "timers": 'return setTimeout.constructor("return typeof process")();',
  "URL": 'return new URL("https://a.b/").constructor.constructor("return typeof process")();',
  "returned promise": 'const p = page.title(); return p.constructor.constructor("return typeof process")();',
  "resolved value": 'const v = await capturePageState(); return v.constructor.constructor("return typeof process")();',
  "rejected page call": 'try { await page.goto("file:///etc/passwd"); return "no-throw"; } catch (e) { return e.constructor.constructor("return typeof process")(); }',
  "unknown op error": 'try { await page.$("a"); } catch (e) { return e.constructor.constructor("return typeof process")(); }',
  "thrown in callback": 'try { await page.evaluate(Symbol()); } catch (e) { return e.constructor.constructor("return typeof process")(); }',
  "timer callback this/args": 'return await new Promise((r) => setTimeout(function cb(...a) { r([this === globalThis, a.length, cb.caller === null, this.constructor.constructor("return typeof process")()].join(",")); }, 1));',
  "dynamic import": 'try { await import("node:fs"); return "imported"; } catch (e) { return e.constructor.constructor("return typeof process")(); }',
  "eval import": 'try { await eval("import(\\"node:fs\\")"); return "imported"; } catch (e) { return e.constructor.constructor("return typeof process")(); }',
  "prepareStackTrace": 'try { Error.prepareStackTrace = (e, cs) => cs.map((c) => c.getThis && c.getThis()); } catch {} const e = new Error("x"); return typeof Error.prepareStackTrace + ":" + typeof e.stack;',
  "stack overflow": 'function f() { try { return f(); } catch (e) { return e; } } const e = f(); return e.constructor.constructor("return typeof process")();',
  "stack overflow at bridge": 'let caught; function f() { try { f(); } catch (e) { try { console.log("x"); page.title(); } catch (e2) { caught = caught || e2; } } } f(); return caught ? caught.constructor.constructor("return typeof process")() : "none";',
  "bare process/require": 'return [typeof process, typeof require, typeof module, typeof globalThis.process].join(",");'
};

describe("ScriptSandbox membrane (plan 83)", () => {
  for (const [name, source] of Object.entries(ESCAPES)) {
    it(`cannot reach host process via ${name}`, async () => {
      let value;
      try {
        value = await run(source);
      } catch (error) {
        // Throwing is fine as long as nothing leaked.
        expect(error).toBeInstanceOf(ScriptSandboxError);
        return;
      }
      expect(String(value)).not.toMatch(/object/);
    });
  }

  it("calls timer callbacks with the context global as sloppy `this` and no host caller", async () => {
    expect(await run(ESCAPES["timer callback this/args"])).toBe("true,0,true,undefined");
  });

  it("rejects dynamic import with a context-realm error", async () => {
    expect(await run(ESCAPES["dynamic import"])).toBe("undefined");
  });
});

describe("ScriptSandbox time limit (plan 83)", () => {
  it("kills `while (true) await 0;` at timeoutMs and the host event loop keeps running", async () => {
    let ticks = 0;
    const interval = setInterval(() => { ticks++; }, 10);
    const started = Date.now();
    try {
      await expect(run("while (true) await 0;", { timeoutMs: 300 })).rejects.toThrow(/timed out after 300ms/);
    } finally {
      clearInterval(interval);
    }
    expect(Date.now() - started).toBeLessThan(3000);
    expect(ticks).toBeGreaterThan(5);
  });

  it("kills a synchronous infinite loop", async () => {
    await expect(run("for (;;) {}", { timeoutMs: 200 })).rejects.toThrow(/timed out after 200ms/);
  });

  it("does not let a long await finish past the deadline", async () => {
    await expect(
      run('await new Promise((r) => setTimeout(r, 2000)); return "late";', { timeoutMs: 150 })
    ).rejects.toThrow(/timed out after 150ms/);
  });

  it("aborts when the operation signal fires", async () => {
    const controller = new AbortController();
    const pending = run("await new Promise(() => {});", { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toThrow(/aborted/);
  });

  it("still runs timers that fire inside the budget", async () => {
    expect(await run('await new Promise((r) => setTimeout(r, 20)); return "ok";', { timeoutMs: 2000 })).toBe("ok");
  });
});

describe("ScriptSandbox page bridge (plan 83)", () => {
  it("rejects file:// navigation through the URL policy", async () => {
    const page = makePage();
    const message = await run('try { await page.goto("file:///app/.env"); return "navigated"; } catch (e) { return e.message; }', { page });
    expect(message).toMatch(/file:\/\/ URLs are blocked/);
    expect(page.goto).not.toHaveBeenCalled();
  });

  it("rejects disguised file URLs too", async () => {
    const page = makePage();
    const message = await run('try { await page.goto(" FILE:///etc/passwd"); return "navigated"; } catch (e) { return e.message; }', { page });
    expect(message).toMatch(/blocked/);
    expect(page.goto).not.toHaveBeenCalled();
  });

  it("allows http navigation and tracks page.url() synchronously", async () => {
    const page = makePage();
    const out = await run('const r = await page.goto("https://example.com/next"); return { status: r.status, url: page.url() };', { page });
    expect(out).toEqual({ status: 200, url: "https://example.com/next" });
  });

  it("serializes evaluate functions with JSON args into a page expression", async () => {
    const page = makePage();
    await run("return await page.evaluate((a, b) => a + b, 1, 2);", { page });
    const expression = page.evaluate.mock.calls[0][0];
    expect(typeof expression).toBe("string");
    expect(expression).toContain("(a, b) => a + b");
    expect(expression).toContain("[1,2]");
  });

  it("supports $eval / $$eval / waitForSelector / click / type / keyboard", async () => {
    const page = makePage();
    const out = await run(`
      await page.waitForSelector("main", { visible: true });
      await page.click("button.go");
      await page.type("input", "hello", { delay: 1 });
      await page.keyboard.press("Enter");
      await page.$eval("h1", (el) => el.textContent);
      await page.$$eval("li", (els) => els.length);
      return "ok";
    `, { page });
    expect(out).toBe("ok");
    expect(page.waitForSelector).toHaveBeenCalledWith("main", expect.objectContaining({ visible: true }));
    expect(page.click).toHaveBeenCalledWith("button.go", {});
    expect(page.type).toHaveBeenCalledWith("input", "hello", { delay: 1 });
    expect(page.keyboard.press).toHaveBeenCalledWith("Enter", {});
    expect(page.evaluate.mock.calls.some(([e]) => e.includes('document.querySelector("h1")'))).toBe(true);
    expect(page.evaluate.mock.calls.some(([e]) => e.includes('document.querySelectorAll("li")'))).toBe(true);
  });

  it("only exposes whitelisted page operations", async () => {
    const bridge = new PageBridge(makePage({ browser: () => ({}) }));
    await expect(bridge.handle("browser", "[]")).rejects.toThrow(/not available/);
    await expect(bridge.handle("constructor", "[]")).rejects.toThrow(/not available/);
    await expect(bridge.handle("__proto__", "[]")).rejects.toThrow(/not available/);
  });

  it("clamps page-op timeouts to the remaining script budget", async () => {
    const page = makePage();
    const bridge = new PageBridge(page, { deadline: Date.now() + 1000 });
    await bridge.handle("waitForSelector", JSON.stringify(["main", { timeout: 60000 }]));
    expect(page.waitForSelector.mock.calls[0][1].timeout).toBeLessThanOrEqual(1000);
  });

  it("provides URL / URLSearchParams inside the context", async () => {
    const out = await run(`
      const u = new URL("/path?a=1&b=2", "https://example.com");
      u.searchParams.append("c", "3 4");
      const p = new URLSearchParams({ x: "1" });
      return [u.hostname, u.searchParams.get("b"), u.href, p.toString(), URL.canParse("nope")].join("|");
    `);
    expect(out).toBe("example.com|2|https://example.com/path?a=1&b=2&c=3+4|x=1|false");
  });

  it("surfaces thrown errors and syntax errors as Script hint failed", async () => {
    await expect(run("throw new Error('boom');")).rejects.toThrow(/Script hint failed: boom/);
    await expect(run("return {{{")).rejects.toThrow(/Script hint failed/);
  });

  it("rejects results that are not JSON-serializable", async () => {
    await expect(run("const a = {}; a.self = a; return a;")).rejects.toThrow(/not JSON-serializable/);
  });
});

describe("compileScriptSource is the single compile path (plan 83)", () => {
  it("validateScript and the sandbox agree on the same input", async () => {
    const bad = "return {{{";
    expect(validateScript(bad)).toHaveLength(1);
    expect(() => compileScriptSource(bad)).toThrow();
    await expect(run(bad)).rejects.toThrow(/Script hint failed/);
    const good = 'return "fine";';
    expect(validateScript(good)).toEqual([]);
    expect(await run(good)).toBe("fine");
  });
});
