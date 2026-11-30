import { Fragment, useEffect, useMemo, useState } from "react";
import { renderMarkdown } from "../../markdown.js";
import { Spinner } from "../../components/ui.jsx";

/**
 * Shows an SVG returned by web_page_svg as an <img> from a blob URL — never as
 * markup. The SVG carries content copied from the captured page (hybrid mode
 * embeds the page's own HTML), and markup injected into the console would run
 * that page's handlers with access to the console's MCP key (plan 90 C1). An
 * SVG loaded as an image runs no script and cannot reach the console's DOM.
 */
function SvgPreview({ svg, className = "svg-preview", title }) {
  const [src, setSrc] = useState("");
  useEffect(() => {
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [svg]);
  return (
    <div className={className} title={title}>
      {src ? <img src={src} alt={title || "SVG preview"} /> : null}
    </div>
  );
}

export function ResponsePanel({ response, toolName }) {
  const [viewMode, setViewMode] = useState("html");

  const renderedHtml = useMemo(() => renderMarkdown(response.output), [response.output]);
  const htmlProps = useMemo(() => ({ __html: renderedHtml }), [renderedHtml]);
  const isSvgTool = toolName === "web_page_svg" && (response.svgs || []).length > 0;
  const svgPreviewSegments = useMemo(() => {
    if (!isSvgTool) return null;
    const fenceRegex = /```svg\s*\n[\s\S]*?\n```/g;
    const parts = response.output.split(fenceRegex);
    if (parts.length <= 1) return null;
    // also handle case where svg fence has trailing spaces/newlines variation
    if (parts.length - 1 !== (response.svgs || []).length) {
      // still allow interleaving up to min length; if mismatch, fallback to parts anyway
    }
    return parts;
  }, [response.output, response.svgs, isSvgTool]);

  const downloadSvg = (svgString, index) => {
    const blob = new Blob([svgString], { type: "image/svg+xml" });
    const url = URL.createObjectURL(blob);
    let name = "";
    try {
      name = (svgString.match(/data-page-title="([^"]*)"/) || [])[1] || "";
    } catch {}
    const slug =
      String(name)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40) || "page";
    const a = document.createElement("a");
    a.href = url;
    a.download = `${slug}${index ? `-${index + 1}` : ""}.svg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <section className={`response${toolName === "web_page_svg" ? " response--svg" : ""}`}>
      <div className="response-head">
        <span
          className={`status ${response.status.startsWith("200") ? "ok" : response.status === "Request failed" ? "error" : ""}`}
        >
          {response.status === "Running..." ? <Spinner small /> : null}
          {response.status}
        </span>
        <div className="view-toggle" role="group" aria-label="Response view">
          <button
            className={viewMode === "markdown" ? "active" : ""}
            onClick={() => setViewMode("markdown")}
            title="Show the raw response text"
          >
            Raw
          </button>
          <button
            className={viewMode === "html" ? "active" : ""}
            onClick={() => setViewMode("html")}
            title="Preview the markdown response as rendered HTML"
          >
            Preview
          </button>
        </div>
      </div>
      {viewMode === "html" ? (
        svgPreviewSegments ? (
          <div className="response-html">
            {svgPreviewSegments.map((part, idx) => (
              <Fragment key={idx}>
                {part.trim() ? (
                  <div dangerouslySetInnerHTML={{ __html: renderMarkdown(part) }} />
                ) : null}
                {idx < (response.svgs || []).length ? (
                  <div className="svg-preview-wrap svg-preview-wrap--inline">
                    <button
                      className="svg-download"
                      onClick={() => downloadSvg(response.svgs[idx], idx)}
                      title="Download this SVG file"
                    >
                      Download SVG
                    </button>
                    <SvgPreview
                      svg={response.svgs[idx]}
                      title={`SVG preview ${idx + 1} — ${response.svgs[idx].length.toLocaleString()} chars`}
                    />
                  </div>
                ) : null}
              </Fragment>
            ))}
          </div>
        ) : (
          <div className="response-html" dangerouslySetInnerHTML={htmlProps} />
        )
      ) : (
        <pre>{response.output}</pre>
      )}
      {response.images.map((src, index) => (
        <img
          key={index}
          className="preview"
          src={src}
          alt={`Screenshot preview ${index + 1}`}
        />
      ))}
      {/* In preview mode the SVG is already rendered inline where the ```svg block was — hide the duplicate bottom preview only when inline succeeded */}
      {isSvgTool && viewMode === "html" && svgPreviewSegments ? null : (
        (response.svgs || []).map((svgString, index) => (
          <div key={`svg-${index}`} className="svg-preview-wrap">
            <button
              className="svg-download"
              onClick={() => downloadSvg(svgString, index)}
              title="Download this SVG file"
            >
              Download SVG
            </button>
            <SvgPreview
              svg={svgString}
              title={`SVG preview ${index + 1} — ${svgString.length.toLocaleString()} chars`}
            />
          </div>
        ))
      )}
      <p className="note">
        Requests run against the MCP API with the console's internal
        API key.
      </p>
    </section>
  );
}