import path from 'node:path';
import { Readable } from 'node:stream';
import JSZip from 'jszip';
import { SaxesParser } from 'saxes';
import { decodeStudioText } from '../shared/scriptSources.js';
import { encodeLike } from './scriptTextEncoding.js';
import {
  applyTextPatches, finishReviewDocument, ReviewBuilder, ReviewConversationTracker, reviewColumns, reviewContext,
  type ReviewDocument, type TextPatch,
} from './scriptReviewFiles.js';

const MAX_WORKBOOK_XML_BYTES = 30_000_000;
const MAX_WORKBOOK_ENTRIES = 5_000;
const MAX_WORKBOOK_CELLS = 250_000;
const localName = (name: string) => name.slice(name.lastIndexOf(':') + 1);
const xmlEscape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const xmlAttribute = (value: string) => xmlEscape(value).replaceAll('"', '&quot;').replaceAll('\r', '&#13;').replaceAll('\n', '&#10;');
const excelDecode = (value: string) => value.replace(/_x([0-9a-f]{4})_/giu, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
const excelEncode = (value: string) => xmlEscape(value.replace(/_x(?=[0-9a-f]{4}_)/giu, '_x005F_x')
  .replace(/[\u0000-\u0008\u000b-\u000d\u000e-\u001f]/gu, char => `_x${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}_`));

type XmlFile = { entry: JSZip.JSZipObject; bytes: Buffer; text: string };
type TextPart = {
  name: string; start: number; openEnd: number; closeStart: number; end: number;
  selfClosing: boolean; text: string;
};
type StringTemplate = {
  name: string; start: number; openEnd: number; closeStart: number; end: number;
  attributes: Record<string, string>; parts: TextPart[]; phonetic: boolean; text: string;
};

function parserFor(xml: string) {
  const parser = new SaxesParser();
  parser.on('doctype', () => { throw new Error('Workbook XML with a document type declaration is not supported.'); });
  let start = 0;
  parser.on('opentagstart', () => { start = xml.lastIndexOf('<', parser.position - 1); });
  return { parser, start: () => start };
}

function parseStrings(xml: string, element: 'si' | 'is'): { strings: StringTemplate[]; namespaces: Record<string, string> } {
  const { parser, start } = parserFor(xml);
  const stack: string[] = [];
  const strings: StringTemplate[] = [];
  let namespaces: Record<string, string> = {};
  let current: StringTemplate | undefined;
  let part: TextPart | undefined;
  parser.on('opentag', tag => {
    const name = localName(tag.name);
    const parent = stack.at(-1);
    if (name === 'sst') namespaces = Object.fromEntries(
      Object.entries(tag.attributes).filter(([key]) => key === 'xmlns' || key.startsWith('xmlns:')));
    if (name === element && !current) {
      current = {
        name: tag.name, start: start(), openEnd: parser.position, closeStart: parser.position, end: parser.position,
        attributes: tag.attributes, parts: [], phonetic: false, text: '',
      };
    } else if (current && (name === 'rPh' || name === 'phoneticPr')) current.phonetic = true;
    if (current && name === 't' && (parent === element || parent === 'r')) {
      part = { name: tag.name, start: start(), openEnd: parser.position, closeStart: parser.position, end: parser.position,
        selfClosing: tag.isSelfClosing, text: '' };
    }
    stack.push(name);
  });
  const addText = (text: string) => { if (part) part.text += text; };
  parser.on('text', addText);
  parser.on('cdata', addText);
  parser.on('closetag', tag => {
    const name = localName(tag.name);
    if (name === 't' && part && current) {
      part.end = parser.position;
      part.closeStart = part.selfClosing ? part.end : xml.lastIndexOf('</', part.end - 1);
      part.text = excelDecode(part.text);
      current.parts.push(part);
      part = undefined;
    }
    if (name === element && current) {
      current.end = parser.position;
      current.closeStart = tag.isSelfClosing ? current.end : xml.lastIndexOf('</', current.end - 1);
      current.text = current.parts.map(item => item.text).join('');
      strings.push(current);
      current = undefined;
    }
    stack.pop();
  });
  parser.write(xml).close();
  return { strings, namespaces };
}

function renderString(
  xml: string, template: StringTemplate, value: string, namespaces?: Record<string, string>,
): string {
  const before = Array.from(template.text);
  const after = Array.from(value);
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (suffix < before.length - prefix && suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
  const inserted = after.slice(prefix, after.length - suffix).join('');
  const patches: TextPatch[] = [];
  let offset = 0;
  let insertion = false;
  for (const [index, part] of template.parts.entries()) {
    const chars = Array.from(part.text);
    const end = offset + chars.length;
    const prefixLength = Math.max(0, Math.min(chars.length, prefix - offset));
    const suffixStart = Math.max(0, Math.min(chars.length, before.length - suffix - offset));
    const insertHere = !insertion && (prefix < end || index === template.parts.length - 1);
    const updated = chars.slice(0, prefixLength).join('') + (insertHere ? inserted : '') + chars.slice(suffixStart).join('');
    if (insertHere) insertion = true;
    if (updated !== part.text) {
      let open = xml.slice(part.start, part.openEnd);
      if (/^\s|\s$/u.test(updated)) {
        open = /\sxml:space\s*=/u.test(open)
          ? open.replace(/(\sxml:space\s*=\s*)(["'])[^"']*\2/u, '$1"preserve"')
          : open.replace(/(\s*\/?>)$/u, ' xml:space="preserve"$1');
      }
      if (part.selfClosing) {
        open = open.replace(/\/\s*>$/u, '>');
        patches.push({ start: part.start, end: part.end, text: `${open}${excelEncode(updated)}</${part.name}>` });
      } else {
        if (open !== xml.slice(part.start, part.openEnd))
          patches.push({ start: part.start, end: part.openEnd, text: open });
        patches.push({ start: part.openEnd, end: part.closeStart, text: excelEncode(updated) });
      }
    }
    offset = end;
  }
  if (!template.parts.length) throw new Error('A workbook text cell has no editable text run.');
  if (namespaces) {
    const prefixName = template.name.includes(':') ? `${template.name.slice(0, template.name.lastIndexOf(':'))}:` : '';
    const inlineName = `${prefixName}is`;
    let open = xml.slice(template.start, template.openEnd).replace(/^<[^\s/>]+/u, `<${inlineName}`);
    const declarations = Object.entries(namespaces)
      .filter(([name]) => name !== 'xmlns:xml' && !(name in template.attributes))
      .map(([name, uri]) => ` ${name}="${xmlAttribute(uri)}"`).join('');
    open = open.replace(/(\s*\/?>)$/u, `${declarations}$1`);
    patches.push({ start: template.start, end: template.openEnd, text: open });
    patches.push({ start: template.closeStart, end: template.end, text: `</${inlineName}>` });
  }
  return applyTextPatches(xml.slice(template.start, template.end), patches.map(patch => ({
    ...patch, start: patch.start - template.start, end: patch.end - template.start,
  })));
}

async function xmlFile(zip: JSZip, name: string, budget: { bytes: number }, signal: AbortSignal): Promise<XmlFile> {
  signal.throwIfAborted();
  const entry = zip.file(name);
  if (!entry) throw new Error(`The workbook is missing ${name}.`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of new Readable().wrap(entry.nodeStream('nodebuffer'))) {
    signal.throwIfAborted();
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    budget.bytes += bytes.length;
    if (size > MAX_WORKBOOK_XML_BYTES || budget.bytes > MAX_WORKBOOK_XML_BYTES)
      throw new Error('The workbook contains too much uncompressed XML to review safely.');
    chunks.push(bytes);
  }
  const bytes = Buffer.concat(chunks);
  const text = decodeStudioText(bytes);
  const encoding = /^\s*<\?xml[^>]*\bencoding\s*=\s*["']([^"']+)["']/iu.exec(text)?.[1];
  if (encoding && !/^utf-?(?:8|16|16le|16be)$/iu.test(encoding))
    throw new Error(`Workbook XML encoding "${encoding}" is not supported.`);
  return { entry, bytes, text };
}

type Relation = { id: string; type: string; target: string; external: boolean };
type WorksheetInfo = { name: string; relation: string };

function workbookInfo(xml: string): WorksheetInfo[] {
  const { parser } = parserFor(xml);
  const sheets: WorksheetInfo[] = [];
  parser.on('opentag', tag => {
    if (localName(tag.name) !== 'sheet') return;
    const relation = Object.entries(tag.attributes).find(([name]) => name.endsWith(':id'))?.[1];
    if (!tag.attributes.name || !relation) throw new Error('A workbook worksheet has an invalid relationship.');
    sheets.push({ name: tag.attributes.name, relation });
  });
  parser.write(xml).close();
  return sheets;
}

function workbookRelations(xml: string): Relation[] {
  const { parser } = parserFor(xml);
  const relations: Relation[] = [];
  parser.on('opentag', tag => {
    if (localName(tag.name) !== 'Relationship') return;
    const { Id: id, Type: type, Target: target, TargetMode } = tag.attributes;
    if (!id || !type || !target) throw new Error('A workbook relationship is invalid.');
    relations.push({ id, type, target, external: TargetMode === 'External' });
  });
  parser.write(xml).close();
  return relations;
}

function workbookTarget(target: string): string {
  const result = path.posix.normalize(target.startsWith('/') ? target.slice(1) : `xl/${target}`);
  if (!result.startsWith('xl/') || result.includes('\\')) throw new Error('The workbook contains an unsupported worksheet path.');
  return result;
}

type SheetCell = {
  address: string; row: number; column: number; type: string; formula: boolean;
  openStart: number; openEnd: number; valueStart?: number; valueEnd?: number; rawValue: string;
  inlineStart?: number; text: string; template?: StringTemplate;
};

function columnNumber(name: string): number {
  let value = 0;
  for (const letter of name.toUpperCase()) value = value * 26 + letter.charCodeAt(0) - 64;
  return value;
}

function sheetCells(xml: string, shared: StringTemplate[]): { rows: Map<number, Map<number, SheetCell>>; protected: boolean } {
  const inline = new Map(parseStrings(xml, 'is').strings.map(item => [item.start, item]));
  const { parser, start } = parserFor(xml);
  const stack: string[] = [];
  const cells: SheetCell[] = [];
  let cell: SheetCell | undefined;
  let inValue = false;
  let isProtected = false;
  parser.on('opentag', tag => {
    const name = localName(tag.name);
    const parent = stack.at(-1);
    if (name === 'sheetProtection') isProtected = true;
    if (name === 'c' && parent === 'row' && stack.includes('sheetData')) {
      const address = tag.attributes.r;
      const match = /^([a-z]{1,3})([1-9]\d*)$/iu.exec(address ?? '');
      if (!match) throw new Error('A worksheet cell has no valid address.');
      const column = columnNumber(match[1]);
      const row = Number(match[2]);
      if (column > 16_384 || row > 1_048_576 || cells.length >= MAX_WORKBOOK_CELLS)
        throw new Error('The workbook has too many cells or an invalid cell address.');
      cell = { address, row, column, type: tag.attributes.t ?? 'n', formula: false,
        openStart: start(), openEnd: parser.position, rawValue: '', text: '' };
    } else if (cell && parent === 'c') {
      if (name === 'f') cell.formula = true;
      if (name === 'v') { cell.valueStart = start(); inValue = true; }
      if (name === 'is') cell.inlineStart = start();
    }
    stack.push(name);
  });
  parser.on('text', value => { if (cell && inValue) cell.rawValue += value; });
  parser.on('cdata', value => { if (cell && inValue) cell.rawValue += value; });
  parser.on('closetag', tag => {
    const name = localName(tag.name);
    if (name === 'v' && cell && inValue) { cell.valueEnd = parser.position; inValue = false; }
    if (name === 'c' && cell) { cells.push(cell); cell = undefined; }
    stack.pop();
  });
  parser.write(xml).close();
  const rows = new Map<number, Map<number, SheetCell>>();
  for (const item of cells) {
    if (item.type === 's') {
      if (!/^\d+$/u.test(item.rawValue) || !shared[Number(item.rawValue)])
        throw new Error(`Worksheet cell ${item.address} has an invalid shared string.`);
      item.template = shared[Number(item.rawValue)];
      item.text = item.template.text;
    } else if (item.type === 'inlineStr') {
      item.template = item.inlineStart === undefined ? undefined : inline.get(item.inlineStart);
      if (!item.template) throw new Error(`Worksheet cell ${item.address} has invalid inline text.`);
      item.text = item.template.text;
    } else if (item.type === 'str') item.text = excelDecode(item.rawValue);
    else item.text = item.rawValue;
    const row = rows.get(item.row) ?? new Map<number, SheetCell>();
    if (row.has(item.column)) throw new Error(`Worksheet cell ${item.address} is duplicated.`);
    row.set(item.column, item);
    rows.set(item.row, row);
  }
  return { rows, protected: isProtected };
}

function inlineCellOpening(open: string): string {
  const type = /(\s+t\s*=\s*)(["'])[^"']*\2/u;
  return type.test(open) ? open.replace(type, '$1"inlineStr"') : open.replace(/(\s*\/?>)$/u, ' t="inlineStr"$1');
}

function simpleInline(cellOpening: string, value: string): string {
  const name = /^<([^\s/>]+)/u.exec(cellOpening)?.[1] ?? 'c';
  const prefix = name.includes(':') ? `${name.slice(0, name.lastIndexOf(':'))}:` : '';
  return `<${prefix}is><${prefix}t xml:space="preserve">${excelEncode(value)}</${prefix}t></${prefix}is>`;
}

export async function parseReviewWorkbook(
  source: Buffer, requested: readonly string[], signal: AbortSignal, locale?: string, fileLocale?: string,
): Promise<ReviewDocument> {
  signal.throwIfAborted();
  let zip: JSZip;
  try { zip = await JSZip.loadAsync(source); }
  catch (error) { throw new Error('Could not open the .xlsx workbook. Encrypted or invalid workbooks are not supported.', { cause: error }); }
  const entries = Object.values(zip.files);
  if (entries.length > MAX_WORKBOOK_ENTRIES || entries.some(entry => entry.unsafeOriginalName && entry.unsafeOriginalName !== entry.name))
    throw new Error('The workbook has too many entries or unsafe archive paths.');
  if (entries.some(entry => entry.name.toLowerCase().startsWith('_xmlsignatures/')))
    throw new Error('Digitally signed workbooks cannot be modified without invalidating their signature.');
  const budget = { bytes: 0 };
  const workbook = await xmlFile(zip, 'xl/workbook.xml', budget, signal);
  const relationships = await xmlFile(zip, 'xl/_rels/workbook.xml.rels', budget, signal);
  const relations = workbookRelations(relationships.text);
  const sharedRelation = relations.find(item => item.type.endsWith('/sharedStrings') && !item.external);
  const sharedPath = sharedRelation ? workbookTarget(sharedRelation.target) : 'xl/sharedStrings.xml';
  const sharedFile = zip.file(sharedPath) ? await xmlFile(zip, sharedPath, budget, signal) : undefined;
  const shared = sharedFile ? parseStrings(sharedFile.text, 'si') : { strings: [], namespaces: {} };
  const builder = new ReviewBuilder();
  const selections: string[] = [];
  const outputs: { name: string; file: XmlFile; patches: TextPatch[] }[] = [];
  let skippedCells = 0;
  let hasWordCount = false;
  let hasFormulas = false;

  for (const sheet of workbookInfo(workbook.text)) {
    signal.throwIfAborted();
    const relation = relations.find(item => item.id === sheet.relation);
    if (!relation || relation.external) throw new Error(`Worksheet "${sheet.name}" has an invalid relationship.`);
    if (!relation.type.endsWith('/worksheet')) continue;
    const name = workbookTarget(relation.target);
    const file = await xmlFile(zip, name, budget, signal);
    const parsed = sheetCells(file.text, shared.strings);
    const rows = [...parsed.rows.entries()].sort(([a], [b]) => a - b);
    if (rows.some(([, cells]) => [...cells.values()].some(cell => cell.formula))) hasFormulas = true;
    let header: { row: number; columns: number[]; names: string[]; selected: ReturnType<typeof reviewColumns> } | undefined;
    for (const [row, cells] of rows.slice(0, 25)) {
      const columns = [...cells.keys()].sort((a, b) => a - b);
      const names = columns.map(column => cells.get(column)?.text ?? '');
      const selected = reviewColumns(names, requested);
      if (selected.indexes.length) { header = { row, columns, names, selected }; break; }
    }
    if (!header) {
      builder.warnings.push(`Sheet "${sheet.name}" has no matching text column and was not reviewed.`);
      continue;
    }
    if (parsed.protected) throw new Error(`Sheet "${sheet.name}" is protected. Unprotect it before reviewing.`);
    selections.push(`${sheet.name}: ${header.selected.indexes.map(index => header!.names[index]).join(', ')}`);
    if (header.selected.ignored.length) builder.warnings.push(
      `Sheet "${sheet.name}": other recognized text columns were not reviewed: ${header.selected.ignored.join(', ')}.`);
    if (header.selected.missing.length) builder.warnings.push(
      `Sheet "${sheet.name}": specified columns not found: ${header.selected.missing.join(', ')}.`);
    if (header.names.some(value => /^word\s*count$/i.test(value.trim()))) hasWordCount = true;
    const conversations = new ReviewConversationTracker(String(selections.length));
    const patches: TextPatch[] = [];
    outputs.push({ name, file, patches });
    for (const [rowNumber, cells] of rows) {
      if (rowNumber <= header.row) continue;
      const values = header.columns.map(column => cells.get(column)?.text ?? '');
      if (!header.selected.indexes.some(index => {
        const cell = cells.get(header.columns[index]);
        return cell && (cell.text.trim() || cell.formula);
      })) continue;
      const context = conversations.label(reviewContext(header.names, values, locale, fileLocale));
      for (const index of header.selected.indexes) {
        const cell = cells.get(header.columns[index]);
        if (!cell || (!cell.text.trim() && !cell.formula)) continue;
        if (cell.formula || !['s', 'inlineStr', 'str'].includes(cell.type) || cell.template?.phonetic) {
          skippedCells++;
          continue;
        }
        builder.add(cell.text, `Sheet "${sheet.name}" ${cell.address}`, { ...context, column: header.names[index] }, value => {
          if (value.length > 32_767) throw new Error(`Sheet "${sheet.name}" ${cell.address} exceeds Excel's text limit.`);
          const opening = file.text.slice(cell.openStart, cell.openEnd);
          if (cell.type === 'inlineStr' && cell.template) {
            patches.push({ start: cell.template.start, end: cell.template.end, text: renderString(file.text, cell.template, value) });
          } else {
            if (cell.valueStart === undefined || cell.valueEnd === undefined)
              throw new Error(`Sheet "${sheet.name}" ${cell.address} has no editable value.`);
            patches.push({ start: cell.openStart, end: cell.openEnd, text: inlineCellOpening(opening) });
            const inlineText = cell.template && sharedFile
              ? renderString(sharedFile.text, cell.template, value, shared.namespaces) : simpleInline(opening, value);
            patches.push({ start: cell.valueStart, end: cell.valueEnd, text: inlineText });
          }
        });
      }
    }
  }
  if (skippedCells) builder.warnings.push(`${skippedCells} formula, non-text, or phonetic text cells were preserved but not reviewed.`);
  finishReviewDocument(builder);
  return {
    units: builder.units, selections, warnings: builder.warnings,
    render: async revisions => {
      const changed = builder.apply(revisions);
      if (!changed) return source;
      if (hasWordCount || hasFormulas)
        builder.warnings.push('Word counts, formula results, and other derived values were preserved, not recalculated.');
      for (const output of outputs) {
        if (!output.patches.length) continue;
        const entry = output.file.entry;
        zip.file(output.name, encodeLike(applyTextPatches(output.file.text, output.patches), output.file.bytes), {
          date: entry.date, comment: entry.comment, unixPermissions: entry.unixPermissions, dosPermissions: entry.dosPermissions,
        });
      }
      return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    },
  };
}
