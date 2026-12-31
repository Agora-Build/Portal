// Names in discussion rooms (docs/design.md §3.17). Lengths are in Unicode code points.
const NAME_MAX = 40;
// Controls, direction marks and overrides, zero-width spaces, the byte order mark, line and paragraph separators, and
// private use. U+200C, U+200D and the emoji tags stay: emoji and some scripts need them.
const REMOVED = /[\p{Cc}\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069\u200B\u2060\uFEFF\p{Zl}\p{Zp}\p{Co}]/gu;

// A name is cleaned rather than refused; null when nothing usable is left or it is too long.
export function cleanName(input) {
  if (typeof input !== "string") return null;
  const name = input.normalize("NFC").replace(REMOVED, "").trim().replace(/\s+/g, " ");
  const length = [...name].length;
  return length >= 1 && length <= NAME_MAX ? name : null;
}

// "Tom", "Tom 2", "Tom 3"; the name is shortened to make room for the number.
export function uniqueName(name, taken) {
  let candidate = name;
  for (let n = 2; taken.includes(candidate); n++) {
    const suffix = " " + n;
    candidate = [...name].slice(0, NAME_MAX - suffix.length).join("").trimEnd() + suffix;
  }
  return candidate;
}
