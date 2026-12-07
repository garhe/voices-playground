import { z } from 'zod';

export const MAX_REVIEW_FILES = 200;
export const MAX_REVIEW_FILE_BYTES = 20_000_000;
export const MAX_REVIEW_TEXT_BYTES = 2_000_000;
export const MAX_REVIEW_UNITS = 8_000;
export const MAX_REVIEW_UNIT_LENGTH = 4_000;

export const scriptReviewSchema = z.object({
  path: z.string().trim().min(1, 'Enter a file path.').max(2048),
  columns: z.array(z.string().trim().min(1).max(120)).max(20).default([]),
  locale: z.string().trim().max(80).optional(),
  consent: z.literal(true),
}).strict();
export type ScriptReviewRequest = z.infer<typeof scriptReviewSchema>;

export type ScriptReviewChange = {
  location: string;
  original: string;
  revised: string;
  reason: string;
  locale?: string;
  speaker?: string;
  scenario?: string;
  turn?: string;
  column?: string;
};

export type ScriptReviewResult = {
  source: string;
  path: string;
  reviewed: number;
  changed: number;
  changes: ScriptReviewChange[];
  selections: string[];
  warnings: string[];
  historyId?: string;
};
