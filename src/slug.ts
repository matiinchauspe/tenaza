/** Turns a title into a URL slug like `hello-world`. */
export function slugify(title: string): string {
  return title.toLowerCase().replace(/ /g, "-");
}
