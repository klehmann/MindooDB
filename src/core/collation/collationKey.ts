/**
 * Collation keys: strings whose plain binary order (JavaScript `<`, SQLite
 * `BINARY`, `memcmp` of their UTF-8) is the language-sensitive order of the
 * texts they were made from.
 *
 * Views and queries sort strings with `Intl.Collator`, which an index in
 * SQLite cannot use: SQLite only compares bytes, and a collation registered
 * on the device would tie the stored order to the operating system's ICU
 * version. These keys are computed in JavaScript, the same on every device,
 * and stored next to the value.
 *
 * Model (a small subset of the Unicode Collation Algorithm, matching ICU for
 * the languages below on ordinary text):
 * - level 1 (primary): base letters, digits, punctuation; case and accents
 *   do not count. `compareCollationKeys(a, b, 1) === 0` is the equality of
 *   `Intl.Collator(…, { sensitivity: "base" })`.
 * - level 2 (secondary): accents, compared left to right.
 * - level 3 (tertiary): lowercase before uppercase, then compatibility
 *   variants (ligatures, `ß`, superscripts).
 *
 * Supported collations: `root` (also `en`, `fr`, `it`, `nl`, `pt`, and `de`,
 * which is DIN 5007 variant 1), `de-phonebook` (DIN 5007 variant 2: ä = ae),
 * `nb`, `da` (uppercase first), `sv`, `fi`, `pl`, `es`. Letters of other alphabets sort after
 * Latin in code point order (Greek, Cyrillic, Hebrew and Arabic come out in
 * alphabetical order that way); CJK is not ordered by radical and stroke.
 */

export type CollationName =
  | "root"
  | "de-phonebook"
  | "nb"
  | "da"
  | "sv"
  | "fi"
  | "pl"
  | "es";

/** Map a BCP 47 language tag (or a collation name) to the collation used for it. */
export function resolveCollation(locale: string | undefined | null): CollationName {
  const tag = (locale ?? "").toLowerCase();
  if (tag.includes("phonebk") || tag === "de-phonebook") return "de-phonebook";
  const language = tag.split(/[-_]/)[0];
  switch (language) {
    case "nb":
    case "no":
    case "nn":
      return "nb";
    case "da":
      return "da";
    case "sv":
      return "sv";
    case "fi":
      return "fi";
    case "pl":
      return "pl";
    case "es":
      return "es";
    default:
      return "root";
  }
}

// --- weights -----------------------------------------------------------------

/** Punctuation, symbols and spaces in ICU root order; one group = one primary weight. */
const PUNCTUATION_GROUPS: readonly string[] = [
  " ", "_", "-", "\u2010", "\u2012", "\u2013", "\u2014", "\u2015", "\u2053", ",", ";", "\u204f", ":", "!", "\u00a1", "?", "\u00bf", "\u203d", ".", "\u00b7", "\u2055", "\u2056", "\u2058", "\u2059", "\u205a", "\u205b", "\u205c", "\u205d", "\u205e", "'\u2018\u2019\u201a\u201b", "\u2039", "\u203a", "\u0022\u201c\u201d\u201e\u201f", "\u00ab", "\u00bb", "(", ")", "[", "]", "{", "}", "\u2045", "\u2046", "\u2016", "\u00a7", "\u00b6", "\u204b", "@", "*", "\u204e", "\u2051", "/", "\u005c", "&", "\u204a", "#", "%", "\u2030", "\u2031", "\u2020", "\u2021", "\u2022", "\u2023", "\u2027", "\u2043", "\u204c", "\u204d", "\u2032", "\u2035", "\u2038", "\u203b", "\u203f", "\u2054", "\u2040", "\u2050", "\u2041", "\u2042", "\u0060", "^", "\u00b0", "\u00a9", "\u00ae", "+", "\u00b1", "\u00f7", "\u00d7", "<", "=", ">", "\u00ac", "|", "\u00a6", "~", "\u2052", "\u2044", "\u00a4", "\u00a2", "\u0024", "\u00a3", "\u00a5", "\u20a0", "\u20a1", "\u20a2", "\u20a3", "\u20a4", "\u20a5", "\u20a6", "\u20a9", "\u20aa", "\u20ab", "\u20ac", "\u20ad", "\u20ae", "\u20af", "\u20b0", "\u20b1", "\u20b2", "\u20b3", "\u20b4", "\u20b5", "\u20b6", "\u20b7", "\u20b8", "\u20b9", "\u20ba", "\u20bb", "\u20bc", "\u20bd", "\u20be", "\u20bf", "\u20c0",
];

