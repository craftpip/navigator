/**
 * HtmlToMarkdownExtractor — full HTML → markdown.
 *
 * Picks the best semantic container and converts its innerHTML to markdown.
 * Returns null when no suitable container is found (the chain moves on).
 */
import { collectCandidateBlocks, htmlToMarkdown } from "./helpers.js";

export const FORMAT = "html_to_markdown";

export async function extract(doc, context) {
  const { url } = context;

  let bestMarkdown = "";
  try {
    const candidates = collectCandidateBlocks(doc);
    const best = candidates[0];
    if (best?.element) {
      bestMarkdown = htmlToMarkdown(best.element.innerHTML || "", { baseUrl: url }).trim();
    }
  } catch {
    // collectCandidateBlocks failed — no markdown
  }

  if (bestMarkdown) {
    return {
      title: "", // orchestrator fills title
      url,
      text: bestMarkdown,
      textOriginalLength: bestMarkdown.length
    };
  }

  return null;
}
