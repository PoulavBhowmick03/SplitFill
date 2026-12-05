"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { keccak256, stringToBytes } from "viem";

export type PoolDocument = {
  pool_id: string;
  content_hash: string;
  model: string;
  epoch: number;
  bytes: number;
  document: string;
  /** keccak256 of the text, computed in this browser, equals the listed content hash. */
  hashMatches: boolean;
};

type Listed = { pool_id: string; content_hash?: string };
export type DocumentEntry = PoolDocument | "error";

/** A short label for a document: its first line, cut at a sentence end when long. */
export function documentTitle(text: string): string {
  const line = text.split("\n", 1)[0].trim();
  const sentence = line.length > 72 ? line.split(/(?<=\.)\s/, 1)[0] : line;
  return sentence.length > 72 ? `${sentence.slice(0, 71).trimEnd()}…` : sentence;
}

/**
 * Loads the public text of each listed pool from GET /v1/pools/{id}/document.
 * A pool ID is a hash of its document, so a loaded text never changes.
 */
export function useDocuments(pools: Listed[]) {
  const [documents, setDocuments] = useState<Record<string, DocumentEntry>>({});
  const requested = useRef(new Set<string>());

  const load = useCallback(async (pool: Listed) => {
    requested.current.add(pool.pool_id);
    let entry: DocumentEntry = "error";
    try {
      const response = await fetch(`/v1/pools/${pool.pool_id}/document`, {
        cache: "no-store",
      });
      if (response.ok) {
        const data = (await response.json()) as Omit<PoolDocument, "hashMatches">;
        if (typeof data.document === "string" && data.pool_id === pool.pool_id) {
          const computed = keccak256(stringToBytes(data.document));
          entry = {
            ...data,
            hashMatches:
              computed === data.content_hash?.toLowerCase() &&
              (!pool.content_hash || computed === pool.content_hash.toLowerCase()),
          };
        }
      }
    } catch {
      // Shown as an error with a retry button.
    }
    if (entry === "error") requested.current.delete(pool.pool_id);
    setDocuments((current) => ({ ...current, [pool.pool_id]: entry }));
  }, []);

  useEffect(() => {
    for (const pool of pools) {
      if (!requested.current.has(pool.pool_id)) void load(pool);
    }
  }, [pools, load]);

  return { documents, retry: load };
}

const short = (value: string) => `${value.slice(0, 10)}…${value.slice(-8)}`;

export function DocumentPreview({
  pool,
  entry,
  onRetry,
  onCopy,
}: {
  pool: Listed & { model: string };
  entry: DocumentEntry | undefined;
  onRetry: () => void;
  onCopy: (label: string, value: string) => void;
}) {
  if (!entry) {
    return (
      <div className="doc-preview" role="status" aria-busy="true">
        <div className="skeleton" />
        <div className="skeleton short" />
        <span className="sr-only">Loading the document</span>
      </div>
    );
  }
  if (entry === "error") {
    return (
      <div className="doc-preview" role="status">
        <p className="purchase-status warn">
          The gateway did not return this document&apos;s text. It may run an
          older version without the document endpoint.
        </p>
        <div className="notice-actions">
          <button type="button" className="btn" onClick={onRetry}>
            Try again
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="doc-preview">
      <div className="doc-preview-head">
        <h3 id="doc-title">{documentTitle(entry.document)}</h3>
        <div className="market-meta">
          <span className="badge">{entry.bytes.toLocaleString()} bytes</span>
          {entry.hashMatches ? (
            <span className="badge ok" title="Computed in your browser">
              Hash checked
            </span>
          ) : (
            <span className="badge warn">Hash does not match</span>
          )}
        </div>
      </div>
      <pre
        className="doc-text"
        tabIndex={0}
        role="region"
        aria-labelledby="doc-title"
      >
        {entry.document}
      </pre>
      <p className="field-hint">
        The model gets this text first, then your question, and answers from
        this text. It is a small model and can be wrong.
      </p>
      <dl className="market-facts doc-facts">
        <div>
          <dt>Content hash</dt>
          <dd>
            <code title={entry.content_hash}>{short(entry.content_hash)}</code>{" "}
            <button
              type="button"
              className="mini"
              onClick={() => onCopy("Content hash", entry.content_hash)}
            >
              Copy
            </button>
          </dd>
        </div>
        <div>
          <dt>Pool ID</dt>
          <dd>
            <code title={pool.pool_id}>{short(pool.pool_id)}</code>{" "}
            <button
              type="button"
              className="mini"
              onClick={() => onCopy("Pool ID", pool.pool_id)}
            >
              Copy
            </button>
          </dd>
        </div>
        <div>
          <dt>Model alias</dt>
          <dd>
            <code>{pool.model}</code>
          </dd>
        </div>
      </dl>
    </div>
  );
}