/** Secondary weights of combining marks (ICU root order, from `"a" + mark`). */
const MARK_GROUPS: readonly number[][] = [
  [0x34f], [0x332], [0x313, 0x343], [0x314], [0x301, 0x341], [0x300, 0x340], [0x306], [0x302],
  [0x30c], [0x30a], [0x342], [0x308], [0x344], [0x30b], [0x303], [0x307], [0x338], [0x327],
  [0x328], [0x304],
  [0x30d, 0x30e, 0x312, 0x315, 0x31a, 0x33d, 0x33e, 0x33f, 0x346, 0x34a, 0x34b, 0x34c, 0x350, 0x351, 0x352, 0x357, 0x35b, 0x35d, 0x35e],
  [0x316, 0x317, 0x318, 0x319, 0x31c, 0x31d, 0x31e, 0x31f, 0x320, 0x329, 0x32a, 0x32b, 0x32c, 0x32f, 0x333, 0x33a, 0x33b, 0x33c, 0x347, 0x348, 0x349, 0x34d, 0x34e, 0x353, 0x354, 0x355, 0x356, 0x359, 0x35a, 0x35c, 0x35f, 0x362],
  [0x336, 0x337], [0x335], [0x305], [0x309], [0x30f], [0x310], [0x311], [0x31b], [0x321], [0x322],
  [0x323], [0x324], [0x325], [0x326], [0x32d], [0x32e], [0x330], [0x331], [0x334], [0x339], [0x345],
  [0x358], [0x360], [0x361], [0x363], [0x368], [0x369], [0x364], [0x36a], [0x365], [0x36b], [0x366],
  [0x36c], [0x36d], [0x367], [0x36e], [0x36f],
];

const PRIMARY_PUNCTUATION = 0x10;
/** Spaces, punctuation and symbols outside the table: by code point, before digits. */
const PRIMARY_SYMBOL = 0x1000;
const PRIMARY_DIGIT = 0x120000;
const PRIMARY_LATIN = 0x130000;
/** Room for tailored letters after each Latin letter. */
const LATIN_STEP = 0x20;
/** Other Latin letters and modifier letters (ʼ, ꝺ): by code point after z. */
const PRIMARY_LATIN_EXTRA = PRIMARY_LATIN + 26 * LATIN_STEP;
/** Letters Nordic collations file after every Latin letter (æ, ø, å …). */
const PRIMARY_LATIN_TAIL = PRIMARY_LATIN_EXTRA + 0x20000;
/** Letters of other scripts: by code point after Latin. */
const PRIMARY_OTHER = 0x200000;
const LATIN_EXTRA = /[\p{Script=Latin}\u02B0-\u02FF]/u;

const SECONDARY_COMMON = 0;
/** Just above common, below every accent: ä in DIN 5007 V2 (ä = ae, then ä). */
const SECONDARY_ABOVE_COMMON = 1;
/** Accents get 2 … MARK_LIMIT - 1 in root order; unknown accents MARK_LIMIT. */
const MARK_LIMIT = MARK_GROUPS.length + 2;
/** Pseudo-marks for letters that have no decomposition. */
const SECONDARY_STROKE = MARK_LIMIT + 1;
const SECONDARY_ETH = MARK_LIMIT + 2;
const SECONDARY_TAILORED = MARK_LIMIT + 3;

