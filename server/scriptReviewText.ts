import { decodeStudioText } from '../shared/scriptSources.js';
import { encodeLike } from './scriptTextEncoding.js';
import {
  applyTextPatches, finishReviewDocument, ReviewBuilder, ReviewConversationTracker, reviewColumns, reviewContext,
  type ReviewDocument, type TextPatch,
} from './scriptReviewFiles.js';

type Field = { value: string; start: number; end: number; quoted: boolean };
type RecordRow = { fields: Field[]; line: number };

function parseCsv(text: string, delimiter: string): RecordRow[] {
  const rows: RecordRow[] = [];
  let index = 0;
  let line = 1;
  while (index < text.length) {
    const row: RecordRow = { fields: [], line };
    for (;;) {
      const start = index;
      let value = '';
      const quoted = text[index] === '"';
      if (quoted) {
        index++;
        let closed = false;
        while (index < text.length) {
          const char = text[index++];
          if (char === '"') {
            if (text[index] === '"') { value += '"'; index++; }
            else { closed = true; break; }
          } else {
            value += char;
            if (char === '\n' || (char === '\r' && text[index] !== '\n')) line++;
          }
        }
        if (!closed || (index < text.length && ![delimiter, '\r', '\n'].includes(text[index])))
          throw new Error(`Invalid CSV quoting near line ${row.line}.`);
      } else {
        while (index < text.length && ![delimiter, '\r', '\n'].includes(text[index])) {
          if (text[index] === '"') throw new Error(`Invalid CSV quoting near line ${row.line}.`);
          value += text[index++];
        }
      }
      row.fields.push({ value, start, end: index, quoted });
      if (text[index] === delimiter) { index++; continue; }
      if (text[index] === '\r') { index++; if (text[index] === '\n') index++; line++; }
      else if (text[index] === '\n') { index++; line++; }
      break;
    }
    rows.push(row);
  }
  return rows;
}

function csvFormat(text: string, requested: readonly string[]): { rows: RecordRow[]; delimiter: string } {
  const candidates: { rows: RecordRow[]; delimiter: string; width: number }[] = [];
  let firstError: Error | undefined;
  for (const delimiter of [',', ';', '\t']) {
    try {
      const rows = parseCsv(text, delimiter);
      const header = rows.find(row => row.fields.some(field => field.value.trim()));
      if (!header) continue;
      if (reviewColumns(header.fields.map(field => field.value), requested).indexes.length)
        candidates.push({ rows, delimiter, width: header.fields.length });
    } catch (error) {
      if (!firstError && error instanceof Error) firstError = error;
    }
  }
  candidates.sort((a, b) => b.width - a.width);
  if (candidates.length) return candidates[0];
  if (firstError && !text.includes(',')) throw firstError;
  throw new Error(requested.length
    ? 'None of the specified text column headers was found. Check the header names and CSV quoting.'
    : 'No spoken-text column was found. Specify its exact header, such as Content or Revised utterance.');
}

