// Requirement candidates from a requirements document (TB-058, ADR 0039). Pure, no Node imports: the sandboxed
// import worker turns document bytes into blocks with these helpers, and the server builds and checks candidates
// from the worker's JSON only (it never parses document bytes).

/** Longest requirement text a candidate may carry (characters). */
export const DOCUMENT_TEXT_MAX = 100_000;
const KEY_MAX = 60;
const TITLE_MAX = 300;
// The requirement key rule of core's requirementFields.
const KEY_RULE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
// An ID the text carries itself: FR-012, REQ-3.4.
const OWN_KEY = /^[A-Z][A-Z0-9]{1,9}-\d+(?:\.\d+)*\b/;
// Letter prefixes of standards and algorithms a text names (SHA-256, UTF-8, ISO-27001): never an own ID.
const STANDARDS = new Set(["SHA", "UTF", "ISO", "IEC", "RFC", "AES", "TLS", "HTTP", "CVE", "MD"]);
// A list marker or emphasis before such an ID ("- FR-1", "**FR-1**"), and what separates the ID from its text.
const LEAD = /^(?:[-*+•]\s+|\d{1,3}[.)]\s+)?(?:\*\*|__|[*_`[])?/u;
const AFTER_KEY = /^[\s*_`\]):.–—-]+/u;
// A heading's own number: "3.2.1 Lockout", "1. Introduction".
const NUMBERED = /^(\d{1,3}(?:\.\d{1,3}){0,5})\.?\s+(\S[\s\S]*)$/;

/** Removes C0 and C1 control characters (tab and line feed stay) and normalises line ends. */
export function cleanText(value) {
  return String(value)
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "");
}