// Tertiary weights in ICU order: a ａ ⓐ A Ａ Ⓐ, then ligatures, then ª ₐ ᴬ.
const TERTIARY_LOWER = 0;
/** Compatibility forms (fullwidth ａ, ℌ, ﬁ). */
const TERTIARY_COMPAT_LOWER = 1;
const TERTIARY_CIRCLE_LOWER = 2;
const TERTIARY_UPPER = 3;
const TERTIARY_COMPAT_UPPER = 4;
const TERTIARY_CIRCLE_UPPER = 5;
/** Ligatures and expansions (æ, œ, ß): after the uppercase spelling. */
const TERTIARY_EXPANSION = 6;
const TERTIARY_EXPANSION_UPPER = 7;
/** Superscript, subscript and small forms (ª, ₂, ﹐), uppercase superscripts last. */
const TERTIARY_SUPER = 8;
const TERTIARY_SUB = 9;
const TERTIARY_SUPER_UPPER = 10;
const CIRCLED = /[\u2460-\u24FF\u3251-\u32BF\u{1F10B}-\u{1F1FF}]/u;
const SUBSCRIPT = /[\u1D62-\u1D6A\u2080-\u209C\u2C7C]/u;
const SUPER_OR_SUB = /[\u00AA\u00B2\u00B3\u00B9\u00BA\u02B0-\u02FF\u1D2C-\u1D6A\u1D78\u1D9B-\u1DBF\u2070-\u209F\u2C7C\u2C7D\uA69C\uA69D\uA770\uA7F8\uA7F9\uFE50-\uFE6B]/u;

const punctuationPrimary = new Map<number, { primary: number; variant: number }>();
PUNCTUATION_GROUPS.forEach((group, index) => {
  Array.from(group).forEach((ch, position) => {
    punctuationPrimary.set(ch.codePointAt(0)!, { primary: PRIMARY_PUNCTUATION + index, variant: position });
  });
});

const markSecondary = new Map<number, number>();
MARK_GROUPS.forEach((group, index) => {
  for (const cp of group) markSecondary.set(cp, index + 2);
});

function latinPrimary(letter: string, after = 0): number {
  return PRIMARY_LATIN + (letter.charCodeAt(0) - 0x61) * LATIN_STEP + after;
}

/** A collation element: one primary with its secondary and tertiary weight. */
interface Element {
  p: number;
  s: number;
  t: number;
}

/** Letters a collation sorts differently from root (lowercase, NFC). */
interface Tailoring {
  /** Letter or contraction → its elements; uppercase letters get TERTIARY_UPPER. */
  letters: Map<string, Element[]>;
  /** Longest contraction length (1 = none). */
  maxLength: number;
  /** Uppercase sorts before lowercase (Danish). */
  upperFirst: boolean;
  /** First letters (lowercase) of tailored entries: other ASCII letters take the fast path. */
  starters: Set<string>;
}

/** Tertiary weight of the uppercase form of a letter. */
function toUpperTertiary(t: number): number {
  switch (t) {
    case TERTIARY_LOWER:
      return TERTIARY_UPPER;
    case TERTIARY_COMPAT_LOWER:
      return TERTIARY_COMPAT_UPPER;
    case TERTIARY_CIRCLE_LOWER:
      return TERTIARY_CIRCLE_UPPER;
    case TERTIARY_EXPANSION:
      return TERTIARY_EXPANSION_UPPER;
    default:
      return t;
  }
}

function el(p: number, s = SECONDARY_COMMON, t = TERTIARY_LOWER): Element {
  return { p, s, t };
}

const DIAERESIS = markSecondary.get(0x308)!;
const RING = markSecondary.get(0x30a)!;

/**
 * Secondary between the two letters of a ligature (æ = a, ligature, e): after
 * every accent, as in the root table (ß sorts after s̈s and sś).
 */
const SECONDARY_LIGATURE = MARK_LIMIT + 10;
/** Variants of one punctuation mark (' ‘ ’, " “ ” „) differ in the secondary weight, as in ICU. */
const SECONDARY_PUNCTUATION_VARIANT = MARK_LIMIT + 20;

function ligature(first: string, second: string): Element[] {
  return [
    el(latinPrimary(first), SECONDARY_COMMON, TERTIARY_EXPANSION),
    el(0, SECONDARY_LIGATURE, TERTIARY_EXPANSION),
    el(latinPrimary(second), SECONDARY_COMMON, TERTIARY_EXPANSION),
  ];
}

