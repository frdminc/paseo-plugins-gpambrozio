/** Drop script-issued reference lines while preserving the surrounding prose. */
export function stripRefLines(text: string): string {
  return text.replace(/^Ref:[^\S\r\n\u2028\u2029]+[A-Z0-9_]+-[0-9a-z]+[^\S\r\n\u2028\u2029]*(?:\r\n|[\r\n\u2028\u2029]|$)/gm, "");
}
