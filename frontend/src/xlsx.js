// Just enough of the Excel .xlsx format for the question import: read the
// cell text of one sheet, and write a small workbook (the import template).
// An .xlsx file is a zip of XML parts; fflate handles the zip and the
// browser's DOMParser the XML. Loaded only when a teacher imports or
// downloads a template, so the teacher page does not grow.

import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';

const MAX_PART_BYTES = 20 * 1024 * 1024;
const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

export class XlsxError extends Error {}

function parseXml(text, part) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length > 0) {
    throw new XlsxError(`The Excel file is damaged (${part} is not valid XML)`);
  }
  return doc;
}

// Elements by local name, whatever namespace prefix the writer used.
function byName(node, name) {
  return Array.from(node.getElementsByTagNameNS('*', name));
}

function unzip(bytes) {
  let files;
  try {
    files = unzipSync(bytes, {
      filter: (file) => {
        if (file.originalSize > MAX_PART_BYTES) {
          throw new XlsxError(`The Excel file has a part (${file.name}) that is too large to read`);
        }
        return file.name.endsWith('.xml') || file.name.endsWith('.rels');
      },
    });
  } catch (error) {
    if (error instanceof XlsxError) throw error;
    throw new XlsxError('This is not an Excel .xlsx file, or it is damaged. Save it again as "Excel Workbook (.xlsx)".');
  }
  return (path) => {
    const data = files[path];
    return data ? strFromU8(data) : null;
  };
}

// Text of a shared string or inline string: plain <t>, or rich text runs
// <r><t>. Phonetic guides (<rPh>) are not part of the value.
function stringItemText(item) {
  return byName(item, 't')
    .filter((t) => t.parentNode.localName !== 'rPh')
    .map((t) => t.textContent)
    .join('');
}

// "BC12" -> 54 (0-based column index).
function columnIndex(ref) {
  const letters = /^([A-Z]+)/.exec(ref ?? '');
  if (!letters) return null;
  let index = 0;
  for (const ch of letters[1]) index = index * 26 + (ch.charCodeAt(0) - 64);
  return index - 1;
}

function cellText(cell, shared) {
  const type = cell.getAttribute('t') ?? 'n';
  if (type === 'inlineStr') {
    const is = byName(cell, 'is')[0];
    return is ? stringItemText(is) : '';
  }
  const v = byName(cell, 'v')[0];
  const raw = v ? v.textContent : '';
  if (type === 's') {
    const index = Number(raw);
    return Number.isInteger(index) && index >= 0 && index < shared.length ? shared[index] : '';
  }
  if (type === 'b') return raw === '1' ? 'TRUE' : 'FALSE';
  return raw;
}

function resolveTarget(target) {
  if (target.startsWith('/')) return target.slice(1);
  // Relative to xl/; normalise any ../ segments.
  const parts = ['xl'];
  for (const segment of target.split('/')) {
    if (segment === '..') parts.pop();
    else if (segment !== '.' && segment !== '') parts.push(segment);
  }
  return parts.join('/');
}