/** Root rules for letters without a canonical decomposition. */
const ROOT_LETTERS = new Map<string, Element[]>([
  ["ß", ligature("s", "s")],
  ["æ", ligature("a", "e")],
  ["œ", ligature("o", "e")],
  ["ø", [el(latinPrimary("o"), SECONDARY_STROKE)]],
  ["ł", [el(latinPrimary("l"), SECONDARY_STROKE)]],
  ["đ", [el(latinPrimary("d"), SECONDARY_STROKE)]],
  ["ð", [el(latinPrimary("d"), SECONDARY_ETH)]],
  ["ħ", [el(latinPrimary("h"), SECONDARY_STROKE)]],
  ["ŧ", [el(latinPrimary("t"), SECONDARY_STROKE)]],
  ["ı", [el(latinPrimary("i", 1))]],
  ["ŋ", [el(latinPrimary("n", 1))]],
]);

function tailoring(entries: Array<[string, Element[]]>, upperFirst = false): Tailoring {
  const letters = new Map(ROOT_LETTERS);
  let maxLength = 1;
  for (const [key, elements] of entries) {
    letters.set(key, elements);
    maxLength = Math.max(maxLength, Array.from(key).length);
  }
  const starters = new Set(entries.map(([key]) => key.charAt(0)));
  return { letters, maxLength, upperFirst, starters };
}

// Letters after every Latin letter (Finnish files þ right after z, at z+1).
const Z1 = PRIMARY_LATIN_TAIL + 1;
const Z2 = PRIMARY_LATIN_TAIL + 2;
const Z3 = PRIMARY_LATIN_TAIL + 3;

/** Old Norse and Hungarian letters the Nordic collations file with æ/ø/y. */
const THORN: Element[] = [
  el(latinPrimary("t"), SECONDARY_COMMON, TERTIARY_COMPAT_LOWER),
  el(latinPrimary("h"), SECONDARY_COMMON, TERTIARY_COMPAT_LOWER),
];

const NORWEGIAN: Array<[string, Element[]]> = [
  ["æ", [el(Z1)]],
  ["ä", [el(Z1, DIAERESIS)]],
  ["ę", [el(Z1, SECONDARY_TAILORED)]],
  ["ø", [el(Z2)]],
  ["ö", [el(Z2, DIAERESIS)]],
  ["ő", [el(Z2, SECONDARY_TAILORED)]],
  ["œ", [el(Z2, SECONDARY_TAILORED + 1)]],
  ["å", [el(Z3)]],
  ["aa", [el(Z3, SECONDARY_TAILORED)]],
  ["ü", [el(latinPrimary("y"), DIAERESIS)]],
  ["ű", [el(latinPrimary("y"), SECONDARY_TAILORED)]],
  ["þ", THORN],
];

const SWEDISH: Array<[string, Element[]]> = [
  ["å", [el(Z1)]],
  ["ä", [el(Z2)]],
  ["æ", [el(Z2, SECONDARY_TAILORED)]],
  ["ę", [el(Z2, SECONDARY_TAILORED + 1)]],
  ["ö", [el(Z3)]],
  ["ø", [el(Z3, SECONDARY_TAILORED)]],
  ["ő", [el(Z3, SECONDARY_TAILORED + 1)]],
  ["œ", [el(Z3, SECONDARY_TAILORED + 2)]],
  ["ü", [el(latinPrimary("y"), DIAERESIS)]],
  ["ű", [el(latinPrimary("y"), SECONDARY_TAILORED)]],
  ["þ", THORN],
];

