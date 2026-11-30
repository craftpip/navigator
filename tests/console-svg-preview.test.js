// @vitest-environment jsdom
// Plan 90 C1 — the console must never inject page-derived SVG as markup.
import { describe, expect, it } from "vitest";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

globalThis.React ??= React;

const { ResponsePanel } = await import("../src/web-console/src/pages/tools/ResponsePanel.jsx");

const hostileSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="window.__pwned=1"/></div></foreignObject></svg>`;

function render(output) {
  return renderToStaticMarkup(createElement(ResponsePanel, {
    toolName: "web_page_svg",
    response: { status: "200 OK", output, images: [], svgs: [hostileSvg] }
  }));
}

describe("web_page_svg previews in the console (plan 90 C1)", () => {
  it("inline preview (```svg fence in the output) renders no SVG markup", () => {
    const html = render("Captured.\n\n```svg\n" + hostileSvg + "\n```\n\nDone.");
    expect(html).not.toContain("onerror=\"window");
    expect(html).not.toContain("<foreignObject");
    expect(html).toContain("svg-preview");
  });

  it("bottom preview (no fence in the output) renders no SVG markup", () => {
    const html = render("Captured without a fence.");
    expect(html).not.toContain("onerror=\"window");
    expect(html).not.toContain("<foreignObject");
    expect(html).toContain("svg-preview");
  });

  it("the source fence is shown as escaped code, never as live markup", () => {
    const html = render("```svg\n" + hostileSvg + "\n```");
    expect(html).not.toMatch(/<img src="x" onerror/);
  });
});
