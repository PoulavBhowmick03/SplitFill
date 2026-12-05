"use client";

import { useToast } from "./toast";

export function CodeBlock({ code, label }: { code: string; label: string }) {
  const toast = useToast();

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      toast({ tone: "success", title: "Copied", body: label });
    } catch {
      toast({ tone: "error", title: "Could not copy", body: "Select the code and copy it by hand." });
    }
  }

  return (
    <div className="codeblock">
      <div className="codeblock-head">
        <span className="codeblock-label">{label}</span>
        <button type="button" className="mini copy" onClick={() => void copy()} aria-label={`Copy ${label}`}>
          Copy
        </button>
      </div>
      <pre tabIndex={0} aria-label={label}>
        <code>{code}</code>
      </pre>
    </div>
  );
}
