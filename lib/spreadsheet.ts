// A one-sheet Excel file, written without a library: an .xlsx is a zip of small XML files.
export type Cell = string | { paise: number } | { date: string } | { number: number } | null;
export type Sheet = { name: string; columns: { title: string; width: number }[]; rows: Cell[][]; total?: Cell[];
  // Lines above the table, such as a heading and totals.
  intro?: Cell[][] };

const encoder = new TextEncoder();
// Characters XML cannot hold are dropped, so one odd name cannot spoil the whole file.
const xml = (value: string) => value.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const column = (index: number): string => (index >= 26 ? column(Math.floor(index / 26) - 1) : "") + String.fromCharCode(65 + index % 26);
// Excel counts days from 30 December 1899.
const excelDay = (date: string) => Math.round((Date.parse(date) - Date.UTC(1899, 11, 30)) / 86400000);

// Styles: 0 plain, 1 bold, 2 money, 3 date, 4 bold money.
function cell(value: Cell, ref: string, bold: boolean) {
  if (value === null || value === "") return "";
  // Text stays text: long reference numbers keep every digit, and nothing typed by staff runs as a formula.
  if (typeof value === "string") return `<c r="${ref}" s="${bold ? 1 : 0}" t="inlineStr"><is><t xml:space="preserve">${xml(value)}</t></is></c>`;
  if ("paise" in value) return `<c r="${ref}" s="${bold ? 4 : 2}"><v>${value.paise / 100}</v></c>`;
  if ("date" in value) return `<c r="${ref}" s="3"><v>${excelDay(value.date)}</v></c>`;
  return `<c r="${ref}" s="${bold ? 1 : 0}"><v>${value.number}</v></c>`;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => { for (let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
const crc32 = (data: Uint8Array) => { let c = 0xffffffff; for (const byte of data) c = crcTable[(c ^ byte) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

function zip(files: [string, string][]) {
  const parts: Uint8Array[] = [], directory: Uint8Array[] = [];
  let offset = 0;
  for (const [path, text] of files) {
    const name = encoder.encode(path), data = encoder.encode(text);
    // Shared by both headers: version, flags, no compression, a fixed date, checksum, sizes, name length.
    const common = new DataView(new ArrayBuffer(26));
    common.setUint16(0, 20, true); common.setUint16(2, 0x0800, true); common.setUint16(8, 0x21, true);
    common.setUint32(10, crc32(data), true); common.setUint32(14, data.length, true); common.setUint32(18, data.length, true); common.setUint16(22, name.length, true);
    const head = new Uint8Array(common.buffer);
    parts.push(Uint8Array.of(0x50, 0x4b, 3, 4), head, name, data);
    const tail = new DataView(new ArrayBuffer(14));
    tail.setUint32(10, offset, true);
    directory.push(Uint8Array.of(0x50, 0x4b, 1, 2, 20, 0), head, new Uint8Array(tail.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const size = directory.reduce((sum, p) => sum + p.length, 0), end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, size, true); end.setUint32(16, offset, true);
  const all = [...parts, ...directory, new Uint8Array(end.buffer)], out = new Uint8Array(all.reduce((sum, p) => sum + p.length, 0));
  let at = 0;
  for (const p of all) { out.set(p, at); at += p.length; }
  return out;
}

export function spreadsheet(sheet: Sheet) {
  const row = (cells: Cell[], index: number, bold = false) => `<row r="${index}">${cells.map((value, i) => cell(value, column(i) + index, bold)).join("")}</row>`;
  const intro = sheet.intro ?? [], top = intro.length + 1;
  const last = column(sheet.columns.length - 1), head = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`;
  const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main", rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships", pack = "http://schemas.openxmlformats.org/package/2006";
  // Excel refuses these characters in a sheet name, and more than 31 letters.
  const name = xml(sheet.name.replace(/[\\/?*[\]:]/g, " ").slice(0, 31));
  return zip([
    ["[Content_Types].xml", `${head}<Types xmlns="${pack}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`],
    ["_rels/.rels", `${head}<Relationships xmlns="${pack}/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ["xl/workbook.xml", `${head}<workbook xmlns="${main}" xmlns:r="${rel}"><sheets><sheet name="${name}" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ["xl/_rels/workbook.xml.rels", `${head}<Relationships xmlns="${pack}/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${rel}/styles" Target="styles.xml"/></Relationships>`],
    ["xl/styles.xml", `${head}<styleSheet xmlns="${main}"><numFmts count="2"><numFmt numFmtId="164" formatCode="[&gt;=10000000]##\\,##\\,##\\,##0.00;[&gt;=100000]##\\,##\\,##0.00;##,##0.00"/><numFmt numFmtId="165" formatCode="dd\\-mm\\-yyyy"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="164" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/></cellXfs></styleSheet>`],
    ["xl/worksheets/sheet1.xml", `${head}<worksheet xmlns="${main}"><sheetViews><sheetView workbookViewId="0">${intro.length ? "" : `<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>`}</sheetView></sheetViews><cols>${sheet.columns.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width}" customWidth="1"/>`).join("")}</cols><sheetData>${intro.map((cells, i) => row(cells, i + 1, true)).join("")}${row(sheet.columns.map(c => c.title), top, true)}${sheet.rows.map((cells, i) => row(cells, top + i + 1)).join("")}${sheet.total ? row(sheet.total, top + sheet.rows.length + 1, true) : ""}</sheetData><autoFilter ref="A${top}:${last}${top + sheet.rows.length}"/></worksheet>`],
  ]);
}
