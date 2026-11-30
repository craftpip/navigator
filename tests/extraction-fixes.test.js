// Plan 83 — search/extraction fixes (§3, §5, §6, §7, §9, §10, §11, §12).
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { JSDOM } from "jsdom";
import { describe, it, expect, vi, afterEach } from "vitest";

const mockGetBrowserManager = vi.fn();
const { mockRunPostProcessor } = vi.hoisted(() => ({ mockRunPostProcessor: vi.fn() }));

vi.mock("../src/browser.js", () => ({
  getBrowserManager: (...args) => mockGetBrowserManager(...args),
  resolveBrowserParam: async ({ browser = "" } = {}, _config = null, manager = null) => {
    const mgr = manager || (await mockGetBrowserManager());
    const page = await mgr.newPage({ browser });
    return { page, browser: browser || "chromium", rollbackNotes: [] };
  }
}));

vi.mock("../src/post-processor.js", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, runPostProcessor: mockRunPostProcessor };
});

vi.mock("cloakbrowser", () => ({}));
vi.mock("cloakbrowser/puppeteer", () => ({ launch: vi.fn() }));

afterEach(() => {
  vi.clearAllMocks();
});

function makeConfig(overrides = {}) {
  return {
    searchRouteCircuitOpenMs: 300000,
    defaultBackend: "chromium",
    browserOpTimeoutMs: 60000,
    userAgent: "test-agent",
    navWaitUntil: "domcontentloaded",
    openPageMaxParallel: 6,
    maxConcurrentPageOps: 30,
    ...overrides
  };
}

function makePage(html, url) {
  let closed = false;
  return {
    goto: vi.fn().mockResolvedValue(undefined),
    waitForNetworkIdle: vi.fn().mockResolvedValue(undefined),
    waitForSelector: vi.fn().mockResolvedValue({ dispose: async () => {} }),
    title: vi.fn().mockResolvedValue("Page"),
    url: vi.fn().mockReturnValue(url),
    content: vi.fn().mockResolvedValue(html),
    isClosed: vi.fn(() => closed),
    close: vi.fn().mockImplementation(async () => { closed = true; }),
    evaluate: vi.fn().mockImplementation((fn, arg) => {
      const source = String(fn);
      // domHasSelector: answer from the real HTML.
      if (source.includes("!!document.querySelector(sel)")) {
        const dom = new JSDOM(html);
        try { return Promise.resolve(!!dom.window.document.querySelector(arg)); } finally { dom.window.close(); }
      }
      if (source.includes("document.querySelector(sel)")) return Promise.resolve(500);
      if (source.includes("cf-browser-verification")) return Promise.resolve(null);
      if (source.includes("warnings")) return Promise.resolve([]);
      return Promise.resolve("");
    })
  };
}

