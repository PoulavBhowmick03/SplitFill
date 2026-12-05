"use client";

import { useToast } from "../toast";

/** Copies the whole docs page as Markdown, ready to paste into an agent's context. */
export function CopyPage({ markdown }: { markdown: string }) {
  const toast = useToast();

  async function copy() {
    try {
      await navigator.clipboard.writeText(markdown);
      toast({ tone: "success", title: "Copied the whole page", body: `${markdown.length.toLocaleString()} characters of Markdown` });
    } catch {
      toast({ tone: "error", title: "Could not copy", body: "Open /docs.md and copy it from there." });
    }
  }

  return (
    <div className="docs-actions">
      <button type="button" className="btn btn-primary" onClick={() => void copy()}>
        Copy this page for an agent
      </button>
      <a className="btn" href="/docs.md">
        View as Markdown
      </a>
      <a className="btn" href="/llms.txt">
        llms.txt
      </a>
      <a className="btn" href="/openapi.json">
        OpenAPI
      </a>
    </div>
  );
}
