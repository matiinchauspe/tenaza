/** Letters NFKD does not split into a base letter plus an accent. */
const FOLD: Record<string, string> = {
  ß: "ss",
  æ: "ae",
  ø: "o",
  œ: "oe",
  ł: "l",
  đ: "d",
  ð: "d",
  þ: "th",
  ħ: "h",
  ı: "i",
};

/**
 * Turns a title into a URL slug like `hello-world`: lowercase ASCII letters
 * and digits joined by single dashes, with accents folded away. A title with
 * no Latin letter or digit (`""`, `"---"`, `"東京"`) gives `""`, so a caller
 * that needs a non-empty slug must handle that case itself.
 */
export function slugify(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/['\u2018\u2019\p{Cf}]/gu, "")
    .replace(/[ßæøœłđðþħı]/g, (letter) => FOLD[letter] ?? letter)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