export function decodeXml(value) {
  return value.replace(/&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|(lt|gt|amp|quot|apos));/g, (_, dec, hex, name) => {
    if (name) return { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" }[name];
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}

/** An attribute of a tag's attribute text, with or without a namespace prefix (`w:val`, `val`). */
export function xmlAttr(attributes, name) {
  const match = new RegExp(`(?:^|\\s)(?:[\\w.-]+:)?${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attributes);
  return match ? decodeXml(match[1] ?? match[2]) : null;
}

// OOXML on/off value: absent or anything but 0/false/off means on.
function on(value) {
  return value === null || !/^(?:0|false|off)$/i.test(value);
}

function elementValue(xml, local) {
  const match = new RegExp(`<(?:[\\w.-]+:)?${local}\\b((?:[^>"']|"[^"]*"|'[^']*')*)>`).exec(xml);
  return match ? xmlAttr(match[1], "val") : null;
}

function vanishOf(xml) {
  const match = /<(?:[\w.-]+:)?vanish\b((?:[^>"']|"[^"]*"|'[^']*')*)>/.exec(xml);
  return match ? on(xmlAttr(match[1], "val")) : null;
}

// A w:outlineLvl value: 0-8 is heading level 1-9, 9 is body text (0), anything else is ignored (null).
function outlineLevel(value) {
  return /^[0-8]$/.test(value ?? "") ? Number(value) + 1 : value === "9" ? 0 : null;
}

// Heading level and hidden flag per style, following basedOn; the document default of hidden text.
function docxStyles(xml) {
  const styles = new Map();
  let defaultParagraph = null;
  for (const match of xml.matchAll(/<(?:[\w.-]+:)?style\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/(?:[\w.-]+:)?style>/g)) {
    const id = xmlAttr(match[1], "styleId");
    if (id === null) continue;
    const heading = /^heading\s*([1-9])$/i.exec(elementValue(match[2], "name") ?? "");
    styles.set(id, {
      basedOn: elementValue(match[2], "basedOn"),
      // Body text (0) is a value, so it stops the basedOn chain: a TOC style based on Heading 1 is no heading.
      level: heading ? Number(heading[1]) : outlineLevel(elementValue(match[2], "outlineLvl")),
      vanish: vanishOf(match[2]),
    });
    if (xmlAttr(match[1], "type") === "paragraph" && xmlAttr(match[1], "default") !== null && on(xmlAttr(match[1], "default")))
      defaultParagraph = id;
  }
  const defaults = /<(?:[\w.-]+:)?rPrDefault\b[\s\S]*?<\/(?:[\w.-]+:)?rPrDefault>/.exec(xml)?.[0] ?? "";
  const resolve = (id, field) => {
    const seen = new Set();
    for (let style = styles.get(id); style && !seen.has(style); style = styles.get(style.basedOn)) {
      seen.add(style);
      if (style[field] !== null) return style[field];
    }
    return null;
  };
  return {
    level: (id) => (styles.has(id) ? resolve(id, "level") || null : Number(/^heading\s*([1-9])$/i.exec(id ?? "")?.[1] ?? 0) || null),
    vanish: (id) => resolve(id, "vanish"),
    defaultParagraph,
    defaultVanish: vanishOf(defaults) ?? false,
  };
}

// Parts whose text Word does not show as body text: drawings and their text boxes (counted as images), the
// fallback copy of alternate content, field codes and the old properties of tracked changes.
const SKIP = new Set(["drawing", "pict", "object", "Fallback", "instrText", "rPrChange", "pPrChange"]);
const IMAGES = new Set(["drawing", "pict", "object"]);

/**
 * Visible paragraphs of `word/document.xml` as blocks, with heading levels from `w:outlineLvl` or a "heading N"
 * style. Hidden runs (`w:vanish`, directly or by style) and tracked deletions are dropped and counted; table rows
 * become one line with cells joined by " | ". Comments, headers and footers are other parts and never read here.
 */
export function docxBlocks(documentXml, stylesXml = "") {
  const styles = docxStyles(stylesXml);
  const xml = documentXml
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;"));
  const blocks = [];
  let hiddenRuns = 0;
  let images = 0;
  let skip = 0;
  let deleted = 0;
  let inParagraphProperties = 0;
  let inRunProperties = false;
  let inText = false;
  let paragraph = null;
  let run = null;
  let rowDepth = 0;
  let cellDepth = 0;
  let row = null;
  let cell = null;
  const hidden = () =>
    run.vanish ?? styles.vanish(run.style) ?? styles.vanish(paragraph?.style ?? styles.defaultParagraph) ?? styles.defaultVanish;
  for (const token of xml.matchAll(/<(\/?)(?:[\w.-]+:)?([\w.-]+)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|([^<]+)/g)) {
    const [, closing, name, attributes, selfClosing, content] = token;
    if (content !== undefined) {
      if (inText && run && !skip) run.parts.push(decodeXml(content));
      continue;
    }
    if (SKIP.has(name)) {
      if (!closing && !skip && IMAGES.has(name)) images += 1;
      if (!selfClosing) skip += closing ? -1 : 1;
      continue;
    }
    if (skip) continue;
    if (closing) {
      if (name === "t" || name === "delText") inText = false;
      else if (name === "rPr") inRunProperties = false;
      else if (name === "pPr") inParagraphProperties -= 1;
      else if (name === "del" || name === "moveFrom") deleted -= 1;
      else if (name === "r" && run) {
        const text = run.parts.join("");
        if (text && (deleted > 0 || hidden())) hiddenRuns += 1;
        else if (text && paragraph) paragraph.parts.push(text);
        run = null;
      } else if (name === "p" && paragraph) {
        const text = cleanText(paragraph.parts.join("")).trim();
        if (text && cellDepth > 0 && cell) cell.push(text);
        else if (text) {
          const level = paragraph.outline !== null ? paragraph.outline || null : styles.level(paragraph.style ?? styles.defaultParagraph);
          blocks.push({ text, level, page: null });
        }
        paragraph = null;
      } else if (name === "tc") {
        if (cellDepth === 1 && row && cell) row.push(cell.join(" "));
        cellDepth -= 1;
      } else if (name === "tr") {
        if (rowDepth === 1 && row?.some(Boolean)) blocks.push({ text: row.join(" | "), level: null, page: null });
        rowDepth -= 1;
      }
      continue;
    }
    if (name === "vanish" && inRunProperties) run.vanish = on(xmlAttr(attributes, "val"));
    else if (name === "rStyle" && inRunProperties) run.style = xmlAttr(attributes, "val");
    else if (name === "pStyle" && inParagraphProperties && paragraph) paragraph.style = xmlAttr(attributes, "val");
    else if (name === "outlineLvl" && inParagraphProperties && paragraph) paragraph.outline = outlineLevel(xmlAttr(attributes, "val"));
    else if ((name === "tab" || name === "br" || name === "cr") && run && !inRunProperties) run.parts.push(name === "tab" ? "\t" : "\n");
    if (selfClosing) continue;
    // Deleted text sits in w:delText inside w:del; its run is dropped and counted like a hidden one.
    if (name === "t" || (name === "delText" && deleted > 0)) inText = true;
    else if (name === "rPr" && run) inRunProperties = true;
    else if (name === "pPr") inParagraphProperties += 1;
    else if (name === "del" || name === "moveFrom") deleted += 1;
    else if (name === "r") run = { parts: [], vanish: null, style: null };
    else if (name === "p") paragraph = { parts: [], style: null, outline: null };
    else if (name === "tc") {
      cellDepth += 1;
      if (cellDepth === 1) cell = [];
    } else if (name === "tr") {
      rowDepth += 1;
      if (rowDepth === 1) row = [];
    }
  }
  return { blocks, hiddenRuns, images };
}

/**
 * Lines of a Markdown file as blocks: ATX and setext headings carry their level; fenced code stays text; front
 * matter, fence markers and thematic breaks are dropped. HTML comments are hidden text: dropped and counted.
 */
export function markdownBlocks(source) {
  let hiddenRuns = 0;
  const text = cleanText(source).replace(/<!--[\s\S]*?(?:-->|$)/g, () => {
    hiddenRuns += 1;
    return "";
  });
  const images = (text.match(/!\[[^\]\n]*\]\s*[([]/g) ?? []).length + (text.match(/<img\b/gi) ?? []).length;
  const lines = text.split("\n");
  let start = 0;
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
    if (end > 0) start = end + 1;
  }
  const blocks = [];
  let fence = null;
  let paragraphLine = false;
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index];
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      else if (line.trim()) blocks.push({ text: line.trim(), level: null, page: null });
      paragraphLine = false;
      continue;
    }
    if (marker) {
      fence = marker[1];
      paragraphLine = false;
      continue;
    }
    const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/.exec(line);
    const underline = /^ {0,3}(=+|-+)[ \t]*$/.exec(line);
    if (heading) blocks.push({ text: (heading[2] ?? "").trim(), level: heading[1].length, page: null });
    else if (underline && paragraphLine) blocks.at(-1).level = underline[1][0] === "=" ? 1 : 2;
    else if (line.trim() && !/^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line)) {
      blocks.push({ text: line.trim(), level: null, page: null });
      paragraphLine = true;
      continue;
    }
    paragraphLine = false;
  }
  return { blocks, hiddenRuns, images };
}

/** Level of a PDF line that reads as a numbered heading ("3.2.1 Lockout"), else null. A heuristic: PDFs carry no styles. */
export function pdfHeadingLevel(line) {
  const text = line.trim();
  if (text.length > 120 || /[.;:,]$/.test(text) || /(?:\.\s?){4,}|…/.test(text)) return null;
  const match = /^(\d{1,3}(?:\.\d{1,3}){0,5})\.?\s+\p{Lu}/u.exec(text);
  return match ? match[1].split(".").length : null;
}

/** The format a document's file name names, or null. The worker checks the bytes again. */
export function documentFormat(name) {
  const extension = /\.([A-Za-z]+)$/.exec(String(name))?.[1].toLowerCase();
  return { pdf: "pdf", docx: "docx", md: "md", markdown: "md", xlsx: "xlsx" }[extension] ?? null;
}

/**
 * Key prefix from a file name: its words of letters and digits, upper case, joined whole while the total stays within 10;
 * "REQ" when none is left or the first word alone is longer (TB-067). Leading digits and signs are skipped, so the prefix
 * starts with a letter as a case key stem needs ("2026-plan.docx" gives PLAN).
 */
export function defaultPrefix(name) {
  const base = String(name).replace(/\.[^.]*$/, "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[đĐ]/g, "D");
  let prefix = "";
  for (const word of base.toUpperCase().replace(/^[^A-Z]+/, "").match(/[A-Z0-9]+/g) ?? []) {
    if (prefix.length + word.length > 10) break;
    prefix += word;
  }
  return prefix || "REQ";
}

function oneLine(text) {
  const line = text.split("\n").map((part) => part.replace(/\s+/g, " ").trim()).find(Boolean) ?? "";
  return line.slice(0, TITLE_MAX).trim();
}

function ownKey(text) {
  const rest = text.replace(LEAD, "");
  const match = OWN_KEY.exec(rest);
  if (match && STANDARDS.has(/^[A-Z]+/.exec(match[0])[0])) return null;
  return match ? { key: match[0], rest: rest.slice(match[0].length).replace(AFTER_KEY, "") } : null;
}

function anchorOf(format, section, page, path) {
  if (format === "md") return path.filter(Boolean).join(" > ");
  if (format === "pdf" && page) return section ? `§${section}, p.${page}` : `p.${page}`;
  return section ? "§" + section : "";
}

function candidate(index, key, ownKey, title, anchor, section, page, text) {
  return { index, key, ownKey, title: title || key, anchor, section, page, text, textLength: text.length, error: null };
}

/**
 * Candidates from PDF, DOCX or MD blocks. A candidate starts at a heading or at a paragraph that begins with its
 * own ID and runs to the next start; a heading without text under it is skipped. Text before the first start is
 * one candidate only when the document has no other (it is usually a title page or a table of contents).
 * Key: the own ID, else `<prefix>-<section number>`, else `<prefix>-<ordinal>`. In a PDF, a heading whose text an
 * earlier heading already had (a running page header) is text.
 */
export function blockCandidates(blocks, format, prefix) {
  // The server runs this on the worker's output, which is untrusted: a level outside 1-9 is body text, so the
  // outline depth stays at most 9 and the counters and keys stay small.
  const levelOf = (block) => (Number.isInteger(block.level) && block.level >= 1 && block.level <= 9 ? block.level : null);
  const top = blocks.reduce((min, block) => Math.min(min, levelOf(block) ?? Infinity), Infinity);
  const headings = new Set();
  const found = [];
  const preamble = [];
  let counters = [];
  // A typed number sets the outline; headings under it continue from its depth ("7.4 Audit" then "7.4.1").
  let shift = 0;
  let path = [];
  let section = null;
  let current = null;
  for (const block of blocks) {
    const text = block.text.trim();
    if (!text) continue;
    let level = levelOf(block);
    if (level !== null && format === "pdf") {
      if (headings.has(text)) level = null;
      else headings.add(text);
    }
    if (level !== null) {
      const depth = Math.max(1, level - top + 1);
      const numbered = NUMBERED.exec(text);
      if (numbered) {
        counters = numbered[1].split(".").map(Number);
        shift = counters.length - depth;
      } else {
        const outline = Math.min(9, Math.max(1, depth + shift));
        counters = counters.slice(0, outline);
        while (counters.length < outline) counters.push(counters.length === outline - 1 ? 0 : 1);
        counters[outline - 1] += 1;
      }
      section = numbered ? numbered[1] : counters.join(".");
      const heading = numbered ? numbered[2] : text;
      path = path.slice(0, depth - 1);
      path[depth - 1] = oneLine(heading);
      const own = ownKey(heading);
      current = { key: own?.key ?? null, title: oneLine(own ? own.rest : heading), section, page: block.page, anchor: anchorOf(format, section, block.page, path), lines: [] };
      found.push(current);
      continue;
    }
    const own = ownKey(text);
    if (own) {
      current = { key: own.key, title: oneLine(own.rest), section, page: block.page, anchor: anchorOf(format, section, block.page, path), lines: [text] };
      found.push(current);
    } else if (current) current.lines.push(text);
    else preamble.push(block);
  }
  let kept = found.filter((item) => item.lines.length);
  if (!kept.length && preamble.length) {
    const first = preamble[0];
    const lines = preamble.map((block) => block.text.trim());
    kept = [{ key: null, title: oneLine(lines[0]), section: null, page: first.page, anchor: anchorOf(format, null, first.page, []), lines }];
  }
  return kept.map((item, index) =>
    candidate(index, item.key ?? `${prefix}-${item.section ?? index + 1}`, item.key !== null, item.title, item.anchor, item.section, item.page ?? null, item.lines.join("\n")),
  );
}

/** Default ID and text columns of a sheet from its header names. */
export function defaultColumns(sheet) {
  const header = sheet.header.map((cell) => String(cell ?? ""));
  const idIndex = header.findIndex((name) => /(?:^|[\W_])(?:id|key|ref|reference)(?:$|[\W_])/i.test(name) || /[a-z](?:ID|Id)$/.test(name));
  const idColumn = idIndex === -1 ? null : idIndex;
  const others = header.map((_, index) => index).filter((index) => index !== idColumn);
  const named = others.filter((index) => /requirement|description|text|statement/i.test(header[index]));
  return { idColumn, textColumns: named.length ? named : others };
}

/**
 * One candidate per data row with text, from the chosen ID and text columns (defaults per sheet when a sheet has
 * none in `columns`). Several text columns join as "Header: value" lines. Anchor "Sheet!row".
 */
export function xlsxCandidates(sheets, columns, prefix) {
  const result = [];
  for (const sheet of sheets) {
    const chosen = columns?.find((item) => item.name === sheet.name) ?? defaultColumns(sheet);
    for (const row of sheet.rows) {
      const parts = chosen.textColumns
        .map((index) => [String(sheet.header[index] ?? "").trim(), String(row.cells[index] ?? "").trim()])
        .filter(([, value]) => value);
      if (!parts.length) continue;
      const text = chosen.textColumns.length > 1 ? parts.map(([name, value]) => (name ? `${name}: ${value}` : value)).join("\n") : parts[0][1];
      const id = chosen.idColumn === null ? "" : String(row.cells[chosen.idColumn] ?? "").trim();
      const index = result.length;
      result.push(candidate(index, id || `${prefix}-${index + 1}`, Boolean(id), oneLine(parts[0][1]), `${sheet.name}!${row.row}`, null, null, text));
    }
  }
  return result;
}

/**
 * Marks each candidate's error: the key rule (60 characters), a key two rows share (both rows), a key the project
 * already has (`taken`), text over DOCUMENT_TEXT_MAX characters.
 */
export function validateCandidates(candidates, taken = []) {
  const counts = new Map();
  for (const item of candidates) counts.set(item.key, (counts.get(item.key) ?? 0) + 1);
  const existing = new Set(taken);
  return candidates.map((item) => ({
    ...item,
    error:
      item.key.length > KEY_MAX || !KEY_RULE.test(item.key)
        ? "invalid-key"
        : counts.get(item.key) > 1
          ? "duplicate"
          : existing.has(item.key)
            ? "taken"
            : item.textLength > DOCUMENT_TEXT_MAX
              ? "text-too-long"
              : null,
  }));
}
