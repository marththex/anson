/**
 * The first `max` UTF-16 units of `text`, never ending in the middle of a surrogate pair: a lone
 * surrogate becomes `\ud83d` in JSON, which a strict server can refuse (design 7.5).
 */
export function cutUnits(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max);
  const before = text.charCodeAt(end - 1);
  const at = text.charCodeAt(end);
  if (end > 0 && before >= 0xd800 && before <= 0xdbff && at >= 0xdc00 && at <= 0xdfff) end--;
  return text.slice(0, end);
}