function csvValue(value: string, quoted: boolean, delimiter: string): string {
  return quoted || value.includes(delimiter) || /["\r\n]/u.test(value)
    ? `"${value.replaceAll('"', '""')}"` : value;
}

function tsvValue(value: string): { text: string; prefix: string; suffix: string } {
  const quoted = /^(\s*")([\s\S]*)("\s*)$/u.exec(value);
  return quoted ? { text: quoted[2].replaceAll('""', '"'), prefix: quoted[1], suffix: quoted[3] }
    : { text: value, prefix: '', suffix: '' };
}

function tableReview(
  text: string, source: Buffer, rows: RecordRow[], delimiter: string,
  requested: readonly string[], locale: string | undefined, fileLocale: string | undefined, csv: boolean,
): ReviewDocument {
  const builder = new ReviewBuilder();
  const conversations = new ReviewConversationTracker();
  const patches: TextPatch[] = [];
  const headerIndex = rows.findIndex(row => row.fields.some(field => field.value.trim()));
  if (headerIndex < 0) throw new Error('The file is empty.');
  const headers = rows[headerIndex].fields.map(field => csv ? field.value : tsvValue(field.value).text);
  const selected = reviewColumns(headers, requested);
  if (!selected.indexes.length) throw new Error('No matching spoken-text column was found.');
  if (selected.ignored.length) builder.warnings.push(
    `Other recognized text columns were not reviewed: ${selected.ignored.join(', ')}. Specify their headers to include them.`);
  if (selected.missing.length) builder.warnings.push(`Specified columns not found: ${selected.missing.join(', ')}.`);
  for (const row of rows.slice(headerIndex + 1)) {
    if (row.fields.every(field => !field.value.trim())) { conversations.separate(); continue; }
    if (!csv && row.fields[0].value.trimStart().startsWith('//')) continue;
    if (row.fields.length !== headers.length)
      throw new Error(`Line ${row.line} has ${row.fields.length} columns; the header has ${headers.length}. No output was written.`);
    const values = row.fields.map(field => csv ? field.value : tsvValue(field.value).text);
    if (!selected.indexes.some(index => values[index].trim())) continue;
    const context = conversations.label(reviewContext(headers, values, locale, fileLocale));
    for (const index of selected.indexes) {
      const field = row.fields[index];
      const tsv = tsvValue(field.value);
      builder.add(values[index], `Line ${row.line}, ${headers[index]}`, { ...context, column: headers[index] }, value => {
        const output = csv ? csvValue(value, field.quoted, delimiter)
          : tsv.prefix ? `${tsv.prefix}${value.replaceAll('"', '""')}${tsv.suffix}` : value;
        patches.push({ start: field.start, end: field.end, text: output });
      }, csv);
    }
  }
  finishReviewDocument(builder);
  return {
    units: builder.units, selections: selected.indexes.map(index => headers[index]), warnings: builder.warnings,
    render: async revisions => {
      const changed = builder.apply(revisions);
      if (changed && headers.some(header => /^word\s*count$/i.test(header.trim())))
        builder.warnings.push('Word counts and other derived columns were preserved, not recalculated.');
      return changed ? encodeLike(applyTextPatches(text, patches), source) : source;
    },
  };
}

function textRows(text: string): RecordRow[] {
  const rows: RecordRow[] = [];
  let offset = 0;
  let line = 1;
  for (const part of text.split(/(\r\n|\n|\r)/u)) {
    if (/^(?:\r\n|\n|\r)$/u.test(part)) { offset += part.length; line++; continue; }
    const fields: Field[] = [];
    let start = offset;
    for (const value of part.split('\t')) {
      fields.push({ value, start, end: start + value.length, quoted: false });
      start += value.length + 1;
    }
    rows.push({ fields, line });
    offset += part.length;
  }
  return rows;
}

export function parseReviewText(
  source: Buffer, extension: '.txt' | '.csv', requested: readonly string[], locale?: string, fileLocale?: string,
): ReviewDocument {
  const text = decodeStudioText(source);
  if (!text.trim()) throw new Error('The file is empty.');
  if (extension === '.csv') {
    const { rows, delimiter } = csvFormat(text, requested);
    return tableReview(text, source, rows, delimiter, requested, locale, fileLocale, true);
  }

  const rows = textRows(text);
  let first = rows.findIndex(row => row.fields.some(field => field.value.trim()));
  let headerLocale: string | undefined;
  if (rows[first]?.fields.length === 1 && rows[first].fields[0].value.trim() === '---') {
    const end = rows.findIndex((row, index) => index > first && row.fields.length === 1 && row.fields[0].value.trim() === '---');
    if (end < 0) throw new Error('The script header has no closing --- line.');
    headerLocale = rows.slice(first + 1, end).map(row =>
      /^\s*locale\s*:\s*["']?([a-z]{2,3}-(?:[a-z]{4}-)?[a-z]{2,3})["']?\s*$/iu.exec(row.fields[0].value)?.[1]).find(Boolean);
    first = rows.findIndex((row, index) => index > end && row.fields.some(field => field.value.trim()) && !row.fields[0].value.trimStart().startsWith('//'));
  } else {
    first = rows.findIndex(row => row.fields.some(field => field.value.trim()) && !row.fields[0].value.trimStart().startsWith('//'));
  }
  if (first < 0) throw new Error('No spoken text was found.');
  const firstValues = rows[first].fields.map(field => tsvValue(field.value).text);
  if (firstValues.length > 1 && reviewColumns(firstValues, requested).indexes.length)
    return tableReview(text, source, rows.slice(first), '\t', requested, locale, headerLocale || fileLocale, false);
  if (firstValues.length > 1 && /^(?:id|filename|file|name)$/iu.test(firstValues[0].trim()))
    throw new Error('No matching spoken-text column was found in the TXT header. Specify its exact name.');

  const builder = new ReviewBuilder();
  const conversations = new ReviewConversationTracker();
  if (requested.length) builder.warnings.push('Column header overrides do not apply to plain TXT lines.');
  const patches: TextPatch[] = [];
  for (const row of rows.slice(first)) {
    if (row.fields.every(field => !field.value.trim())) { conversations.separate(); continue; }
    if (row.fields[0].value.trimStart().startsWith('//')) continue;
    if (row.fields.length > 2)
      throw new Error(`Line ${row.line} has multiple tab-separated columns without a recognized header.`);
    const field = row.fields[row.fields.length - 1];
    let value = field.value;
    let start = field.start;
    let end = field.end;
    let speaker: string | undefined;
    if (row.fields.length === 1) {
      const label = /^(\s*(agent|customer|speaker\s*\d+)\s*:\s*)/iu.exec(value);
      speaker = label?.[2];
      value = value.slice(label?.[1].length ?? 0);
      start += label?.[1].length ?? 0;
    }
    const quoted = /^(\s*")([\s\S]*)("\s*)$/u.exec(value);
    if (quoted) { start += quoted[1].length; end -= quoted[3].length; value = quoted[2]; }
    builder.add(value, `Line ${row.line}`, conversations.label({ locale: locale || headerLocale || fileLocale, speaker }), updated => {
      patches.push({ start, end, text: updated });
    });
  }
  finishReviewDocument(builder);
  return {
    units: builder.units, selections: ['Spoken text lines'], warnings: builder.warnings,
    render: async revisions => builder.apply(revisions) ? encodeLike(applyTextPatches(text, patches), source) : source,
  };
}
