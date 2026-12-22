/**
 * Plain text of an HTML string for the full-text index.
 *
 * A small scanner instead of a DOM: indexing also runs in workers, in Node
 * and in React Native. It drops markup, comments (including Outlook's
 * conditional comments), scripts and styles, decodes character references
 * and leaves out elements that are hidden by their own `hidden` attribute or
 * inline style. It does not evaluate style sheets, so text hidden by a class
 * or by its colour is still indexed: this decides what can be found, not
 * what is safe to show. `mso-hide` is ignored: it hides text in Outlook only.
 */

/** Elements whose content is never text of the page. */
const SKIPPED_ELEMENTS = new Set(["script", "style", "template", "noscript", "title", "textarea", "svg", "math", "object", "iframe"]);

/** Elements that do not separate words: `An<b>gebot</b>` is one word. */
const INLINE_ELEMENTS = new Set([
  "a", "abbr", "acronym", "b", "bdi", "bdo", "big", "cite", "code", "del", "dfn", "em", "font", "i", "ins", "kbd",
  "mark", "nobr", "q", "s", "samp", "small", "span", "strike", "strong", "sub", "sup", "time", "tt", "u", "var", "wbr",
]);

const VOID_ELEMENTS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
]);

/** After this many hidden elements without an end tag, hiding is ignored (keeps the scan linear). */
const MAX_UNCLOSED_HIDDEN = 8;

/** Names of U+00A0..U+00FF in order. */
const LATIN1_NAMES = (
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro " +
  "para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil " +
  "Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave " +
  "Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml " +
  "igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute " +
  "thorn yuml"
).split(" ");

const NAMED_REFERENCES = new Map<string, string>([
  ...LATIN1_NAMES.map((name, index): [string, string] => [name, String.fromCharCode(0xa0 + index)]),
  ["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"],
  ["OElig", "Œ"], ["oelig", "œ"], ["Scaron", "Š"], ["scaron", "š"], ["Zcaron", "Ž"], ["zcaron", "ž"], ["Yuml", "Ÿ"],
  ["euro", "€"], ["hellip", "…"], ["ndash", "–"], ["mdash", "—"], ["bull", "•"], ["trade", "™"],
  ["lsquo", "‘"], ["rsquo", "’"], ["sbquo", "‚"], ["ldquo", "“"], ["rdquo", "”"], ["bdquo", "„"],
  ["lsaquo", "‹"], ["rsaquo", "›"], ["ensp", " "], ["emsp", " "], ["thinsp", " "],
  ["zwnj", "\u200C"], ["zwj", "\u200D"],
]);

/** Characters no reader sees inside a word: soft hyphen, zero-width space, word joiner, BOM, grapheme joiner. */
const INVISIBLE_RE = /[\u00AD\u034F\u200B\u2060\uFEFF]/g;

const HTML_RE = /<(?:!doctype|html|head|body|div|p|br|table|tbody|tr|td|span|a|b|i|u|ul|ol|li|font|img|hr|h[1-6]|strong|em|center|blockquote|pre|style|section|article)(?:[\s/>]|$)/i;

/** Whether a string is HTML; plain text may contain `<name@example.com>` or `a < b`. */
export function looksLikeHtml(text: string): boolean {
  return HTML_RE.test(text);
}

function decodeReferences(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,7}));?/g, (whole, decimal, hex, name) => {
    if (name !== undefined) return NAMED_REFERENCES.get(name) ?? whole;
    const code = decimal !== undefined ? parseInt(decimal, 10) : parseInt(hex, 16);
    if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return " ";
    return String.fromCodePoint(code);
  });
}

/** Index after the `>` that ends the tag starting at `start` (quoted attribute values may contain `>`). */
function tagEnd(html: string, start: number): number {
  let quote = "";
  let afterEquals = false;
  for (let i = start; i < html.length; i++) {
    const char = html[i]!;
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === ">") {
      return i + 1;
    } else if ((char === '"' || char === "'") && afterEquals) {
      quote = char;
    }
    if (char === "=") afterEquals = true;
    else if (!/\s/.test(char)) afterEquals = false;
  }
  return html.length;
}

function isHidden(tag: string): boolean {
  if (!/hidden|display|opacity/i.test(tag)) return false;
  const withoutValues = tag.replace(/=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+)/g, "=");
  if (/\shidden(?=[\s=/>]|$)/i.test(withoutValues)) return true;
  const match = /\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
  if (!match) return false;
  const style = decodeReferences(match[1] ?? match[2] ?? "");
  return (
    /(?:^|;)\s*display\s*:\s*none\b/i.test(style) ||
    /(?:^|;)\s*visibility\s*:\s*hidden\b/i.test(style) ||
    /(?:^|;)\s*opacity\s*:\s*0(?:\.0+)?\s*(?:!|;|$)/i.test(style)
  );
}

export function htmlToText(html: string): string {
  // ASCII only: `toLowerCase` makes "İ" two characters long, and the offsets must stay those of `html`.
  const lower = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  const out: string[] = [];
  let position = 0;
  let unclosedHidden = 0;
  /** The hidden element being skipped: its name, open elements of that name and where its content starts. */
  let hidden: { name: string; depth: number; resume: number } | null = null;

  const text = (value: string) => {
    if (!hidden && value) out.push(value);
  };

  for (;;) {
    const open = html.indexOf("<", position);
    if (open < 0) {
      text(html.slice(position));
      if (!hidden) break;
      // No end tag: a browser would end the element somewhere we cannot tell. Index its text.
      position = (hidden as { resume: number }).resume;
      hidden = null;
      unclosedHidden++;
      continue;
    }
    text(html.slice(position, open));

    const next = html.charCodeAt(open + 1);
    const isLetter = (code: number) => (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open + 4);
      position = end < 0 ? html.length : end + 3;
      continue;
    }
    if (next === 33 /* ! */ || next === 63 /* ? */) {
      const end = html.indexOf(">", open);
      position = end < 0 ? html.length : end + 1;
      continue;
    }
    const closing = next === 47; /* / */
    if (!isLetter(closing ? html.charCodeAt(open + 2) : next)) {
      text("<");
      position = open + 1;
      continue;
    }

    const end = tagEnd(html, open + 1);
    const nameStart = open + (closing ? 2 : 1);
    let nameEnd = nameStart;
    while (nameEnd < end && !/[\s/>]/.test(lower[nameEnd]!)) nameEnd++;
    const name = lower.slice(nameStart, nameEnd);
    position = end;

    if (!closing && SKIPPED_ELEMENTS.has(name) && html[end - 2] !== "/") {
      const close = lower.indexOf(`</${name}`, end);
      position = close < 0 ? html.length : tagEnd(html, close + 1);
      text(" ");
      continue;
    }
    if (hidden) {
      if (name === hidden.name) {
        hidden.depth += closing ? -1 : 1;
        if (hidden.depth === 0) {
          hidden = null;
          text(" ");
        }
      }
      continue;
    }
    if (!INLINE_ELEMENTS.has(name)) text(" ");
    if (!closing && !VOID_ELEMENTS.has(name) && unclosedHidden < MAX_UNCLOSED_HIDDEN && isHidden(html.slice(open, end))) {
      hidden = { name, depth: 1, resume: end };
    }
  }

  return decodeReferences(out.join("")).replace(INVISIBLE_RE, "").replace(/\s+/g, " ").trim();
}
