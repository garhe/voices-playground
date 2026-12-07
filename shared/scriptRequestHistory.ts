import { z } from 'zod';

export const MAX_SCRIPT_HISTORY_EXPORT_REQUESTS = 100;

export const scriptRequestKindSchema = z.enum([
  'generation-control', 'generate', 'improve-brief', 'script-save',
  'tag-inspection', 'tags', 'review', 'recording-generate', 'recording-batch', 'recording-save', 'spontaneous-recording',
]);
export type ScriptRequestKind = z.infer<typeof scriptRequestKindSchema>;

export const scriptRequestStatusSchema = z.enum(['running', 'completed', 'partial', 'failed', 'cancelled', 'interrupted']);
export type ScriptRequestStatus = z.infer<typeof scriptRequestStatusSchema>;

export const scriptRequestSummarySchema = z.object({
  id: z.string().uuid(),
  kind: scriptRequestKindSchema,
  title: z.string().min(1),
  status: scriptRequestStatusSchema,
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime().optional(),
  detailsMissing: z.boolean().optional(),
}).strict();
export type ScriptRequestSummary = z.infer<typeof scriptRequestSummarySchema>;

export const scriptRequestRecordSchema = scriptRequestSummarySchema.extend({
  input: z.unknown(),
  output: z.unknown().optional(),
  error: z.string().optional(),
}).strict();
export type ScriptRequestRecord = z.infer<typeof scriptRequestRecordSchema>;

export function scriptRequestResultStatus(results: readonly { error?: string }[]): 'completed' | 'partial' | 'failed' {
  const failed = results.filter(result => result.error).length;
  return failed === 0 ? 'completed' : failed === results.length ? 'failed' : 'partial';
}
