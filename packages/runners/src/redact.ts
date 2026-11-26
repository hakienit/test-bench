/** A tool or encoder wraps base64 at 64 or 76 columns, so only a longer form can come out with line breaks inside it. */
const WRAP_MIN = 65;
/** Characters of one pattern's source: well under the engine's limit, which a 64 KB secret's forms together pass. */
const PATTERN_MAX = 64 * 1024;
/** Needles up to this length go in a pattern; longer ones are searched with indexOf. */
const SHORT_MAX = 256;

/**
 * Removes each of `needles` that the text holds with line breaks inside it. The text is searched with its breaks
 * taken out; a find is mapped back to the text, so the breaks between its characters go with it. The breaks' places
 * are kept in a typed array, outside the heap: a text of millions of short lines costs four bytes a line.
 */
function removeWrapped(text: string, needles: string[], mask: string): string {
  if (!needles.length || !text.includes("\n")) return text;
  let count = 0;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) count++;
  // For each break, the index in the flat text of the character after it.
  const breaks = new Uint32Array(count);
  for (let at = text.indexOf("\n"), index = 0; at !== -1; at = text.indexOf("\n", at + 1), index++) breaks[index] = at - index;
  const flat = text.replaceAll("\n", "");
  const textAt = (index: number) => {
    let low = 0;
    let high = count;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (breaks[mid]! <= index) low = mid + 1;
      else high = mid;
    }
    return index + low;
  };
  const ranges: Array<[number, number]> = [];
  for (const needle of needles)
    for (let at = flat.indexOf(needle); at !== -1; at = flat.indexOf(needle, at + needle.length)) ranges.push([textAt(at), textAt(at + needle.length - 1) + 1]);
  return maskRanges(text, ranges, mask);
}

/** The text with each range replaced by `mask`; overlapping ranges become one mask, so no part of either is left. */
function maskRanges(text: string, ranges: Array<[number, number]>, mask: string): string {
  if (!ranges.length) return text;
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
 * Replaces every secret value, plain, JSON-escaped (once and twice) and in its URL-, form- and base64-encoded forms, with
 * `mask`. A value with CRLF line ends is also searched with LF ones (logs are read by lines and joined with LF), and a
 * long base64 form is also found with line breaks inside it. Values shorter than 4 characters are skipped: they would
 * mangle ordinary text. Every place any needle matches is found, the longest needle at each place, and overlapping
 * finds become one mask: an escaped form is replaced whole, and no part of a value is left beside another (TB-069).
 */
export function redactor(values: string[], mask = "[secret]"): (text: string) => string {
  const needles = new Set<string>();
  const long = new Set<string>();
  for (const original of values) {
    for (const value of new Set([original, original.replace(/\r\n?/g, "\n")])) {
      if (value.length < 4) continue;
      needles.add(value);
      // A value with a quote, a backslash or a control character inside a trace line or a quoted message (TB-069).
      const escaped = JSON.stringify(value).slice(1, -1);
      needles.add(escaped);
      needles.add(JSON.stringify(escaped).slice(1, -1));
      needles.add(encodeURIComponent(value));
      // A form body (a trace's request): `+` for a space, and !'()~ escaped too.
      needles.add(new URLSearchParams([["", value]]).toString().slice(1));
      const bytes = Buffer.from(value);
      for (const encoding of ["base64", "base64url"] as const) {
        const encoded = bytes.toString(encoding);
        needles.add(encoded);
        if (encoded.length >= WRAP_MIN) long.add(encoded);
        // Inside a longer encoded text (`Basic base64(user:value)`) the value starts at one of three byte offsets: the
        // groups that hold only its bytes, without the first group when shifted and without a last partial one.
        for (let shift = 0; shift < 3; shift++) {
          const shifted = Buffer.concat([Buffer.alloc(shift), bytes]);
          const core = shifted.toString(encoding).slice(shift ? 4 : 0, 4 * Math.floor(shifted.length / 3));
          if (core.length < 8) continue;
          needles.add(core);
          if (core.length >= WRAP_MIN) long.add(core);
        }
      }
    }
  }
  const exact = [...needles].sort((a, b) => b.length - a.length);
  if (!exact.length) return (text) => text;
  // Short needles: one pattern per 64 KB of source, a lookahead so a match starts at every place one does (two values
  // that overlap are both found). Long ones are searched one by one: in one pattern, needles that share a long start
  // would each be tried at every place the start matches.
  const patterns: RegExp[] = [];
  const longNeedles = exact.filter((needle) => needle.length > SHORT_MAX);
  let group: string[] = [];
  let size = 0;
  const close = () => {
    if (group.length) patterns.push(new RegExp(`(?=(${group.join("|")}))`, "g"));
    [group, size] = [[], 0];
  };
  for (const needle of exact.filter((item) => item.length <= SHORT_MAX)) {
    const source = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (size + source.length > PATTERN_MAX) close();
    group.push(source);
    size += source.length + 1;
  }
  close();
  const wrapped = [...long].sort((a, b) => b.length - a.length);
  return (text) => {
    const ranges: Array<[number, number]> = [];
    for (const pattern of patterns) for (const match of text.matchAll(pattern)) ranges.push([match.index, match.index + match[1]!.length]);
    for (const needle of longNeedles) for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) ranges.push([at, at + needle.length]);
    return removeWrapped(maskRanges(text, ranges, mask), wrapped, mask);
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
