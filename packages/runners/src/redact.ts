/** A tool or encoder wraps base64 at 64 or 76 columns, so only a longer form can come out with line breaks inside it. */
const WRAP_MIN = 65;

/**
 * Removes each of `needles` that the text holds with line breaks inside it. The text is searched with its breaks
 * taken out; a find is mapped back to the text, so the breaks between its characters go with it.
 */
function removeWrapped(text: string, needles: string[], mask: string): string {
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
    if (from >= end) result += text.slice(end, from) + mask;
    end = to;
  }
  return result + text.slice(end);
}

/**
 * Replaces every secret value, plain and in its URL- and base64-encoded forms, with `mask`. A value with CRLF line
 * ends is also searched with LF ones (logs are read by lines and joined with LF), and a long base64 form is also found
 * with line breaks inside it. Values shorter than 4 characters are skipped: they would mangle ordinary text.
 */
export function redactor(values: string[], mask = "[secret]"): (text: string) => string {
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
    for (const needle of exact) result = result.split(needle).join(mask);
    return removeWrapped(result, wrapped, mask);
  };
}

/** Query parameter names whose values are hidden (TB-053 criterion 30). */
const SENSITIVE = /token|key|secret|password|auth|session|code|sig|signature|pass|pwd|credential|jwt/i;
/** A URL inside a text: a scheme, "://" and everything up to white space, a quote or an angle bracket. */
const URLS = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi;

const decoded = (name: string) => {
  try {
    return decodeURIComponent(name.replaceAll("+", " "));
  } catch {
    return name;
  }
};

/** `a=b&c=d` with each value whose name is sensitive replaced by `mask`. */
const maskPairs = (pairs: string, mask: string) =>
  pairs
    .split("&")
    .map((part) => {
      const equals = part.indexOf("=");
      return equals !== -1 && SENSITIVE.test(decoded(part.slice(0, equals))) ? part.slice(0, equals + 1) + mask : part;
    })
    .join("&");

/** One URL's query and fragment: each name=value pair whose name is sensitive keeps its name and gets `mask`; the rest stays as written. */
function maskQuery(url: string, mask: string): string {
  const hash = url.indexOf("#");
  const end = hash === -1 ? url.length : hash;
  const start = url.indexOf("?");
  const fragment = hash === -1 ? "" : "#" + maskPairs(url.slice(hash + 1), mask);
  if (start === -1 || start > end) return url.slice(0, end) + fragment;
  return url.slice(0, start + 1) + maskPairs(url.slice(start + 1, end), mask) + fragment;
}

/**
 * Hides the values of query and fragment parameters named like token, key, secret, password, auth, session, code, sig,
 * signature, pass, pwd, credential or jwt (any case, also percent-encoded names) in every URL of `text`; a text without
 * a URL is returned as is. Nothing else is rewritten.
 */
export function redactQuery(text: string, mask = "[redacted]"): string {
  return text.replace(URLS, (url) => maskQuery(url, mask));
}
