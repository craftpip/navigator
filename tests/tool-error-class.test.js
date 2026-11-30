import { describe, it, expect } from "vitest";
import { ToolErrorClassifier } from "../src/tool-error-class.js";

const classifier = new ToolErrorClassifier({
  webTools: ["web_search", "web_fetch", "web_page_screenshot", "web_page_screenshot_crop", "web_page_ascii", "web_fetch_setup", "list_browsers"],
  devtoolsTools: ["Page.navigate", "Runtime.evaluate"],
});

describe("ToolErrorClassifier (plan 92 B4)", () => {
  it("puts every web tool, HTTP test route and devtools tool in its family", () => {
    expect(classifier.family("web_page_screenshot_crop")).toBe("Web Browsing");
    expect(classifier.family("web_page_ascii")).toBe("Web Browsing");
    expect(classifier.family("http:/extract")).toBe("Web Browsing");
    expect(classifier.family("Runtime.evaluate")).toBe("DevTools");
    expect(classifier.family("nonexistent_tool")).toBe("System");
  });

  it.each([
    ["web_page_screenshot_crop", "web_page_screenshot_crop requires exactly one crop form — selector, xpath, or region {x,y,width,height}. Got 2 of 3"],
    ["web_fetch_setup", "web_fetch_setup upsert requires hint.domain"],
    ["web_fetch_setup", "No managed hint with id \"nope\""],
    ["web_page_ascii", "Tool \"web_page_ascii\" is disabled (listed in DISABLE_TOOLS)."],
    ["nonexistent_tool", "Unknown tool: nonexistent_tool"],
    ["web_fetch", "Invalid web_fetch script: script: script syntax error: Unexpected token '{'"],
    ["web_page_screenshot", "Invalid input: viewport.width must be at most 16384 px"],
    ["web_fetch", "No link found in memory for ref 99999"],
  ])("calls %s's input mistake expected, never critical: %s", (tool, message) => {
    expect(classifier.classify(tool, message)).toMatchObject({ expected: true, critical: false });
  });

  it("keeps a real server fault critical, and a page failure non-critical", () => {
    expect(classifier.classify("mcp", "Cannot read properties of undefined (reading 'x')")).toEqual({ family: "System", expected: false, critical: true });
    expect(classifier.classify("web_fetch", "net::ERR_CONNECTION_REFUSED at http://x/")).toEqual({ family: "Web Browsing", expected: false, critical: false });
  });

  it("labels an entry in place, reading error or message", () => {
    expect(classifier.label({ tool: "Page.navigate", error: "Unknown targetId: x", minutesAgo: 1 })).toMatchObject({ minutesAgo: 1, family: "DevTools", expected: true });
    expect(classifier.label({ tool: "x", message: "boom" })).toMatchObject({ family: "System", critical: true });
  });
});
