// Form primitives for the v2 console pages (plan 93). They render only v2-
// classes, so the old stylesheet's element and class rules cannot style them.
import { useEffect, useId, useRef } from "react";

export function Button({ kind = "", size = "", icon = false, className = "", type = "button", ...props }) {
  const cls = ["v2-btn", kind, size, icon ? "icon" : "", className].filter(Boolean).join(" ");
  return <button type={type} className={cls} {...props} />;
}

export function Switch({ checked, onChange, label, changed = false, disabled = false, id }) {
  return (
    <label className={`v2-switch${changed ? " changed" : ""}`} htmlFor={id}>
      <input id={id} type="checkbox" role="switch" checked={Boolean(checked)} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="v2-switch-track" aria-hidden="true" />
      {label ? <span className="v2-switch-label">{label}</span> : null}
    </label>
  );
}

export function Check({ checked, onChange, children, disabled = false }) {
  return (
    <label className="v2-check">
      <input type="checkbox" checked={Boolean(checked)} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>{children}</span>
    </label>
  );
}

export function TextInput({ value, onChange, changed = false, invalid = false, mono = false, className = "", ...props }) {
  const cls = ["v2-input", mono ? "mono" : "", changed ? "changed" : "", invalid ? "invalid" : "", className].filter(Boolean).join(" ");
  return <input className={cls} value={value ?? ""} onChange={(e) => onChange(e.target.value)} {...props} />;
}

export function TextArea({ value, onChange, changed = false, invalid = false, ...props }) {
  const cls = ["v2-textarea", changed ? "changed" : "", invalid ? "invalid" : ""].filter(Boolean).join(" ");
  return <textarea className={cls} value={value ?? ""} onChange={(e) => onChange(e.target.value)} {...props} />;
}

export function Select({ value, onChange, options, changed = false, invalid = false, ...props }) {
  const cls = ["v2-select", changed ? "changed" : "", invalid ? "invalid" : ""].filter(Boolean).join(" ");
  return (
    <select className={cls} value={value ?? ""} onChange={(e) => onChange(e.target.value)} {...props}>
      {options.map((opt) => {
        const o = typeof opt === "string" ? { value: opt, label: opt } : opt;
        return <option key={o.value} value={o.value}>{o.label}</option>;
      })}
    </select>
  );
}

export function Segmented({ value, onChange, options, label }) {
  return (
    <div className="v2-segmented" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={value === o.value} className={value === o.value ? "active" : ""} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Labelled field for modal forms. `children` receives the generated id. */
export function Field({ label, help, error, children }) {
  const id = useId();
  return (
    <div className="v2-field">
      {label ? <label htmlFor={id}>{label}</label> : null}
      {typeof children === "function" ? children(id) : children}
      {error ? <div className="v2-error">{error}</div> : help ? <div className="v2-field-help">{help}</div> : null}
    </div>
  );
}

/**
 * Modal form. Escape and the backdrop cancel; the primary button submits.
 * Focus moves into the dialog on open and back to the opener on close.
 */
export function Modal({ title, onCancel, onSubmit, submitLabel = "Done", submitDisabled = false, children, extraActions = null }) {
  const dialogRef = useRef(null);
  useEffect(() => {
    const opener = document.activeElement;
    const first = dialogRef.current?.querySelector("input, select, textarea, button");
    first?.focus();
    const onKey = (e) => { if (e.key === "Escape") onCancel(); };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (opener && typeof opener.focus === "function") opener.focus();
    };
  }, []);
  return (
    <div className="v2-modal-backdrop" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
      <form
        ref={dialogRef}
        className="v2-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onSubmit={(e) => { e.preventDefault(); if (!submitDisabled) onSubmit(); }}
      >
        <div className="v2-modal-head">
          <h2>{title}</h2>
          <Button kind="ghost" icon aria-label="Close" onClick={onCancel}>✕</Button>
        </div>
        <div className="v2-modal-body">{children}</div>
        <div className="v2-modal-foot">
          {extraActions}
          <span className="v2-spacer" />
          <Button onClick={onCancel}>Cancel</Button>
          <Button kind="primary" type="submit" disabled={submitDisabled}>{submitLabel}</Button>
        </div>
      </form>
    </div>
  );
}
