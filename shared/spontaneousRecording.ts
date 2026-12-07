import { z } from 'zod';
import { MAX_SCRIPT_AUDIO_HOURS, MAX_SCRIPT_STYLE_LENGTH, SCRIPT_EXPORT_BATCH_SIZE, scriptExportFormatSchema, scriptFileName } from './scriptGeneration.js';
import { studioLocaleCodeSchema } from './studio.js';

export const SPONTANEOUS_MINUTES_PER_TOPIC = 2;
export type SpontaneousTopicProgress = { topicCount: number; estimatedSeconds: number };
export type SpontaneousRecordingProgress = {
  targetSeconds: number;
  locales: Array<SpontaneousTopicProgress & { locale: string; state: 'queued' | 'generating' | 'completed' | 'failed' }>;
  control?: {
    state: 'running' | 'pausing' | 'paused';
    limit: number;
    cooldownUntil: number;
    retries: Record<string, { attempt: number; after: number; error: string }>;
  };
};

export const MAX_SPONTANEOUS_TOPIC_SECONDS = SPONTANEOUS_MINUTES_PER_TOPIC * 60;
export const MIN_SPONTANEOUS_TOPIC_SECONDS = 30;
const maxTopics = MAX_SCRIPT_AUDIO_HOURS * 3600 / MIN_SPONTANEOUS_TOPIC_SECONDS;
const line = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\p{Cc}\u2028\u2029]+$/u);
export const spontaneousRequestSchema = z.object({
  hours: z.number().finite().min(0.01).max(MAX_SCRIPT_AUDIO_HOURS),
  locales: z.array(studioLocaleCodeSchema).min(1)
    .refine(locales => new Set(locales.map(locale => locale.toLowerCase())).size === locales.length, 'Select unique locales.'),
}).strict();
export const spontaneousSaveSchema = z.object({
  directory: z.string().trim().min(1, 'Enter a destination folder.').max(2048),
  format: scriptExportFormatSchema,
  fileName: z.string().trim().min(1, 'Enter a file name.').max(MAX_SCRIPT_STYLE_LENGTH),
  historyIds: z.array(z.string().uuid()).min(1).max(SCRIPT_EXPORT_BATCH_SIZE)
    .refine(ids => new Set(ids.map(id => id.toLowerCase())).size === ids.length, 'Select unique guides.'),
}).strict();
export const spontaneousTopicSchema = z.object({
  mainTopic: line(160),
  questions: z.array(line(240)).min(3).max(5)
    .refine(questions => new Set(questions.map(topicKey)).size === questions.length, 'Use distinct director questions.'),
  estimatedSeconds: z.number().int().min(MIN_SPONTANEOUS_TOPIC_SECONDS).max(MAX_SPONTANEOUS_TOPIC_SECONDS).optional(),
}).strict();
export const estimatedSpontaneousTopicSchema = spontaneousTopicSchema.required({ estimatedSeconds: true });
export const spontaneousPlanSchema = z.object({
  locale: studioLocaleCodeSchema,
  hours: spontaneousRequestSchema.shape.hours,
  minutesPerTopic: z.literal(SPONTANEOUS_MINUTES_PER_TOPIC).optional(),
  topics: z.array(spontaneousTopicSchema).min(1).max(maxTopics),
}).strict().refine(plan => {
  const keys = new Set(plan.topics.map(topic => topicKey(topic.mainTopic)));
  if (keys.has('') || keys.size !== plan.topics.length) return false;
  const seconds = estimatedPlanSeconds(plan);
  if (seconds !== undefined) {
    const target = targetSpontaneousSeconds(plan.hours);
    return seconds >= target && seconds - (plan.topics.at(-1)?.estimatedSeconds ?? 0) < target;
  }
  return plan.topics.every(topic => topic.estimatedSeconds === undefined) &&
    plan.topics.length === (plan.minutesPerTopic === undefined
      ? Math.ceil(Math.round(plan.hours * 3600) / 600)
      : Math.ceil(Number((plan.hours * 60 / SPONTANEOUS_MINUTES_PER_TOPIC).toFixed(10))));
}, 'Expected a full set of distinct topics.');
export type SpontaneousPlan = z.infer<typeof spontaneousPlanSchema>;
export type SpontaneousRequest = z.infer<typeof spontaneousRequestSchema>;
export const spontaneousResultSchema = z.union([
  z.object({ plan: spontaneousPlanSchema, historyId: z.string().uuid() }),
  z.object({ locale: studioLocaleCodeSchema, error: z.string() }),
]);
export type SpontaneousResult = z.infer<typeof spontaneousResultSchema>;

export function targetSpontaneousSeconds(hours: number) {
  return Math.ceil(Number((hours * 3600).toFixed(9)));
}

export function estimatedPlanSeconds(plan: { topics: { estimatedSeconds?: number }[] }): number | undefined {
  if (!plan.topics.every(topic => topic.estimatedSeconds !== undefined)) return undefined;
  return plan.topics.reduce((total, topic) => total + (topic.estimatedSeconds ?? 0), 0);
}

export function topicKey(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]/gu, '');
}

export const spontaneousExportFormats = ['txt', 'xlsx'] as const;
export const DEFAULT_SPONTANEOUS_FILENAME = 'Spontaneous_Recording';
export const spontaneousExportName = (locale: string, format: typeof spontaneousExportFormats[number], fileName = DEFAULT_SPONTANEOUS_FILENAME) =>
  scriptFileName(locale, fileName, format);
export const spontaneousTopicHeaders = ['Main topic', 'Optional questions'] as const;

export function spontaneousPlanRows(plan: SpontaneousPlan, questionSeparator: string): [string, string][] {
  return [[...spontaneousTopicHeaders], ...plan.topics.map(({ mainTopic, questions }): [string, string] =>
    [mainTopic, questions.join(questionSeparator)])];
}

export function spontaneousPlanText(plan: SpontaneousPlan) {
  return spontaneousPlanRows(plan, '  ').map(row => row.join('\t')).join('\r\n') + '\r\n';
}
