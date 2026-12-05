"use client";

import { useRef, useState } from "react";
import { ImportError, importFromFile, importFromUrl, type Imported } from "./import-text";

type Mode = "upload" | "link";

/** Bring text in from a file or a link. Paste is the textarea below. Nothing here leaves the browser. */
export function ImportDocument({ busy, onLoad }: { busy: boolean; onLoad: (loaded: Imported) => void }) {
  const [mode, setMode] = useState<Mode>("upload");
  const [url, setUrl] = useState("");
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  async function run(job: () => Promise<Imported>) {
    setWorking(true);
    setMessage(null);
    try {
      const loaded = await job();
      onLoad(loaded);
      setMessage({
        tone: "ok",
        text: `Loaded ${loaded.text.length.toLocaleString()} characters from ${loaded.source}${
          loaded.extracted ? ", with the page text extracted" : ""
        }. Check the text below before you publish.`,
      });
    } catch (error) {
      setMessage({
        tone: "bad",
        text: error instanceof ImportError ? error.message : "Could not read that. Paste the text instead.",
      });
    } finally {
      setWorking(false);
    }
  }

  const disabled = busy || working;

  return (
    <div className="import-box">
      <div className="import-tabs" role="tablist" aria-label="How to add the text">
        {(["upload", "link"] as const).map((item) => (
          <button
            key={item}
            type="button"
            role="tab"
            aria-selected={mode === item}
            className={`import-tab${mode === item ? " active" : ""}`}
            onClick={() => setMode(item)}
          >
            {item === "upload" ? "Upload a file" : "From a link"}
          </button>
        ))}
        <span className="import-tab-note">or paste it below</span>
      </div>

      {mode === "upload" ? (
        <div
          className={`import-drop${over ? " over" : ""}`}
          onDragOver={(event) => {
            event.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(event) => {
            event.preventDefault();
            setOver(false);
            const file = event.dataTransfer.files[0];
            if (file && !disabled) void run(() => importFromFile(file));
          }}
        >
          <input
            ref={input}
            id="publish-file"
            type="file"
            accept=".txt,.md,.markdown,.json,.csv,.html,.htm,text/*"
            disabled={disabled}
            className="import-file"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) void run(() => importFromFile(file));
            }}
          />
          <label htmlFor="publish-file" className="btn">
            Choose a file
          </label>
          <span className="muted">or drop it here. Text files: .txt, .md, .json, .csv, .html. Up to 1 MB to read.</span>
        </div>
      ) : (
        <form
          className="import-link"
          onSubmit={(event) => {
            event.preventDefault();
            if (url.trim() && !disabled) void run(() => importFromUrl(url));
          }}
        >
          <label htmlFor="publish-url" className="sr-only">
            Link to a public text
          </label>
          <input
            id="publish-url"
            type="text"
            inputMode="url"
            value={url}
            disabled={disabled}
            placeholder="https://example.com/public-document.txt"
            onChange={(event) => setUrl(event.target.value)}
          />
          <button type="submit" className="btn" disabled={disabled || !url.trim()}>
            {working ? "Reading…" : "Read the link"}
          </button>
        </form>
      )}

      <p className="field-hint">
        Your browser reads the file or the link. SplitFill never fetches it for you. Some sites block browsers from
        reading them, and then you copy the text and paste it. PDFs do not work yet.
      </p>
      {message && (
        <p className="claim-status" data-tone={message.tone === "bad" ? "bad" : ""} role="status">
          {message.text}
        </p>
      )}
    </div>
  );
}
