// Word version of the formal layout: same sections and tables, charts as data tables, A4, page X of Y.
import { facts } from "./facts.ts";
import { type Block, type FormalCell, type FormalDocument, formalDocument } from "./formal.ts";
import { statusWord } from "./html.ts";
import type { ReportData, ReportKind } from "./model.ts";

const cellText = (value: FormalCell) =>
  typeof value === "object" ? ("status" in value ? (value.word ?? statusWord(value.status)) : `${[...value.strip].filter((c) => c === "P").length} of ${value.strip.length} passed`) : String(value);

export const renderDocx = (kind: ReportKind, data: ReportData): Promise<Buffer> => formalDocx(formalDocument(kind, data, facts(data)));

/** The Word file of any formal document; reports and the conformance report share it. */
export async function formalDocx(doc: FormalDocument): Promise<Buffer> {
  const d = await import("docx");
  const border = { style: d.BorderStyle.SINGLE, size: 4, color: "DCE5ED" };
  const borders = { top: border, bottom: border, left: border, right: border };
  let tables = 0;
  let figures = 0;

  const table = (head: string[], rows: FormalCell[][]) =>
    new d.Table({
      width: { size: 100, type: d.WidthType.PERCENTAGE },
      rows: [
        new d.TableRow({
          tableHeader: true,
          children: head.map((h) => new d.TableCell({ borders, shading: { type: d.ShadingType.CLEAR, fill: "F3F7FA", color: "auto" }, children: [new d.Paragraph({ children: [new d.TextRun({ text: h, bold: true, size: 18, color: "52637A" })] })] })),
        }),
        ...rows.map((row) => new d.TableRow({ cantSplit: true, children: row.map((value) => new d.TableCell({ borders, children: [new d.Paragraph({ children: [new d.TextRun({ text: cellText(value), size: 18 })] })] })) })),
      ],
    });
  const caption = (text: string) => new d.Paragraph({ spacing: { before: 160, after: 60 }, children: [new d.TextRun({ text, bold: true, size: 18, color: "087F83" })] });

  const children: Array<InstanceType<typeof d.Paragraph> | InstanceType<typeof d.Table>> = [];
  const block = (b: Block) => {
    if ("p" in b) children.push(new d.Paragraph({ spacing: { after: 120 }, children: [new d.TextRun({ text: b.p, size: 20 })] }));
    else if ("callout" in b)
      children.push(
        new d.Paragraph({
          border: { left: { style: d.BorderStyle.SINGLE, size: 24, color: "087F83", space: 8 } },
          shading: { type: d.ShadingType.CLEAR, fill: "F3F7FA", color: "auto" },
          spacing: { before: 120, after: 120 },
          children: [new d.TextRun({ text: b.callout.title, bold: true, size: 24 }), new d.TextRun({ text: b.callout.text, size: 20, break: 1 })],
        }),
      );
    else if ("list" in b) b.list.forEach((item, index) => children.push(new d.Paragraph({ children: [new d.TextRun({ text: `${index + 1}. ${item}`, size: 20 })] })));
    else if ("h3" in b) children.push(new d.Paragraph({ heading: d.HeadingLevel.HEADING_3, children: [new d.TextRun({ text: b.h3 })] }));
    else if ("mono" in b) {
      if (b.mono) children.push(new d.Paragraph({ shading: { type: d.ShadingType.CLEAR, fill: "F3F7FA", color: "auto" }, children: [new d.TextRun({ text: b.mono, font: "Consolas", size: 17 })] }));
    } else if ("figure" in b) {
      children.push(caption(`Figure ${++figures} – ${b.figure.caption}`));
      if (b.figure.fallback.rows.length) children.push(table(b.figure.fallback.head, b.figure.fallback.rows));
    } else {
      const t = b.table;
      if (t.caption) children.push(caption(`Table ${++tables} – ${t.caption}`));
      if (!t.rows.length) children.push(new d.Paragraph({ children: [new d.TextRun({ text: t.empty ?? "None.", italics: true, size: 20, color: "52637A" })] }));
      else children.push(table(t.head, t.rows));
    }
  };

  children.push(new d.Paragraph({ children: [new d.TextRun({ text: `${doc.project.toUpperCase()} · QUALITY ASSURANCE`, bold: true, size: 18, color: "52637A" })] }));
  if (doc.sample) children.push(new d.Paragraph({ children: [new d.TextRun({ text: "SAMPLE DATA · fictional project", bold: true, color: "8A4F08" })] }));
  children.push(new d.Paragraph({ heading: d.HeadingLevel.TITLE, children: [new d.TextRun({ text: doc.title, color: "123456" })] }));
  children.push(new d.Paragraph({ spacing: { after: 200 }, children: [new d.TextRun({ text: doc.subtitle, size: 24, color: "33475F" })] }));
  children.push(table(["Field", "Value"], doc.control));
  doc.sections.forEach((section, index) => {
    children.push(new d.Paragraph({ heading: d.HeadingLevel.HEADING_1, spacing: { before: 360 }, children: [new d.TextRun({ text: `${index + 1}  ${section.title}`, color: "123456" })] }));
    section.blocks.forEach(block);
  });
  if (!doc.sections.length) children.push(new d.Paragraph({ children: [new d.TextRun({ text: "No data for this report in this project yet.", italics: true })] }));

  const footer = new d.Footer({
    children: [
      new d.Paragraph({
        children: [
          new d.TextRun({ text: `${doc.project} · ${doc.title} · ${doc.docId}    Page `, size: 16, color: "52637A" }),
          new d.TextRun({ children: [d.PageNumber.CURRENT], size: 16, color: "52637A" }),
          new d.TextRun({ text: " of ", size: 16, color: "52637A" }),
          new d.TextRun({ children: [d.PageNumber.TOTAL_PAGES], size: 16, color: "52637A" }),
        ],
      }),
    ],
  });
  const document = new d.Document({
    creator: "Test Bench",
    title: `${doc.title} · ${doc.project}`,
    styles: { default: { document: { run: { font: "Segoe UI", size: 20 } } } },
    sections: [{ properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 1134, bottom: 1247, left: 1020, right: 1020 } } }, footers: { default: footer }, children }],
  });
  return d.Packer.toBuffer(document);
}