const TAILORINGS: Record<CollationName, Tailoring> = {
  root: tailoring([]),
  "de-phonebook": tailoring([
    ["ä", [el(latinPrimary("a")), el(latinPrimary("e"), SECONDARY_ABOVE_COMMON)]],
    ["ö", [el(latinPrimary("o")), el(latinPrimary("e"), SECONDARY_ABOVE_COMMON)]],
    ["ü", [el(latinPrimary("u")), el(latinPrimary("e"), SECONDARY_ABOVE_COMMON)]],
  ]),
  nb: tailoring(NORWEGIAN),
  da: tailoring(
    NORWEGIAN.filter(([letter]) => letter !== "ę" && letter !== "œ"),
    true,
  ),
  sv: tailoring([...SWEDISH, ["ô", [el(Z3, SECONDARY_TAILORED + 3)]]]),
  fi: tailoring([
    ...SWEDISH.filter(([letter]) => letter !== "ę" && letter !== "ő" && letter !== "ű" && letter !== "þ" && letter !== "œ"),
    ["þ", [el(latinPrimary("z", 1))]],
    ["ŋ", [el(latinPrimary("n"), SECONDARY_ABOVE_COMMON)]],
  ]),
  pl: tailoring([
    ["ą", [el(latinPrimary("a", 1))]],
    ["ć", [el(latinPrimary("c", 1))]],
    ["ę", [el(latinPrimary("e", 1))]],
    ["ł", [el(latinPrimary("l", 1))]],
    ["ń", [el(latinPrimary("n", 2))]],
    ["ó", [el(latinPrimary("o", 1))]],
    ["ś", [el(latinPrimary("s", 1))]],
    ["ź", [el(latinPrimary("z", 1))]],
    ["ż", [el(latinPrimary("z", 2))]],
  ]),
  es: tailoring([["ñ", [el(latinPrimary("n", 2))]]]),
};

const COMBINING = /\p{M}/u;
const LETTER = /\p{L}/u;
const DIGIT = /\p{Nd}/u;
const IGNORABLE = /[\p{Cc}\p{Cf}]/u;

/** Elements of one code point that no tailoring covers. */
function rootElements(ch: string, out: Element[]): void {
  const cp = ch.codePointAt(0)!;
  const lower = ch.toLowerCase();
  const upper = lower !== ch;
  // Letters without decomposition (and their uppercase forms).
  const special = ROOT_LETTERS.get(lower.normalize("NFC"));
  if (special && Array.from(lower).length === 1) {
    for (const e of special) {
      out.push({ p: e.p, s: e.s, t: upper ? toUpperTertiary(e.t) : e.t });
    }
    return;
  }
  const decomposed = ch.normalize("NFKD");
  const compat = decomposed !== ch.normalize("NFD");
  for (const part of decomposed) {
    const pcp = part.codePointAt(0)!;
    if (COMBINING.test(part)) {
      const mark = markSecondary.get(pcp) ?? MARK_LIMIT;
      out.push({ p: 0, s: mark, t: TERTIARY_LOWER });
      continue;
    }
    if (IGNORABLE.test(part)) continue;
    const partLower = part.toLowerCase();
    const partUpper = partLower !== part || upper;
    const tertiary = !compat
      ? partUpper ? TERTIARY_UPPER : TERTIARY_LOWER
      : SUBSCRIPT.test(ch) ? TERTIARY_SUB
      : SUPER_OR_SUB.test(ch) ? partUpper ? TERTIARY_SUPER_UPPER : TERTIARY_SUPER
      : CIRCLED.test(ch) ? partUpper ? TERTIARY_CIRCLE_UPPER : TERTIARY_CIRCLE_LOWER
      : partUpper ? TERTIARY_COMPAT_UPPER : TERTIARY_COMPAT_LOWER;
    const base = partLower.codePointAt(0)!;
    if (base >= 0x61 && base <= 0x7a) {
      out.push({ p: latinPrimary(partLower), s: SECONDARY_COMMON, t: tertiary });
    } else if (base >= 0x30 && base <= 0x39) {
      out.push({ p: PRIMARY_DIGIT + (base - 0x30), s: SECONDARY_COMMON, t: tertiary });
    } else if (DIGIT.test(part)) {
      out.push({ p: PRIMARY_DIGIT + 0x100 + base, s: SECONDARY_COMMON, t: tertiary });
    } else if (LETTER.test(part)) {
      const nested = ROOT_LETTERS.get(partLower);
      if (nested && part !== ch) {
        for (const e of nested) out.push({ p: e.p, s: e.s, t: Math.max(e.t, tertiary) });
      } else {
        out.push({ p: (LATIN_EXTRA.test(part) ? PRIMARY_LATIN_EXTRA : PRIMARY_OTHER) + base, s: SECONDARY_COMMON, t: tertiary });
      }
    } else {
      const punctuation = punctuationPrimary.get(pcp);
      if (punctuation) {
        out.push({
          p: punctuation.primary,
          s: punctuation.variant === 0 ? SECONDARY_COMMON : SECONDARY_PUNCTUATION_VARIANT + punctuation.variant,
          t: compat ? TERTIARY_COMPAT_LOWER : TERTIARY_LOWER,
        });
      } else {
        out.push({ p: PRIMARY_SYMBOL + pcp, s: SECONDARY_COMMON, t: compat ? TERTIARY_COMPAT_LOWER : TERTIARY_LOWER });
      }
    }
  }
  void cp;
}

