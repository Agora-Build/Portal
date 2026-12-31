// Names in discussion rooms (docs/design.md §3.17). Lengths are in Unicode code points.
const NAME_MAX = 40;
// Controls, format characters (direction marks, zero-width spaces, the byte order mark and the rest), lone surrogates,
// line and paragraph separators, and private use. U+200C, U+200D and the emoji tags stay: emoji and some scripts need
// them.
const REMOVED = /(?![\u200C\u200D\u{E0020}-\u{E007F}])[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Co}]/gu;
// What stays but shows nothing by itself.
const INVISIBLE = /^[\u200C\u200D\u{E0020}-\u{E007F} ]*$/u;

// A name is cleaned rather than refused; null when nothing usable is left or it is too long.
export function cleanName(input) {
  if (typeof input !== "string") return null;
  // NFC again after removing: what was apart may now compose.
  const name = input.normalize("NFC").replace(REMOVED, "").normalize("NFC").trim().replace(/\s+/g, " ");
  return !INVISIBLE.test(name) && [...name].length <= NAME_MAX ? name : null;
}

const graphemes = new Intl.Segmenter("und", { granularity: "grapheme" });

// "Tom", "Tom 2", "Tom 3". To make room for the number the name loses whole grapheme clusters from its end, so an emoji
// or a flag is never cut in two; a name that is one long cluster gives way to the number alone.
export function uniqueName(name, taken) {
  let candidate = name;
  for (let n = 2; taken.includes(candidate); n++) {
    const suffix = " " + n;
    const clusters = Array.from(graphemes.segment(name), ({ segment }) => segment);
    while ([...clusters.join("")].length > NAME_MAX - suffix.length) clusters.pop();
    candidate = (clusters.join("").trimEnd() + suffix).trimStart();
  }
  return candidate;
}
