import { CodeBlock } from "../code-block";
import { parseInline, parseMarkdown, type Block } from "./markdown";

function Inline({ text }: { text: string }) {
  return (
    <>
      {parseInline(text).map((part, index) => {
        if (part.kind === "code") return <code key={index}>{part.text}</code>;
        if (part.kind === "bold") return <strong key={index}>{part.text}</strong>;
        if (part.kind === "link") {
          const external = /^https?:/.test(part.href) && !part.href.startsWith("https://www.splitfill.xyz");
          return (
            <a key={index} href={part.href} {...(external ? { target: "_blank", rel: "noreferrer" } : {})}>
              {part.text}
            </a>
          );
        }
        return <span key={index}>{part.text}</span>;
      })}
    </>
  );
}

function BlockView({ block }: { block: Block }) {
  switch (block.kind) {
    case "heading":
      if (block.level === 1) return <h1 id={block.id}>{block.text}</h1>;
      if (block.level === 2) return <h2 id={block.id}>{block.text}</h2>;
      return <h3 id={block.id}>{block.text}</h3>;
    case "paragraph":
      return (
        <p>
          <Inline text={block.text} />
        </p>
      );
    case "quote":
      return (
        <blockquote className="docs-quote">
          <Inline text={block.text} />
        </blockquote>
      );
    case "code":
      return <CodeBlock label={block.label} code={block.code} />;
    case "list": {
      const Tag = block.ordered ? "ol" : "ul";
      return (
        <Tag className="docs-list">
          {block.items.map((item, index) => (
            <li key={index}>
              <Inline text={item} />
            </li>
          ))}
        </Tag>
      );
    }
    case "table":
      return (
        <div className="docs-table-wrap">
          <table className="docs-table">
            <thead>
              <tr>
                {block.head.map((cell, index) => (
                  <th key={index}>
                    <Inline text={cell} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, index) => (
                    <td key={index}>
                      <Inline text={cell} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

export function Markdown({ source }: { source: string }) {
  return (
    <>
      {parseMarkdown(source).map((block, index) => (
        <BlockView key={index} block={block} />
      ))}
    </>
  );
}
