/** Decode readable inline MIME content. Any missing/unreadable text fails the whole thread. */
import { MIMEType } from "node:util";
import { compile } from "html-to-text";
import iconv from "iconv-lite";
import { fail } from "./errors.js";
import { list, nonempty, optionalText, record, text } from "./values.js";

const htmlText = compile({
  wordwrap: false,
  whitespaceCharacters: " \t\r\n\f",
  baseElements: { selectors: [], returnDomByDefault: true },
  limits: { maxInputLength: undefined, maxDepth: undefined, maxChildNodes: undefined, maxBaseElements: undefined },
  selectors: [
    ...["head", "style", "script"].map(selector => ({ selector, format: "skip" })),
    ...["h1", "h2", "h3", "h4", "h5", "h6"].map(selector => ({ selector, options: { uppercase: false } })),
    { selector: "a", options: { hideLinkHrefIfSameAsText: true } },
    ...["td", "th", "tr"].map(selector => ({ selector, format: "block", options: { leadingLineBreaks: 1, trailingLineBreaks: 1 } })),
    { selector: "img", format: "imageAlt" },
  ],
  formatters: { imageAlt: (element, _walk, builder) => {
    if (typeof element.attribs?.alt === "string") builder.addInline(element.attribs.alt);
  } },
});

export function headers(part: Record<string, unknown>): Map<string, string> {
  const result = new Map<string, string>();
  for (const value of list(part.headers ?? [])) {
    const header = record(value);
    result.set(nonempty(header.name).toLowerCase(), optionalText(header.value));
  }
  return result;
}

function decode(body: Record<string, unknown>, contentType: string): string {
  const data = text(body.data), unpadded = data.replace(/=+$/, "");
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(data) || unpadded.length % 4 === 1
    || (data.includes("=") && data.length % 4 !== 0)) fail("READ_FAILED");
  const bytes = Buffer.from(data, "base64url");
  if (bytes.toString("base64url") !== unpadded) fail("READ_FAILED");
  try {
    const mime = new MIMEType(contentType.replace(/\s*=\s*/g, "="));
    const charset = (mime.params.get("charset") ?? "utf-8").replace(/^'([\s\S]*)'$/, "$1");
    const decoder = new TextDecoder(charset, { fatal: true });
    if (body.size == null || body.size === bytes.length) return decoder.decode(bytes);
    // Some API replies expand legacy text to UTF-8 but retain the original charset/size.
    // Never reinterpret a short read: even truncated UTF-16 can coincidentally round-trip to that size.
    if (typeof body.size !== "number" || body.size >= bytes.length || !iconv.encodingExists(charset)) fail("READ_FAILED");
    const candidate = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const original = iconv.encode(candidate, charset, { addBOM: false });
    if (original.length !== body.size || iconv.decode(original, charset, { stripBOM: false }) !== candidate
      || new TextDecoder(charset, { fatal: true, ignoreBOM: true }).decode(original) !== candidate) fail("READ_FAILED");
    return candidate;
  } catch { return fail("READ_FAILED"); }
}

function parts(value: unknown, depth: number): string[] {
  if (depth > 100) fail("READ_FAILED");
  const part = record(value), h = headers(part);
  if (optionalText(part.filename) || /^attachment\b/i.test((h.get("content-disposition") ?? "").trimStart())) return [];
  const mime = (optionalText(part.mimeType) || h.get("content-type")?.split(";")[0] || "").toLowerCase().trim();
  const children = list(part.parts ?? []);
  const found: string[] = [];
  if (mime === "text/plain" || mime === "text/html") {
    const body = record(part.body ?? {});
    if (body.size != null && (typeof body.size !== "number" || !Number.isSafeInteger(body.size) || body.size < 0)) fail("INVALID_RESPONSE");
    if (body.attachmentId != null && !body.data) fail("READ_FAILED");
    if (body.data != null && body.data !== "") {
      const decoded = decode(body, h.get("content-type") || mime);
      const isHtml = mime === "text/html" || /<(?:!doctype\s+html|html|body|table|div|style)\b/i.test(decoded);
      let rendered: string;
      try { rendered = isHtml ? htmlText(decoded) : decoded; }
      catch { return fail("READ_FAILED"); }
      if (!rendered.isWellFormed()) fail("READ_FAILED");
      found.push(rendered.replace(/\r\n?/g, "\n").trim());
    } else if (body.size !== 0) {
      // Without data or an explicit zero size, an empty MIME alternative could hide missing text.
      fail("READ_FAILED");
    }
  }
  if (!mime || (!mime.startsWith("multipart/") && mime !== "text/plain" && mime !== "text/html" && !mime.startsWith("image/"))) {
    // An unsupported inline representation may carry evidence; do not silently discard it.
    fail("READ_FAILED");
  }
  if (mime.startsWith("multipart/") && !children.length) fail("READ_FAILED");
  if (mime === "multipart/alternative") {
    found.push(...new Set(children.map(child => parts(child, depth + 1).filter(Boolean).join("\n\n"))));
  } else {
    for (const child of children) found.push(...parts(child, depth + 1));
  }
  return found;
}

export function bodyText(payload: Record<string, unknown>): string {
  const result = parts(payload, 0).filter(Boolean).join("\n\n");
  if (!result) fail("READ_FAILED");
  return result;
}