/** Root elements of the ASCII characters (built on first use). */
let asciiElements: Element[][] | null = null;
const ASCII_ONLY = /^[\x00-\x7f]*$/;

function collationElements(text: string, collation: CollationName): Element[] {
  const rules = TAILORINGS[collation];
  if (!asciiElements) {
    asciiElements = [];
    for (let code = 0; code < 0x80; code++) {
      const elements: Element[] = [];
      rootElements(String.fromCharCode(code), elements);
      asciiElements.push(elements);
    }
  }
  const chars = Array.from(ASCII_ONLY.test(text) ? text : text.normalize("NFC"));
  const out: Element[] = [];
  for (let i = 0; i < chars.length; ) {
    const code = chars[i].charCodeAt(0);
    if (code < 0x80 && !rules.starters.has(chars[i].toLowerCase())) {
      for (const e of asciiElements[code]) out.push(e);
      i++;
      continue;
    }
    let matched = false;
    if (collation !== "root") {
      for (let length = Math.min(rules.maxLength, chars.length - i); length >= 1; length--) {
        let original = chars.slice(i, i + length).join("");
        let key = original.toLowerCase();
        let elements = rules.letters.get(key);
        // A contraction whose last letter carries an accent (aą = aa + ogonek).
        let trailingMarks: string[] = [];
        if (!elements && length > 1) {
          const [lastBase, ...lastMarks] = Array.from(chars[i + length - 1].normalize("NFD"));
          if (lastMarks.length > 0) {
            original = chars.slice(i, i + length - 1).join("") + lastBase;
            key = original.toLowerCase();
            elements = rules.letters.get(key);
            trailingMarks = lastMarks;
          }
        }
        if (!elements || (length === 1 && ROOT_LETTERS.get(key) === elements)) continue;
        // Contractions exist in lowercase, capitalized and uppercase only (aa, Aa, AA, not aA).
        if (length > 1 && original !== key && original !== key.toUpperCase() &&
          original !== key.charAt(0).toUpperCase() + key.slice(1)) continue;
        // Case: the first letter decides (Aa, AA → uppercase).
        const upper = original !== key;
        for (const e of elements) {
          out.push({ p: e.p, s: e.s, t: upper ? toUpperTertiary(e.t) : e.t });
        }
        for (const mark of trailingMarks) {
          out.push({ p: 0, s: markSecondary.get(mark.codePointAt(0)!) ?? MARK_LIMIT, t: TERTIARY_LOWER });
        }
        i += length;
        matched = true;
        // Marks that follow a tailored letter keep their own weight.
        break;
      }
    }
    if (matched) continue;
    if (collation !== "root") {
      // A tailored letter with an extra accent (ǿ = ø + acute in nb).
      const [baseChar, ...marks] = Array.from(chars[i].normalize("NFD"));
      const baseNfc = baseChar.toLowerCase();
      const tailored = marks.length > 0 ? rules.letters.get(baseNfc) : undefined;
      const precomposed = marks.length > 0 ? Array.from(chars[i].normalize("NFD").slice(0, -1).normalize("NFC")) : [];
      const head = precomposed.length === 1 ? rules.letters.get(precomposed[0].toLowerCase()) : undefined;
      const elements = head && head !== ROOT_LETTERS.get(precomposed[0].toLowerCase()) ? head : tailored && tailored !== ROOT_LETTERS.get(baseNfc) ? tailored : undefined;
      if (elements) {
        const upper = chars[i] !== chars[i].toLowerCase();
        for (const e of elements) {
          out.push({ p: e.p, s: e.s, t: upper ? toUpperTertiary(e.t) : e.t });
        }
        const rest = head === elements ? marks.slice(-1) : marks;
        for (const mark of rest) {
          out.push({ p: 0, s: markSecondary.get(mark.codePointAt(0)!) ?? MARK_LIMIT, t: TERTIARY_LOWER });
        }
        i++;
        continue;
      }
    }
    rootElements(chars[i], out);
    i++;
  }
  return out;
}

