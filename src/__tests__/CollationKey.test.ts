import { collationKey, compareCollated, resolveCollation, type CollationName } from "../core/collation/collationKey";

/**
 * Golden tests: the order of collation keys must equal the order of
 * Intl.Collator (ICU) for ordinary text in every supported language.
 */

const WORDS = [
  // German
  "Alter", "Älter", "alter", "Ampel", "Arzt", "Ärzte", "Bäcker", "Backer", "Backofen", "Bad", "Masse", "Maße", "Mueller",
  "Muffe", "Müller", "Müll", "Mull", "Straße", "Strasse", "Strassen", "Öl", "Oel", "Ofen", "Übel", "Uebel", "Ufer",
  "Zürich", "Zug", "zählen", "zahlen", "Zahl", "Äpfel", "Apfel", "äpfel", "Ähre", "Aehre", "Fuß", "Fuss", "fußball",
  // French / Spanish / Italian / Dutch / Portuguese
  "résumé", "resume", "Résumé", "côte", "cote", "coté", "côté", "élève", "eleve", "Être", "être", "naïve", "naive", "garçon",
  "garcon", "año", "ano", "anos", "años", "Ñandú", "nandu", "niño", "nino", "ninos", "llama", "luz", "chico", "cosa",
  "città", "citta", "perché", "perche", "ijs", "IJsland", "ijzer", "idee", "ação", "acao", "coração", "coracao",
  // Nordic
  "Åse", "Aase", "Ære", "Ærø", "Øl", "Ole", "Ödla", "Ödmjuk", "Ägg", "Aggregat", "Ålesund", "Aalborg", "zebra",
  "Zytglogge", "Øresund", "Oslo", "Müesli", "Myra", "Mälaren", "Malmö", "Yxa", "Über", "ǿre", "ǽra", "Őr", "Űr",
  "þing", "thing", "Thing", "tiger", "ðal", "dal", "đak",
  // Polish
  "łódź", "lodz", "Łódź", "Lublin", "ćma", "cma", "czas", "ćwiczenie", "źle", "żaba", "zebra", "ząb", "zab", "zabawa",
  "ęsi", "esy", "śnieg", "snieg", "szkoła", "ósmy", "osmy", "ńa", "na", "nazwa",
  // digits, spaces, punctuation, case
  "1", "2", "10", "20", "1a", "a1", "a 1", "a-1", "a_1", "a.1", "a,1", "(a)", "[a]", "a!", "a?", "\"a\"", "'a'", "a@b",
  "a/b", "a&b", "#1", "%", "€5", "$5", "5$", "a", "A", "b", "B", "ab", "aB", "Ab", "AB", "a b", "ab c", "abc", "",
  " ", "  a", "-a", "e-mail", "email", "E-Mail", "co-op", "coop", "Co-op",
  // other scripts
  "Ελλάδα", "ελλάδα", "Αθήνα", "Москва", "москва", "Берлин", "שלום", "مرحبا",
];

/** ICU locale and our collation for each language. */
const LANGUAGES: Array<[string, CollationName]> = [
  ["en", "root"],
  ["de", "root"],
  ["fr", "root"],
  ["it", "root"],
  ["nl", "root"],
  ["pt", "root"],
  ["de-u-co-phonebk", "de-phonebook"],
  ["nb", "nb"],
  ["da", "da"],
  ["sv", "sv"],
  ["fi", "fi"],
  ["pl", "pl"],
  ["es", "es"],
];

function sign(n: number): number {
  return n < 0 ? -1 : n > 0 ? 1 : 0;
}