async function withHints(hints, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "plan83-"));
  const hintsPath = path.join(dir, "domain-hints.json");
  await fs.writeFile(hintsPath, JSON.stringify(hints));
  const { clearDomainHintCache } = await import("../src/domain-hints.js");
  clearDomainHintCache();
  try {
    return await fn(hintsPath);
  } finally {
    clearDomainHintCache();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function mockManager(hintsPath, page) {
  const manager = {
    config: makeConfig({ domainHintsPath: hintsPath, domainHintsManagedPath: `${hintsPath}.managed` }),
    withPageSlot: vi.fn().mockImplementation((fn) => fn()),
    newPage: vi.fn().mockResolvedValue(page)
  };
  mockGetBrowserManager.mockResolvedValue(manager);
  return manager;
}

const WILDCARD = {
  domain: "*",
  pathPattern: "/**",
  pageType: "default",
  comment: "wildcard",
  default: { format: "readability_to_markdown", stabilizeStrategy: "network_idle", waitForSelector: ["#app-root"], waitForContent: [], skipSelectors: [], postProcessor: "" }
};

describe("dedupeAndMergeResults counts unique URLs only (§3)", () => {
  it("duplicates do not consume an engine's limit", async () => {
    const { dedupeAndMergeResults } = await import("../src/search.js");
    const rows = [];
    for (let i = 1; i <= 6; i++) {
      rows.push({ engine: "google", url: `https://example.com/${i}`, title: `T${i}`, snippet: "" });
      rows.push({ engine: "google", url: `https://example.com/${i}`, title: `T${i}`, snippet: `S${i}` });
    }
    const merged = dedupeAndMergeResults(rows, 5);
    expect(merged.map((r) => r.url)).toEqual([1, 2, 3, 4, 5].map((i) => `https://example.com/${i}`));
    // The duplicate still fills in a missing snippet.
    expect(merged[0].snippet).toBe("S1");
  });
});

describe("unmatched pages use the wildcard hint during wait + stabilize (§5)", () => {
  it("waits for the wildcard's waitForSelector when no domain hint matches", async () => {
    await withHints([WILDCARD], async (hintsPath) => {
      const page = makePage("<html><body><div id='app-root'><p>Hello there.</p></div></body></html>", "https://unmatched.example/x");
      mockManager(hintsPath, page);
      const { browserOpenAndExtract } = await import("../src/search.js");
      await browserOpenAndExtract({ url: "https://unmatched.example/x", includeSeoAnalysis: false });
      expect(page.waitForSelector).toHaveBeenCalledWith("#app-root", expect.any(Object));
    });
  });

  it("uses the wildcard while a requireSelector candidate is still unresolved", async () => {
    const gated = { domain: "example.com", pathPattern: "/**", pageType: "gated", comment: "g", requireSelector: ".never", default: { format: "text", waitForSelector: ["#gated-only"] } };
    await withHints([WILDCARD, gated], async (hintsPath) => {
      const page = makePage("<html><body><div id='app-root'><p>Hello there.</p></div></body></html>", "https://example.com/x");
      mockManager(hintsPath, page);
      const { browserOpenAndExtract } = await import("../src/search.js");
      await browserOpenAndExtract({ url: "https://example.com/x", includeSeoAnalysis: false });
      const waited = page.waitForSelector.mock.calls.map(([sel]) => sel);
      expect(waited).toContain("#app-root");
      expect(waited).not.toContain("#gated-only");
    });
  });
});

describe("flow stage capture truncation is reported (§6)", () => {
  it("adds the truncation note when a stage exceeds the 60K capture limit", async () => {
    const hint = {
      domain: "example.com",
      pathPattern: "/**",
      pageType: "flow",
      comment: "f",
      flow: [{ action: "extract", label: "", content: { blocks: [{ selector: ".big", label: "", priority: "high", format: "text" }] } }]
    };
    const big = "word ".repeat(16000); // ~80K chars
    await withHints([WILDCARD, hint], async (hintsPath) => {
      const page = makePage(`<html><body><div class="big">${big}</div></body></html>`, "https://example.com/x");
      mockManager(hintsPath, page);
      const { browserOpenAndExtract } = await import("../src/search.js");
      const result = await browserOpenAndExtract({ url: "https://example.com/x", maxChars: 200000, includeSeoAnalysis: false });
      expect(result.text).toMatch(/Response truncated/);
      expect(result.textOriginalLength).toBeGreaterThan(60000);
    });
  });

  it("renderContentBlocks flags truncation", async () => {
    const { renderContentBlocks } = await import("../src/search.js");
    const dom = new JSDOM(`<div class="a">${"x".repeat(500)}</div>`);
    try {
      const result = await renderContentBlocks(dom.window.document, { content: { blocks: [{ selector: ".a", label: "", priority: "high", format: "text" }] } }, { url: "https://example.com", maxChars: 100 });
      expect(result.truncated).toBe(true);
      expect(result.text.length).toBeLessThanOrEqual(100);
      expect(result.textOriginalLength).toBeGreaterThan(100);
    } finally {
      dom.window.close();
    }
  });
});

describe("Readability has no hidden whole-body fallback (§7)", () => {
  it("keeps the article when browserText also counts nav/footer chrome", async () => {
    const { extractTextFromHtml } = await import("../src/extractors/index.js");
    const paragraphs = Array.from({ length: 12 }, (_, i) => `<p>Article paragraph ${i} with enough words to look like real prose for Readability to score it well.</p>`).join("");
    const nav = Array.from({ length: 60 }, (_, i) => `<a href="/s${i}">Section link number ${i}</a>`).join(" ");
    const html = `<html><head><title>News</title></head><body>
      <div class="site-menu">${nav}</div>
      <article><h1>Headline</h1>${paragraphs}</article>
      <div class="site-footer">FOOTERMARK ${nav}</div>
    </body></html>`;
    const dom = new JSDOM(html);
    const browserText = dom.window.document.body.textContent;
    dom.window.close();
    const result = await extractTextFromHtml({ html, url: "https://news.example/a", maxChars: 90000, fallbackTitle: "", browserText, config: {} });
    expect(result.extractor).toBe("readability_to_markdown");
    expect(result.text).toContain("Article paragraph 3");
    expect(result.text).not.toContain("FOOTERMARK");
  });
});

describe("block priority order (§9)", () => {
  it("renders high blocks before medium ones regardless of declaration order", async () => {
    const { renderContentBlocks } = await import("../src/search.js");
    const dom = new JSDOM(`<div class="m">${"medium text ".repeat(10)}</div><div class="h">high text</div>`);
    try {
      const result = await renderContentBlocks(dom.window.document, {
        content: { blocks: [
          { selector: ".m", label: "M", priority: "medium", format: "text" },
          { selector: ".h", label: "H", priority: "high", format: "text" }
        ] }
      }, { url: "https://example.com", maxChars: 10000 });
      expect(result.text.indexOf("### H")).toBeGreaterThanOrEqual(0);
      expect(result.text.indexOf("### H")).toBeLessThan(result.text.indexOf("### M"));
    } finally {
      dom.window.close();
    }
  });
});

describe("post-processor runs before the single truncation (§10)", () => {
  it("sees the full extractor output and its own output is truncated with honest flags", async () => {
    const { extractTextFromHtml } = await import("../src/extractors/index.js");
    mockRunPostProcessor.mockResolvedValue("P".repeat(500));
    const html = `<html><body><main><p>${"source ".repeat(100)}</p></main></body></html>`;
    const result = await extractTextFromHtml({
      html,
      url: "https://example.com/a",
      maxChars: 100,
      fallbackTitle: "",
      hint: { default: { format: "text", postProcessor: "reader_lm" } },
      config: {}
    });
    const input = mockRunPostProcessor.mock.calls[0][0].text;
    expect(input.length).toBeGreaterThan(100);
    expect(result.text).toBe("P".repeat(100));
    expect(result.truncated).toBe(true);
    expect(result.textOriginalLength).toBe(500);
    expect(result).not.toHaveProperty("_rawHtml");
  });
});

describe("cached HTML extraction matches domain hints (§11)", () => {
  it("applies the matching domain hint, including requireSelector against the parsed HTML", async () => {
    const hint = { domain: "example.com", pathPattern: "/**", pageType: "special", comment: "s", requireSelector: ".special", default: { format: "text", skipSelectors: [".ad"] } };
    await withHints([WILDCARD, hint], async (hintsPath) => {
      const manager = mockManager(hintsPath, makePage("", "https://example.com/x"));
      const { browserOpenAndExtract } = await import("../src/search.js");
      const html = `<html><body><div class="special"><p>Main body text for the special page.</p></div><div class="ad">BUY NOW ADVERT</div></body></html>`;
      const matched = await browserOpenAndExtract({ url: "https://example.com/x", includeSeoAnalysis: false, cachedHtml: html });
      expect(manager.newPage).not.toHaveBeenCalled();
      expect(matched.extractor).toBe("text");
      expect(matched.text).toContain("Main body text");
      expect(matched.text).not.toContain("BUY NOW ADVERT");

      const unmatched = await browserOpenAndExtract({
        url: "https://example.com/x",
        includeSeoAnalysis: false,
        cachedHtml: `<html><body><article><p>${"Plain article sentence with words. ".repeat(20)}</p></article></body></html>`
      });
      expect(unmatched.extractor).not.toBe("text");
    });
  });
});

describe("link heading context walks in document order (§12)", () => {
  it("attributes each link to the nearest heading above it", async () => {
    const { extractLinksFromHtml } = await import("../src/search.js");
    const links = extractLinksFromHtml({
      url: "https://example.com/",
      html: `<body><h2>First</h2><a href="/a">A</a><div><h2>Second</h2><a href="/b">B</a></div></body>`
    });
    expect(links.find((l) => l.text === "A").context).toBe("First");
    expect(links.find((l) => l.text === "B").context).toBe("Second");
  });
});