// Returns { sheet, rows } for the sheet named preferredName (any case), or
// the first sheet. rows is an array of { line, cells } with line the
// spreadsheet row number, so errors can point at the right row in Excel.
export function readXlsx(bytes, { preferredName } = {}) {
  const read = unzip(bytes);
  const workbookXml = read('xl/workbook.xml');
  if (!workbookXml) throw new XlsxError('This is not an Excel .xlsx file. Save it again as "Excel Workbook (.xlsx)".');
  const workbook = parseXml(workbookXml, 'workbook.xml');
  const sheets = byName(workbook, 'sheet').map((s) => ({
    name: s.getAttribute('name') ?? '',
    rid: s.getAttributeNS(NS_REL, 'id') ?? s.getAttribute('r:id'),
  }));
  if (sheets.length === 0) throw new XlsxError('The Excel file has no sheets');
  const wanted = preferredName?.toLowerCase();
  const sheet = sheets.find((s) => s.name.trim().toLowerCase() === wanted) ?? sheets[0];

  const relsXml = read('xl/_rels/workbook.xml.rels');
  if (!relsXml) throw new XlsxError('The Excel file is damaged (its sheet list is missing)');
  const rel = byName(parseXml(relsXml, 'workbook.xml.rels'), 'Relationship').find((r) => r.getAttribute('Id') === sheet.rid);
  if (!rel) throw new XlsxError(`The Excel file is damaged (sheet "${sheet.name}" is missing)`);
  // Targets are relative to xl/, but some writers give the path from the
  // package root (xl/worksheets/...) without a leading slash; accept both.
  const target = rel.getAttribute('Target') ?? '';
  const sheetXml = read(resolveTarget(target)) ?? read(target.replace(/^\/+/, ''));
  if (!sheetXml) throw new XlsxError(`The Excel file is damaged (sheet "${sheet.name}" is missing)`);

  const sharedXml = read('xl/sharedStrings.xml');
  const shared = sharedXml ? byName(parseXml(sharedXml, 'sharedStrings.xml'), 'si').map(stringItemText) : [];

  const rows = [];
  let nextLine = 1;
  for (const row of byName(parseXml(sheetXml, sheet.name), 'row')) {
    const line = Number(row.getAttribute('r')) || nextLine;
    nextLine = line + 1;
    const cells = [];
    let nextColumn = 0;
    for (const cell of byName(row, 'c')) {
      const column = columnIndex(cell.getAttribute('r')) ?? nextColumn;
      nextColumn = column + 1;
      while (cells.length < column) cells.push('');
      cells[column] = cellText(cell, shared);
    }
    rows.push({ line, cells });
  }
  return { sheet: sheet.name, rows };
}

// ------------------------------------------------------------- writing

function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    // Characters XML 1.0 cannot hold at all.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

function columnName(index) {
  let name = '';
  let n = index + 1;
  while (n > 0) {
    const rem = (n - 1) % 26;
    name = String.fromCharCode(65 + rem) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

// Style ids from styles.xml below: 0 normal, 1 bold header, 2 wrapped text.
function sheetXml({ rows, widths = [], header = false, validations = [] }) {
  const cols = widths.length
    ? `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`
    : '';
  const frozen = header
    ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
    : '<sheetViews><sheetView workbookViewId="0"/></sheetViews>';
  const body = rows
    .map((cells, r) => {
      const style = header && r === 0 ? 1 : 2;
      const xml = cells
        .map((value, c) => {
          if (value === null || value === undefined || value === '') return '';
          return `<c r="${columnName(c)}${r + 1}" t="inlineStr" s="${style}"><is><t xml:space="preserve">${escapeXml(value)}</t></is></c>`;
        })
        .join('');
      return `<row r="${r + 1}">${xml}</row>`;
    })
    .join('');
  const dv = validations.length
    ? `<dataValidations count="${validations.length}">${validations
        .map(
          (v) =>
            `<dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="${v.range}"><formula1>"${escapeXml(v.values.join(','))}"</formula1></dataValidation>`,
        )
        .join('')}</dataValidations>`
    : '';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">${frozen}<sheetFormatPr defaultRowHeight="15"/>${cols}<sheetData>${body}</sheetData>${dv}</worksheet>`;
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="${NS_MAIN}">
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="3">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="49" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyNumberFormat="1"/>
<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

// sheets: [{ name, rows: string[][], widths?, header?, validations? }].
// Returns the .xlsx file as a Uint8Array.
export function writeXlsx(sheets) {
  const files = {
    '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets
      .map(
        (_, i) =>
          `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
      )
      .join('')}</Types>`,
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}"><bookViews><workbookView/></bookViews><sheets>${sheets
      .map((s, i) => `<sheet name="${escapeXml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
      .join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
      .map(
        (_, i) =>
          `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
      )
      .join('')}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml': STYLES,
  };
  sheets.forEach((s, i) => {
    files[`xl/worksheets/sheet${i + 1}.xml`] = sheetXml(s);
  });
  const encoded = {};
  for (const [path, text] of Object.entries(files)) encoded[path] = strToU8(text);
  return zipSync(encoded, { level: 6 });
}