describe("collation keys", () => {
  for (const [locale, collation] of LANGUAGES) {
    it(`orders like Intl.Collator("${locale}")`, () => {
      const icu = new Intl.Collator(locale);
      const icuBase = new Intl.Collator(locale, { sensitivity: "base" });
      const mismatches: string[] = [];
      for (let i = 0; i < WORDS.length; i++) {
        for (let j = i + 1; j < WORDS.length; j++) {
          const a = WORDS[i];
          const b = WORDS[j];
          const expected = sign(icu.compare(a, b));
          const actual = compareCollated(a, b, collation);
          if (expected !== 0 && expected !== actual) {
            mismatches.push(`${JSON.stringify(a)} vs ${JSON.stringify(b)}: ICU ${expected}, key ${actual}`);
          }
          const expectedBase = sign(icuBase.compare(a, b));
          const actualBase = compareCollated(a, b, collation, 1);
          if (expectedBase !== actualBase) {
            mismatches.push(`base ${JSON.stringify(a)} vs ${JSON.stringify(b)}: ICU ${expectedBase}, key ${actualBase}`);
          }
        }
      }
      expect(mismatches.slice(0, 20)).toEqual([]);
    });
  }

  /**
   * Random strings over letters the languages treat differently, case,
   * digits, punctuation, other scripts and compatibility forms. Set
   * COLLATION_RANDOM_WORDS (default 600) for a longer run, COLLATION_ALPHABET
   * to try other characters.
   */
  const ALPHABETS = process.env.COLLATION_ALPHABET
    ? [process.env.COLLATION_ALPHABET]
    : [
        "aAbBcCdDeEfghHiIlLnNoOsStTuUyYzZäÄöÖüÜßåÅæÆøØąćęłńóśźżñÑéÉèêëàâçîïôùûœ0129 -_.,'&/()",
        "aAeEoOtTzZ0159 .,;:!?\"'«»-–—_/\\@#%&*+<=>|~$€£¥§¶©®™°αβΓδЖжЯяשאبت一中āǎčďěğīķļňřšťūůžŁŒẞþÞðÐđŋıİ",
        "aAfFiIoO12ﬁﬀ²₂½Ａａ①ⓐⒶℌªºᵃᴬₐ…‐‑‒ '’‘\"“”„()[]{}·•﹐ǅǆĳĲŉſæÆ",
      ];
  const RANDOM_WORDS = Number(process.env.COLLATION_RANDOM_WORDS ?? 600);

  function randomWords(alphabet: string[], seed: number, count: number): string[] {
    let state = seed;
    const next = () => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      return state / 4294967296;
    };
    const words: string[] = [];
    for (let i = 0; i < count; i++) {
      const length = 1 + Math.floor(next() * 6);
      let word = "";
      for (let k = 0; k < length; k++) word += alphabet[Math.floor(next() * alphabet.length)];
      words.push(word);
    }
    return words;
  }

  for (const [locale, collation] of LANGUAGES) {
    it(`orders random strings like Intl.Collator("${locale}")`, () => {
      const icu = new Intl.Collator(locale);
      const mismatches: string[] = [];
      ALPHABETS.forEach((alphabet, index) => {
        const words = randomWords(Array.from(alphabet), locale.length * 7919 + 17 + index, RANDOM_WORDS);
        for (let i = 0; i + 1 < words.length; i++) {
          for (const j of [i + 1, (i * 31) % words.length]) {
            const expected = sign(icu.compare(words[i], words[j]));
            const actual = compareCollated(words[i], words[j], collation);
            if (expected !== 0 && expected !== actual) {
              mismatches.push(`${JSON.stringify(words[i])} vs ${JSON.stringify(words[j])}: ICU ${expected}, key ${actual}`);
            }
          }
        }
      });
      expect(mismatches.slice(0, 15)).toEqual([]);
    });
  }

  it("keys compare in SQLite byte order too (UTF-8)", () => {
    const keys = WORDS.map((w) => collationKey(w, "root"));
    const byJs = [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const byUtf8 = [...keys].sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
    expect(byUtf8).toEqual(byJs);
  });

  it("SQLite ORDER BY on the keys gives the language order", () => {
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE t (word TEXT NOT NULL, k TEXT NOT NULL)");
    const insert = db.prepare("INSERT INTO t (word, k) VALUES (?, ?)");
    const words = [...WORDS, ...randomWords(Array.from(ALPHABETS[0]), 99, 300)];
    for (const word of words) insert.run(word, collationKey(word, "sv"));
    const bySqlite = (db.prepare("SELECT word FROM t ORDER BY k, word").all() as Array<{ word: string }>).map((r) => r.word);
    const icu = new Intl.Collator("sv");
    for (let i = 0; i + 1 < bySqlite.length; i++) {
      expect(icu.compare(bySqlite[i], bySqlite[i + 1])).toBeLessThanOrEqual(0);
    }
    db.close();
  });

  it("maps language tags to collations", () => {
    expect(resolveCollation("de-DE")).toBe("root");
    expect(resolveCollation("de-u-co-phonebk")).toBe("de-phonebook");
    expect(resolveCollation("nb")).toBe("nb");
    expect(resolveCollation("da-DK")).toBe("da");
    expect(resolveCollation("sv")).toBe("sv");
    expect(resolveCollation("pl")).toBe("pl");
    expect(resolveCollation("es-MX")).toBe("es");
    expect(resolveCollation(undefined)).toBe("root");
  });
});
