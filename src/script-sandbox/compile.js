/**
 * The single compile path for extraction scripts (plan 43, plan 83).
 *
 * Users write the BODY of an async function. It is wrapped as
 * `(async () => { <script> })()` so bare statements and `return` work.
 * Hint validation (`validateScript`) and execution (the sandbox worker) both
 * call this function, so a script that validates is a script that runs.
 *
 * Kept dependency-free (only `node:vm`) because the sandbox worker imports it.
 */
import vm from "node:vm";

const LITERAL_NEWLINE_NOTE =
  " (the script contains literal newlines — when sending a script inside JSON, encode line breaks as \\n escapes)";

/**
 * @param {string} script - function body
 * @param {{ filename?: string, importModuleDynamically?: Function }} [options]
 * @returns {vm.Script}
 */
export function compileScriptSource(script, { filename = "script", importModuleDynamically } = {}) {
  if (typeof script !== "string") {
    throw new TypeError("script must be a string");
  }
  try {
    return new vm.Script(`(async () => { ${script} })()`, {
      filename,
      ...(importModuleDynamically ? { importModuleDynamically } : {})
    });
  } catch (e) {
    let message = String(e?.message || e);
    if (/Invalid or unexpected token/.test(message) && /[\r\n]/.test(script) && /["'`]/.test(script)) {
      message += LITERAL_NEWLINE_NOTE;
    }
    const err = new Error(message);
    err.cause = e;
    throw err;
  }
}
