/** A tool or encoder wraps base64 at 64 or 76 columns, so only a longer form can come out with line breaks inside it. */
const WRAP_MIN = 65;

/**
 * Removes each of `needles` that the text holds with line breaks inside it. The text is searched with its breaks
 * taken out; a find is mapped back to the text, so the breaks between its characters go with it.
 */
function removeWrapped(text: string, needles: string[]): string {
  if (!needles.length || !text.includes("\n")) return text;
  const lines = text.split("\n");
  const flat = lines.join("");
  const flatStart: number[] = [];
  const textStart: number[] = [];
  let f = 0;
  let t = 0;
  for (const line of lines) {
    flatStart.push(f);
    textStart.push(t);
    f += line.length;
    t += line.length + 1;
  }
  const textAt = (index: number) => {
    let low = 0;
    let high = lines.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (flatStart[mid]! <= index) low = mid;
      else high = mid - 1;
    }
    return textStart[low]! + index - flatStart[low]!;
  };
  const ranges: Array<[number, number]> = [];
  for (const needle of needles)
    for (let at = flat.indexOf(needle); at !== -1; at = flat.indexOf(needle, at + needle.length)) ranges.push([textAt(at), textAt(at + needle.length - 1) + 1]);
  ranges.sort((a, b) => a[0] - b[0]);
  let result = "";
  let end = 0;
  for (const [from, to] of ranges) {
    if (to <= end) continue;
    if (from >= end) result += text.slice(end, from) + "[secret]";
    end = to;
  }
  return result + text.slice(end);
}

/**
 * Replaces every secret value, plain and in its URL- and base64-encoded forms, with `[secret]`. A value with CRLF line
 * ends is also searched with LF ones (logs are read by lines and joined with LF), and a long base64 form is also found
 * with line breaks inside it. Values shorter than 4 characters are skipped: they would mangle ordinary text.
 */
export function redactor(values: string[]): (text: string) => string {
  const needles = new Set<string>();
  const long = new Set<string>();
  for (const original of values) {
    for (const value of new Set([original, original.replace(/\r\n?/g, "\n")])) {
      if (value.length < 4) continue;
      needles.add(value);
      needles.add(encodeURIComponent(value));
      for (const encoded of [Buffer.from(value).toString("base64"), Buffer.from(value).toString("base64url")]) {
        needles.add(encoded);
        if (encoded.length >= WRAP_MIN) long.add(encoded);
      }
    }
  }
  const exact = [...needles].sort((a, b) => b.length - a.length);
  if (!exact.length) return (text) => text;
  const wrapped = [...long].sort((a, b) => b.length - a.length);
  return (text) => {
    let result = text;
    for (const needle of exact) result = result.split(needle).join("[secret]");
    return removeWrapped(result, wrapped);
  };
}
