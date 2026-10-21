/**
 * Replaces every secret value, plain and in its URL- and base64-encoded forms, with `[secret]`.
 * Values shorter than 4 characters are skipped: they would mangle ordinary text.
 */
export function redactor(values: string[]): (text: string) => string {
  const needles = [
    ...new Set(
      values
        .filter((value) => value.length >= 4)
        .flatMap((value) => [
          value,
          encodeURIComponent(value),
          Buffer.from(value).toString("base64"),
          Buffer.from(value).toString("base64url"),
        ]),
    ),
  ].sort((a, b) => b.length - a.length);
  if (!needles.length) return (text) => text;
  return (text) => {
    let result = text;
    for (const needle of needles) result = result.split(needle).join("[secret]");
    return result;
  };
}
