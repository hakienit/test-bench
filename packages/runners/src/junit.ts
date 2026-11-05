import { createHash } from "node:crypto";
import { type CaseResult, parseCtrf } from "./results.ts";

export const MAX_REPORT_BYTES = 20 * 1024 * 1024;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decode(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, entity: string) => {
    if (entity[0] === "#") {
      const code = entity[1]?.toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return code > 31 && code < 0x110000 ? String.fromCodePoint(code) : " ";
    }
    return ENTITIES[entity.toLowerCase()] ?? "";
  });
}

function attributes(tag: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const match of tag.matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/g))
    result[match[1]!] = decode(match[3] ?? match[4] ?? "");
  return result;
}

const CASE_ID = /^([A-Z]{1,8}\d{2}[a-z]?|[A-Z][A-Z0-9]{0,9}(?:-[A-Z0-9]{1,12}){1,2})\b/;

/**
 * JUnit XML (Jest, pytest, Maven, Cypress, ...): one result per <testcase>. No DTDs or entities
 * beyond the five predefined ones are accepted, so the parser cannot be made to fetch or expand.
 */
export function parseJunit(xml: string): CaseResult[] {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error("junit-dtd-not-allowed");
  const results: CaseResult[] = [];
  // Scanned with indexOf, each position read once: a regex retried from every unclosed <testcase> is quadratic.
  let at = 0;
  let closing = -2;
  while ((at = xml.indexOf("<testcase", at)) !== -1) {
    const start = at + "<testcase".length;
    at = start;
    if (/\w/.test(xml[start] ?? "")) continue; // <testcases> and the like are other tags
    const end = xml.indexOf(">", start);
    if (end === -1) break;
    const selfClosing = xml[end - 1] === "/";
    let body = "";
    if (!selfClosing) {
      // Once no </testcase> follows, none follows any later tag either.
      if (closing !== -1 && closing < end) closing = xml.indexOf("</testcase>", end);
      if (closing === -1) continue;
      body = xml.slice(end + 1, closing);
      at = closing + "</testcase>".length;
    } else at = end + 1;
    const attrs = attributes(xml.slice(start, selfClosing ? end - 1 : end));
    const failure = /<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/.exec(body);
    const skipped = /<skipped\b/.test(body);
    const name = (attrs.name ?? "unknown").replace(/\s+/g, " ").trim().slice(0, 240);
    const file = attrs.file ?? attrs.classname ?? null;
    const status = failure ? "failed" : skipped ? "skipped" : "passed";
    const prefix = CASE_ID.exec(name)?.[1];
    results.push({
      caseId:
        prefix ??
        "CASE-" + createHash("sha256").update((file ?? "") + "::" + name).digest("hex").slice(0, 12).toUpperCase(),
      title: name,
      file: file?.slice(0, 500) ?? null,
      status,
      durationMs: Math.max(0, Math.round(Number(attrs.time ?? 0) * 1000) || 0),
      retries: 0,
      flaky: false,
      errorCode: failure ? (failure[1] === "error" ? "test-interrupted" : "assertion-failed") : null,
      message: failure
        ? (attributes(failure[2] ?? "").message ?? decode(failure[3]?.replace(/<!\[CDATA\[|\]\]>/g, "") ?? ""))
            .split("\n")
            .slice(0, 6)
            .join(" ")
            .replace(/[\u0000-\u001f\u007f]/g, " ")
            .slice(0, 500) || null
        : null,
    });
    if (results.length >= 20_000) break;
  }
  return results;
}

/** Reads an uploaded report: CTRF JSON or JUnit XML, detected from its content. */
export function parseResultFile(buffer: Buffer): { format: "ctrf" | "junit"; results: CaseResult[] } {
  if (buffer.length > MAX_REPORT_BYTES) throw new Error("report-too-large");
  const text = new TextDecoder("utf-8", { fatal: false }).decode(buffer).replace(/^﻿/, "");
  if (/^\s*[{[]/.test(text)) return { format: "ctrf", results: parseCtrf(JSON.parse(text)) };
  if (/<testsuites?\b|<testcase\b/.test(text)) return { format: "junit", results: parseJunit(text) };
  throw new Error("report-format-unknown");
}
