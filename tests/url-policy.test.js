import { describe, it, expect } from "vitest";
import { isFileUrl, assertAllowedUrl, assertAllowedUrls, assertAllowedCdpParams } from "../src/url-policy.js";

describe("url-policy: file:// is blocked", () => {
  it("detects file URLs the way Chromium would parse them", () => {
    for (const u of [
      "file:///etc/passwd", "FILE:///etc/passwd", "  file:///app/.env", "\u0000\u001ffile:///x",
      "fi\tle:///x", "f\ni\rle:///x", "file:/etc/passwd", "file://localhost/etc/passwd",
      "view-source:file:///etc/passwd", "VIEW-SOURCE: view-source:file:///x", "filesystem:file:///x",
    ]) expect(isFileUrl(u), JSON.stringify(u)).toBe(true);
  });

  it("leaves every other scheme alone (agents use LAN/localhost/data URLs)", () => {
    for (const u of [
      "https://example.com", "http://10.69.1.164:6789/x", "http://localhost:8188/", "about:blank",
      "data:text/html,<p>x</p>", "chrome://version", "https://example.com/file:///x", "view-source:https://a.b",
      "", null, undefined,
    ]) expect(isFileUrl(u), JSON.stringify(u)).toBe(false);
  });

  it("assert helpers throw a readable error and honor ALLOW_FILE_URLS=1", () => {
    expect(() => assertAllowedUrl("file:///etc/passwd")).toThrow(/file:\/\/ URLs are blocked/);
    expect(() => assertAllowedUrls(["https://a.b", "file:///x"])).toThrow(/urls\[\]/);
    expect(assertAllowedUrls(["https://a.b"])).toEqual(["https://a.b"]);
    expect(assertAllowedUrl("file:///x", "url", { ALLOW_FILE_URLS: "1" })).toBe("file:///x");
  });

  it("checks url-ish keys of raw CDP params", () => {
    expect(() => assertAllowedCdpParams({ url: "file:///etc/passwd" })).toThrow(/params\.url/);
    expect(() => assertAllowedCdpParams({ frameUrl: "FILE:///x" })).toThrow(/params\.frameUrl/);
    expect(assertAllowedCdpParams({ url: "https://a.b", expression: "file:///x" })).toBeTruthy();
    expect(assertAllowedCdpParams(undefined)).toBeUndefined();
  });
});

import { assertAllowedCdpCommand, inspectCdpClientFrame } from "../src/url-policy.js";

describe("url-policy: raw CDP command policy (plan 84 §2)", () => {
  it("recurses into nested params and url arrays", () => {
    expect(() => assertAllowedCdpCommand("Fetch.continueRequest", { requestId: "1", nested: { deeper: { url: "file:///etc/passwd" } } })).toThrow(/params\.nested\.deeper\.url/);
    expect(() => assertAllowedCdpCommand("X.y", { urls: ["https://a.b", "file:///x"] })).toThrow(/params\.urls\[1\]/);
    expect(() => assertAllowedCdpCommand("X.y", { list: [{ documentURL: "file:///x" }] })).toThrow(/documentURL/);
    expect(assertAllowedCdpCommand("Runtime.evaluate", { expression: "'file:///x'" })).toBeTruthy();
  });

  it("inspects the command nested in Target.sendMessageToTarget", () => {
    const message = JSON.stringify({ id: 1, method: "Page.navigate", params: { url: "file:///app/.env" } });
    expect(() => assertAllowedCdpCommand("Target.sendMessageToTarget", { sessionId: "s", message })).toThrow(/file:\/\/ URLs are blocked/);
    const upload = JSON.stringify({ id: 2, method: "DOM.setFileInputFiles", params: { files: ["/app/.env"], nodeId: 1 } });
    expect(() => assertAllowedCdpCommand("Target.sendMessageToTarget", { message: upload })).toThrow(/DOM\.setFileInputFiles is blocked/);
    expect(() => assertAllowedCdpCommand("Target.sendMessageToTarget", { message: "{not json" })).toThrow(/cannot be inspected/);
    expect(assertAllowedCdpCommand("Target.sendMessageToTarget", { message: JSON.stringify({ id: 3, method: "Page.navigate", params: { url: "https://a.b" } }) })).toBeTruthy();
  });

  it("blocks host-file methods, allows their harmless forms, honors ALLOW_FILE_URLS=1", () => {
    expect(() => assertAllowedCdpCommand("DOM.setFileInputFiles", { files: ["/etc/passwd"], nodeId: 3 })).toThrow(/blocked/);
    expect(assertAllowedCdpCommand("DOM.setFileInputFiles", { files: [], nodeId: 3 })).toBeTruthy();
    expect(() => assertAllowedCdpCommand("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: "/app" })).toThrow(/downloadPath|path on the browser host/);
    expect(() => assertAllowedCdpCommand("Page.setDownloadBehavior", { behavior: "allow", downloadPath: "/tmp" })).toThrow(/blocked/);
    expect(assertAllowedCdpCommand("Browser.setDownloadBehavior", { behavior: "deny" })).toBeTruthy();
    expect(() => assertAllowedCdpCommand("Input.dispatchDragEvent", { type: "drop", x: 1, y: 1, data: { items: [], files: ["/etc/passwd"], dragOperationsMask: 1 } })).toThrow(/blocked/);
    expect(() => assertAllowedCdpCommand("Extensions.loadUnpacked", { path: "/x" })).toThrow(/blocked/);
    expect(() => assertAllowedCdpCommand("Target.exposeDevToolsProtocol", { targetId: "t" })).toThrow(/blocked/);
    expect(() => assertAllowedCdpCommand("DOM.getFileInfo", { objectId: "o" })).toThrow(/blocked/);
    expect(assertAllowedCdpCommand("DOM.setFileInputFiles", { files: ["/x"] }, { ALLOW_FILE_URLS: "1" })).toBeTruthy();
  });

  it("inspectCdpClientFrame forwards allowed frames and answers blocked ones with a CDP error", () => {
    expect(inspectCdpClientFrame(JSON.stringify({ id: 1, method: "Page.navigate", params: { url: "https://a.b" } }))).toEqual({ forward: true });
    const blocked = inspectCdpClientFrame(Buffer.from(JSON.stringify({ id: 7, sessionId: "S", method: "Page.navigate", params: { url: "file:///app/.env" } })));
    expect(blocked.forward).toBe(false);
    expect(JSON.parse(blocked.reply)).toMatchObject({ id: 7, sessionId: "S", error: { code: -32000 } });
    expect(inspectCdpClientFrame("not json").forward).toBe(false);
    expect(inspectCdpClientFrame("[1]").forward).toBe(false);
  });
});
