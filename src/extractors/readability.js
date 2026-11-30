/**
 * ReadabilityExtractor — Readability → markdown.
 *
 * Parses the article with Mozilla Readability, converts to markdown.
 *
 * This extractor has no fallback of its own. Under-extraction is judged in
 * one place — ExtractorChain's coverage check (extractors/index.js) — which
 * compares the output with the page's VISIBLE text (after skip selectors) and
 * falls through to html_to_markdown with an extractorNote saying why. (An
 * earlier internal check compared against raw browserText, which counts
 * nav/footer, so it replaced most news articles with the whole body under the
 * readability_to_markdown label.)
 */
import { Readability, htmlToMarkdown, toLines, buildCleanText, cleanWhitespace } from "./helpers.js";

export const FORMAT = "readability_to_markdown";

export async function extract(doc, context) {
  const { url, fallbackTitle } = context;

  let article = null;
  try {
    // Readability strips nodes from the document it parses. Give it a clone
    // so later extractors in the pipeline's fallback chain still see the
    // whole page.
    const reader = new Readability(doc.cloneNode(true));
    article = reader.parse();
  } catch {
    article = null;
  }

  if (!article?.textContent?.trim()) return null;

  const articleLines = toLines(article.textContent);

  // Prefer article.content (HTML) → markdown for structure preservation.
  if (article.content) {
    const raw = htmlToMarkdown(article.content, { baseUrl: url });
    return {
      title: cleanWhitespace(article.title || fallbackTitle || ""),
      url,
      text: raw,
      textOriginalLength: raw.length
    };
  }

  // Last resort: article.textContent → clean text lines.
  const text = buildCleanText(articleLines, Infinity);
  return {
    title: cleanWhitespace(article.title || fallbackTitle || ""),
    url,
    text,
    textOriginalLength: articleLines.join("\n").length
  };
}
