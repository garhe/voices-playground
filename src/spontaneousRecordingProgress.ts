import { SCRIPT_PROGRESS_CONTENT_TYPE } from '../shared/scriptGeneration';
import { spontaneousResultSchema, type SpontaneousRequest, type SpontaneousResult } from '../shared/spontaneousRecording';
import { readLocaleResults } from './scriptGenerationProgress';

export const spontaneousEndpoint = '/api/script-generation/spontaneous';

export function readSpontaneousResults(response: Response, locales: string[], onProgress: (results: SpontaneousResult[]) => void) {
  return readLocaleResults(response, locales, spontaneousResultSchema.parse, spontaneousResultSchema.array().parse,
    result => 'plan' in result ? result.plan.locale : result.locale, onProgress, 'Topic guide generation');
}

export async function generateSpontaneousPreview(input: SpontaneousRequest, onProgress: (results: SpontaneousResult[]) => void, signal: AbortSignal) {
  const response = await fetch(`${spontaneousEndpoint}?retry=1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: SCRIPT_PROGRESS_CONTENT_TYPE },
    body: JSON.stringify(input),
    signal,
  });
  return readSpontaneousResults(response, input.locales, onProgress);
}
