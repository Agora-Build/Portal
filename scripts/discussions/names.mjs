// Names in discussion rooms (docs/design.md §3.17). Lengths are in Unicode code points.
const NAME_MAX = 40;
// Controls, format characters (direction marks, zero-width spaces, the byte order mark and the rest), lone surrogates,
// line and paragraph separators, and private use. U+200C, U+200D and the emoji tags stay: emoji and some scripts need
// them.
const REMOVED = /(?![\u200C\u200D\u{E0020}-\u{E007F}])[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Co}]/gu;
// What stays but shows nothing by itself.
const INVISIBLE = /^[\u200C\u200D\u{E0020}-\u{E007F} ]*$/u;
const graphemes = new Intl.Segmenter("und", { granularity: "grapheme" });

// NFC again after removing: what was apart may now compose.
const tidy = (input) => input.normalize("NFC").replace(REMOVED, "").normalize("NFC").trim().replace(/\s+/g, " ");

// The name loses whole grapheme clusters from its end until it has at most `max` code points, so an emoji or a flag is
// never cut in two.
function shorten(name, max) {
  const clusters = Array.from(graphemes.segment(name), ({ segment }) => segment);
  while ([...clusters.join("")].length > max) clusters.pop();
  return clusters.join("").trimEnd();
}

// A name is cleaned rather than refused; null when nothing usable is left or it is too long.
export function cleanName(input) {
  if (typeof input !== "string") return null;
  const name = tidy(input);
  return !INVISIBLE.test(name) && [...name].length <= NAME_MAX ? name : null;
}

// An account's name in its rooms: cleaned the same way, and shortened rather than refused when it is too long; null when
// nothing usable is left.
export function fitName(input) {
  if (typeof input !== "string") return null;
  const name = shorten(tidy(input), NAME_MAX);
  return INVISIBLE.test(name) ? null : name;
}

// "Tom", "Tom 2", "Tom 3". To make room for the number the name is shortened; a name that is one long cluster gives way
// to the number alone.
export function uniqueName(name, taken) {
  let candidate = name;
  for (let n = 2; taken.includes(candidate); n++) {
    const suffix = " " + n;
    candidate = (shorten(name, NAME_MAX - suffix.length) + suffix).trimStart();
  }
  return candidate;
}
