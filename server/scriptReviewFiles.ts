import { MAX_REVIEW_UNIT_LENGTH, MAX_REVIEW_UNITS } from '../shared/scriptReview.js';

export type ReviewContext = {
  locale?: string;
  speaker?: string;
  scenario?: string;
  turn?: string;
  conversation?: string;
  column?: string;
};

export type ReviewUnit = ReviewContext & {
  id: string;
  location: string;
  text: string;
  csv: boolean;
};

export type ReviewDocument = {
  units: ReviewUnit[];
  selections: string[];
  warnings: string[];
  render: (revisions: readonly string[]) => Promise<Buffer>;
};

export type TextPatch = { start: number; end: number; text: string };

export function applyTextPatches(source: string, patches: readonly TextPatch[]): string {
  let end = source.length;
  let output = '';
  for (const patch of [...patches].sort((a, b) => b.start - a.start)) {
    if (patch.start < 0 || patch.end > end || patch.start > patch.end)
      throw new Error('Overlapping file edits were detected. No output was written.');
    output = patch.text + source.slice(patch.end, end) + output;
    end = patch.start;
  }
  return source.slice(0, end) + output;
}

export class ReviewBuilder {
  readonly units: ReviewUnit[] = [];
  readonly warnings: string[] = [];
  private readonly changes: ((value: string) => void)[] = [];

  add(value: string, location: string, context: ReviewContext, apply: (value: string) => void, csv = false): void {
    if (!value.trim()) return;
    const leading = value.match(/^\s*/u)?.[0] ?? '';
    const trailing = value.match(/\s*$/u)?.[0] ?? '';
    const text = value.slice(leading.length, value.length - trailing.length);
    if (text.length > MAX_REVIEW_UNIT_LENGTH)
      throw new Error(`${location} exceeds ${MAX_REVIEW_UNIT_LENGTH.toLocaleString()} characters. Split that text before reviewing.`);
    if (this.units.length >= MAX_REVIEW_UNITS)
      throw new Error(`A file may contain at most ${MAX_REVIEW_UNITS.toLocaleString()} spoken text cells or lines.`);
    this.units.push({ id: String(this.units.length + 1), location, text, csv, ...context });
    this.changes.push(revision => apply(leading + revision + trailing));
  }

  apply(revisions: readonly string[]): number {
    if (revisions.length !== this.units.length) throw new Error('The review did not return every text item. No output was written.');
    let changed = 0;
    revisions.forEach((revision, index) => {
      if (revision !== this.units[index].text) {
        this.changes[index](revision);
        changed++;
      }
    });
    return changed;
  }
}

const normalizeHeader = (value: string) => value.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
const autoHeaders = [
  'revised utterance', 'revised text', 'localized utterance', 'localized text',
  'content', 'utterance', 'spoken text', 'dialogue', 'script text', 'text', 'transcript',
];

export function reviewColumns(headers: readonly string[], requested: readonly string[]): { indexes: number[]; ignored: string[]; missing: string[] } {
  const normalized = headers.map(normalizeHeader);
  const wanted = requested.length ? requested.map(normalizeHeader) : autoHeaders;
  const matches = wanted.flatMap(name => {
    const indexes = normalized.flatMap((header, index) => header === name ? [index] : []);
    if (indexes.length > 1) throw new Error(`The column header "${headers[indexes[0]]}" is duplicated. Give the columns distinct names first.`);
    return indexes;
  });
  const unique = [...new Set(matches)];
  return {
    indexes: requested.length ? unique : unique.slice(0, 1),
    ignored: requested.length ? [] : unique.slice(1).map(index => headers[index]),
    missing: requested.filter(name => !normalized.includes(normalizeHeader(name))),
  };
}

export function reviewContext(
  headers: readonly string[], values: readonly string[], overrideLocale: string | undefined, fileLocale: string | undefined,
): ReviewContext {
  const names = headers.map(normalizeHeader);
  const find = (aliases: readonly string[]) => {
    const index = aliases.map(alias => names.indexOf(alias)).find(value => value >= 0);
    return index === undefined ? undefined : values[index]?.trim().slice(0, 200) || undefined;
  };
  return {
    locale: overrideLocale || find(['locale', 'language / accent', 'language']) || fileLocale,
    speaker: find(['speaker', 'role']),
    scenario: find(['scenario', 'topic', 'context']),
    turn: find(['turn', 'turn_index', 'turn index']),
    conversation: find(['conversation', 'conversation id', 'conversation_id', 'call id', 'call_id']),
  };
}

export class ReviewConversationTracker {
  private group = 0;
  private previousTurn?: number;
  private previousScenario?: string;
  private previousConversation?: string;
  private separated = false;

  constructor(private readonly scope = '1') {}

  separate(): void { this.separated = true; }

  label(context: ReviewContext): ReviewContext {
    const turn = context.turn && /^\d+$/u.test(context.turn) ? Number(context.turn) : undefined;
    const sameConversation = !!context.conversation && context.conversation === this.previousConversation;
    if (!this.group || this.separated ||
      (context.conversation && this.previousConversation && !sameConversation) ||
      (!sameConversation && (
        (turn !== undefined && this.previousTurn !== undefined && turn <= this.previousTurn) ||
        (context.scenario && this.previousScenario && context.scenario !== this.previousScenario)
      ))) {
      this.group++;
      this.previousTurn = undefined;
      this.previousScenario = undefined;
      this.previousConversation = undefined;
    }
    this.separated = false;
    this.previousTurn = turn ?? this.previousTurn;
    this.previousScenario = context.scenario ?? this.previousScenario;
    this.previousConversation = context.conversation ?? this.previousConversation;
    return { ...context, conversation: `${this.scope}.${this.group}` };
  }
}

export function localeFromFileName(name: string): string | undefined {
  return /(?:^|[_\s.])([a-z]{2,3}-(?:[a-z]{4}-)?[a-z]{2,3})(?=$|[_\s.-])/i.exec(name)?.[1];
}

export function finishReviewDocument(builder: ReviewBuilder): void {
  if (!builder.units.length) throw new Error('No spoken text was found in the selected columns or lines.');
  if (!builder.units.some(unit => unit.locale))
    builder.warnings.push('No locale was found in the file or its name; the review will infer the language from the text.');
}
