// Turn a file or a link into plain text for /publish. Everything here runs in the visitor's browser:
// the gateway never fetches a URL for a publisher, so there is nothing for a link to attack.

export const MAX_FILE_BYTES = 1_000_000;
export const MAX_PAGE_BYTES = 400_000;

const encoder = new TextEncoder();
export const byteLength = (text: string) => encoder.encode(text).length;

/** A NUL byte or a run of replacement characters means the file is not text (a PDF, an image, a zip). */
export function looksBinary(text: string): boolean {
  if (text.includes("\u0000")) return true;
  const sample = text.slice(0, 4000);
  const bad = (sample.match(/�/g) ?? []).length;
  return sample.length > 0 && bad / sample.length > 0.02;
}

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&nbsp;": " ",
  "&ndash;": "–",
  "&mdash;": "—",
};

/** Plain text from a web page. Drops scripts, styles and page furniture, keeps paragraph breaks. */
export function htmlToText(html: string): string {
  let body = html;
  const main = /<(main|article)\b[^>]*>([\s\S]*?)<\/\1>/i.exec(body);
  if (main) body = main[2];
  // Code keeps its lines and indentation, fenced so a `#` comment in it is not read as a heading.
  const code: string[] = [];
  const decode = (text: string) =>
    text
      .replace(/&(?:amp|lt|gt|quot|apos|nbsp|ndash|mdash|#39);/g, (entity) => ENTITIES[entity] ?? entity)
      .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)));
  body = body
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner: string) => {
      code.push(decode(inner.replace(/<[^>]+>/g, "")).replace(/^\n+|\s+$/g, ""));
      return `\n\n\u0000${code.length - 1}\u0000\n\n`;
    })
    .replace(/<(script|style|noscript|template|svg|nav|footer|header|aside|form)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level: string, inner: string) => {
      const title = inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      return title ? `\n\n${"#".repeat(Number(level))} ${title}\n\n` : "\n\n";
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|li|tr|h[1-6]|blockquote|pre|table|ul|ol)>/gi, "\n\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(?:amp|lt|gt|quot|apos|nbsp|ndash|mdash|#39);/g, (entity) => ENTITIES[entity] ?? entity)
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)));
  const text = body
    .split("\n")
    .map((line) => line.replace(/[ \t ]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text.replace(/\u0000(\d+)\u0000/g, (_, index: string) => "```\n" + code[Number(index)] + "\n```");
}

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

/** https only, no credentials. Plain http is allowed for localhost so the local stack works. */
export function checkUrl(input: string): UrlCheck {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return { ok: false, reason: "That does not look like a web address. Start with https://" };
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    return { ok: false, reason: "Only https:// links work." };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "Remove the username and password from the link." };
  }
  url.hash = "";
  return { ok: true, url };
}

/** Cut to at most `max` UTF-8 bytes, at a paragraph or sentence boundary when one is near the end. */
export function trimToBytes(text: string, max: number): string {
  if (byteLength(text) <= max) return text;
  let end = text.length;
  while (end > 0 && byteLength(text.slice(0, end)) > max) end -= Math.max(1, Math.ceil((byteLength(text.slice(0, end)) - max) / 4));
  let cut = text.slice(0, end);
  const floor = Math.floor(cut.length * 0.8);
  const paragraph = cut.lastIndexOf("\n\n");
  const sentence = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf(".\n"));
  if (paragraph >= floor) cut = cut.slice(0, paragraph);
  else if (sentence >= floor) cut = cut.slice(0, sentence + 1);
  return cut.trimEnd();
}

export type Section = { title: string; text: string; bytes: number };

const HEADING = /^(#{1,6})[ \t]+(.+?)[ \t#]*$/;

/**
 * Split Markdown (or a page after htmlToText, which keeps headings as `#` lines) at its main
 * headings: the shallowest level that appears at least twice. Text before the first one becomes
 * "Opening". Fenced code is skipped, so a `#` comment in a code block is not a heading.
 */
export function splitSections(text: string): Section[] {
  const lines = text.split("\n");
  const headings: { line: number; level: number; title: string }[] = [];
  let fenced = false;
  lines.forEach((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const match = fenced ? null : HEADING.exec(line);
    if (match) headings.push({ line: index, level: match[1].length, title: match[2].trim() });
  });
  const counts = new Map<number, number>();
  for (const heading of headings) counts.set(heading.level, (counts.get(heading.level) ?? 0) + 1);
  const level = [...counts.keys()].sort((a, b) => a - b).find((key) => (counts.get(key) ?? 0) >= 2);
  if (level === undefined) return [];
  const starts = headings.filter((heading) => heading.level === level);
  const sections: Section[] = [];
  const add = (title: string, from: number, to: number) => {
    const body = lines.slice(from, to).join("\n").trim();
    if (body) sections.push({ title, text: body, bytes: byteLength(body) });
  };
  add("Opening", 0, starts[0].line);
  starts.forEach((heading, index) => add(heading.title, heading.line, starts[index + 1]?.line ?? lines.length));
  return sections;
}

export class ImportError extends Error {}

type FetchResponse = {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
};

export type Imported = { text: string; source: string; extracted: boolean };

/** Read a link from the browser. Many sites refuse that (CORS), and the message says what to do. */
export async function importFromUrl(
  input: string,
  call: (url: string) => Promise<FetchResponse> = (url) =>
    fetch(url, { redirect: "follow", signal: AbortSignal.timeout(15_000) }),
): Promise<Imported> {
  const checked = checkUrl(input);
  if (!checked.ok) throw new ImportError(checked.reason);
  let response: FetchResponse;
  try {
    response = await call(checked.url.href);
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw new ImportError("The site took too long to answer. Try again, or paste the text.");
    }
    throw new ImportError(
      "This site does not let a browser read it from another page. Open the link, copy the text and paste it, or save the page as text and upload it.",
    );
  }
  if (!response.ok) throw new ImportError(`The site answered HTTP ${response.status}.`);
  const type = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  const raw = await response.text();
  if (raw.length > MAX_PAGE_BYTES) throw new ImportError("That page is too large. Paste the part you want.");
  const html = type === "text/html" || type === "application/xhtml+xml";
  const textual = html || type.startsWith("text/") || /json|xml|csv|markdown/.test(type) || type === "";
  if (!textual || looksBinary(raw)) {
    throw new ImportError("That link is not text (a PDF or an image). Copy the text from it and paste it.");
  }
  const text = html ? htmlToText(raw) : raw.replace(/\r\n/g, "\n").trim();
  if (!text) throw new ImportError("There was no readable text on that page.");
  return { text, source: checked.url.href, extracted: html };
}

/** Read an uploaded file as text. */
export async function importFromFile(file: { name: string; size: number; text(): Promise<string> }): Promise<Imported> {
  if (file.size > MAX_FILE_BYTES) throw new ImportError("That file is over 1 MB. Upload the part you want, or paste it.");
  const raw = await file.text();
  if (looksBinary(raw)) {
    throw new ImportError("That file is not text. PDFs and images do not work yet. Save it as .txt or .md, or paste the text.");
  }
  const html = /\.html?$/i.test(file.name);
  const text = html ? htmlToText(raw) : raw.replace(/\r\n/g, "\n").trim();
  if (!text) throw new ImportError("That file has no readable text.");
  return { text, source: file.name, extracted: html };
}
