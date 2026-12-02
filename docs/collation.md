# Collation keys

MindooDB sorts text in views by language rules. In memory this is done with
`Intl.Collator`. Sorting in SQLite (summary rows, views with a million
documents) cannot call `Intl.Collator`, so MindooDB computes a **collation
key** per value: a string whose plain binary order equals the language order
of the original text.

```ts
import { collationKey, compareCollated, resolveCollation } from "mindoodb";

const collation = resolveCollation("de-DE"); // "root"
collationKey("Müller", collation);       // full key: letters, accents, case
collationKey("Müller", collation, 1);    // letters only ("Muller" = "müller")
compareCollated("Äpfel", "Apfel", "root"); // 1
```

The key is computed in JavaScript with the same code on every platform, so a
key written on an iPhone compares the same way as one written in Node.js or a
browser. It does not depend on the ICU version of the device.

## Levels

| Strength | Compares | Matches `Intl.Collator` option |
|---|---|---|
| 1 | letters only | `sensitivity: "base"` |
| 2 | letters, then accents | `sensitivity: "accent"` |
| 3 (default) | letters, then accents, then case and letter forms | default |

A key at strength 3 starts with the strength 1 key, so a range query on the
letters (`k >= prefix AND k < prefix + "￿"`) works on the full key too.

## Collations

| Name | Used for | Rules |
|---|---|---|
| `root` | en, de, fr, it, nl, pt and every other language | CLDR root order (DIN 5007 variant 1 for German: ä = a) |
| `de-phonebook` | `de-u-co-phonebk` | DIN 5007 variant 2: ä = ae, ö = oe, ü = ue |
| `nb` | nb, no, nn | æ ø å after z |
| `da` | da | æ ø å after z, uppercase first |
| `sv` | sv | å ä ö after z |
| `fi` | fi | å ä ö after z, þ after z |
| `pl` | pl | ą ć ę ł ń ó ś ź ż as letters of their own |
| `es` | es | ñ after n |

`resolveCollation(locale)` maps a BCP 47 language tag to one of these names.

## Encoding

Each level is a sequence of 16-bit code units in the range `0x0100–0x40FF`,
levels are separated by `U+0001`. All units lie below the surrogate range, so
the UTF-16 order (JavaScript `<`) and the UTF-8 byte order (SQLite `BINARY`)
agree. Trailing lowest weights are removed: lowercase text without accents has
empty accent and case levels. A Latin letter takes about 4 bytes in UTF-8.

## Accuracy

The tests compare the order of keys with `Intl.Collator` for every language
above: a word list (German, Romance, Nordic, Polish, digits, punctuation,
other scripts) and random strings over three alphabets (language letters,
punctuation and symbols, compatibility forms such as `ﬁ`, `Ａ`, `ª`, `₂`). Set
`COLLATION_RANDOM_WORDS=60000` for a long run.

Known differences:

- Letters of other scripts (Greek, Cyrillic, Hebrew, CJK …) sort by code
  point after Latin, not by their own alphabet rules.
- Rare Latin letters without a decomposition (`ꝺ`, `ƀ`, `ɓ` …) sort after z
  instead of next to their base letter.
- Strings that are equal on all three levels compare equal (no identical
  level); add a tie-breaker column such as the document id.

## Speed

About 1 µs per key for short ASCII-heavy text (Node.js 22, Apple M-series),
about 1.3 µs with a tailored collation.
