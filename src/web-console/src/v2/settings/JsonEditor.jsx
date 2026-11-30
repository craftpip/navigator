import { useState } from "react";
import { Field, Modal, TextArea } from "../ui.jsx";

/**
 * Raw JSON editing for a list setting (BROWSERS, POST_PROCESSOR_MODELS) — the
 * old Manage page's "JSON view". The value must stay a JSON array; Done writes
 * it back formatted, Cancel leaves the setting untouched.
 */
export function JsonEditor({ title, value, help, onCancel, onSubmit }) {
  const [text, setText] = useState(() => {
    try { return JSON.stringify(JSON.parse(value || "[]"), null, 2); } catch { return String(value || ""); }
  });
  const [tried, setTried] = useState(false);
  let error = "";
  try {
    const parsed = JSON.parse(text || "[]");
    if (!Array.isArray(parsed)) error = "The value must be a JSON array: [ … ].";
  } catch (e) {
    error = `Not valid JSON: ${e.message}`;
  }
  return (
    <Modal
      title={title}
      onCancel={onCancel}
      onSubmit={() => {
        if (error) { setTried(true); return; }
        onSubmit(JSON.stringify(JSON.parse(text || "[]"), null, 2));
      }}
    >
      <Field label="JSON" help={help} error={tried || (text && error.startsWith("The value")) ? error : ""}>
        {(id) => <TextArea id={id} value={text} onChange={setText} rows={18} invalid={Boolean(tried && error)} spellCheck={false} />}
      </Field>
    </Modal>
  );
}
