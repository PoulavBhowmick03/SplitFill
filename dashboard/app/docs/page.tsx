import type { Metadata } from "next";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CopyPage } from "./copy-page";
import { parseMarkdown } from "./markdown";
import { Markdown } from "./markdown-view";

export const metadata: Metadata = {
  title: "Docs | SplitFill",
  description: "Docs for agents: find the gateway by its ENS name, pay over x402, publish a document, and get a receipt.",
};

// One source for the page, for /docs.md and for the copy button.
const markdown = readFileSync(join(process.cwd(), "public", "docs.md"), "utf8");

export default function DocsPage() {
  const toc = parseMarkdown(markdown).flatMap((block) =>
    block.kind === "heading" && block.level === 2 ? [{ id: block.id, text: block.text }] : [],
  );

  return (
    <main className="wrap page docs" id="main">
      <CopyPage markdown={markdown} />

      <div className="docs-layout">
        <nav className="docs-toc" aria-label="On this page">
          <ul>
            {toc.map((item) => (
              <li key={item.id}>
                <a href={`#${item.id}`}>{item.text}</a>
              </li>
            ))}
          </ul>
        </nav>

        <article className="docs-body">
          <Markdown source={markdown} />
        </article>
      </div>
    </main>
  );
}