// --- key encoding --------------------------------------------------------------

const LEVEL_SEPARATOR = "\u0001";
/** Tertiary weights with every uppercase form before the lowercase ones (Danish). */
const UPPER_FIRST: Record<number, number> = {
  [TERTIARY_UPPER]: 0,
  [TERTIARY_COMPAT_UPPER]: 1,
  [TERTIARY_CIRCLE_UPPER]: 2,
  [TERTIARY_EXPANSION_UPPER]: 3,
  [TERTIARY_SUPER_UPPER]: 4,
  [TERTIARY_LOWER]: 5,
  [TERTIARY_COMPAT_LOWER]: 6,
  [TERTIARY_CIRCLE_LOWER]: 7,
  [TERTIARY_EXPANSION]: 8,
  [TERTIARY_SUPER]: 9,
  [TERTIARY_SUB]: 10,
};
/** Weights become code units in [0x0100, 0x40ff]: below the surrogates, so UTF-16 and UTF-8 order agree. */
const UNIT_BASE = 0x100;

function encodePrimary(weight: number): string {
  return String.fromCharCode(UNIT_BASE + (weight >>> 14), UNIT_BASE + (weight & 0x3fff));
}

/**
 * The collation key of `text`. Keys of the same collation and strength
 * compare like the texts: `a < b` (or SQLite `BINARY`) on keys equals the
 * language order on texts, ties broken by the next level.
 *
 * @param strength 1 = letters only (case and accents ignored), 2 = with
 *   accents, 3 = with case (default).
 */
export function collationKey(text: string, collation: CollationName = "root", strength: 1 | 2 | 3 = 3): string {
  const elements = collationElements(text, collation);
  const upperFirst = TAILORINGS[collation].upperFirst;
  let primary = "";
  let secondary = "";
  let tertiary = "";
  for (const e of elements) {
    if (e.p !== 0) primary += encodePrimary(e.p);
    if (strength >= 2) secondary += String.fromCharCode(UNIT_BASE + e.s);
    if (strength >= 3) tertiary += String.fromCharCode(UNIT_BASE + (upperFirst ? UPPER_FIRST[e.t] ?? e.t : e.t));
  }
  if (strength === 1) return primary;
  // Trailing lowest weights carry no order (a key that is a prefix sorts first
  // anyway), so plain lowercase text without accents has empty upper levels.
  if (strength === 2) return primary + LEVEL_SEPARATOR + trimLowest(secondary);
  return primary + LEVEL_SEPARATOR + trimLowest(secondary) + LEVEL_SEPARATOR + trimLowest(tertiary);
}

const LOWEST_UNIT = String.fromCharCode(UNIT_BASE);

function trimLowest(level: string): string {
  let end = level.length;
  while (end > 0 && level[end - 1] === LOWEST_UNIT) end--;
  return end === level.length ? level : level.slice(0, end);
}

/** Compare two texts in the given collation (via their keys). */
export function compareCollated(a: string, b: string, collation: CollationName = "root", strength: 1 | 2 | 3 = 3): number {
  const left = collationKey(a, collation, strength);
  const right = collationKey(b, collation, strength);
  return left < right ? -1 : left > right ? 1 : 0;
}
