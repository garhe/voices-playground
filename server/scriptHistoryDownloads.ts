import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import type { Express, Response } from 'express';
import JSZip from 'jszip';
import { z } from 'zod';
import {
  generatedScriptSchema, hasScriptSpeakers, MAX_SCRIPT_FILE_UTTERANCES, SCRIPT_MS_PER_HOUR, scriptAudioMs,
  scriptExportSchema, scriptFileName, scriptGenerationSchema, scriptGenerationTagLists, type GeneratedScript, type ScriptExportFormat,
  type ScriptGenerationRequest, type ScriptIdSettings,
} from '../shared/scriptGeneration.js';
import {
  assignRecordingIds, DEFAULT_RECORDING_ID_START, recordingBatchRequestSchema, recordingBatchResultSchema,
  recordingExportSchema, recordingGenerateSchema, recordingScriptFileName, recordingScriptSchema,
  type RecordingScript,
} from '../shared/recordingScript.js';
import { MAX_SCRIPT_HISTORY_EXPORT_REQUESTS, type ScriptRequestRecord } from '../shared/scriptRequestHistory.js';
import { MAX_REVIEW_FILE_BYTES, MAX_REVIEW_TEXT_BYTES } from '../shared/scriptReview.js';
import { MAX_SCRIPT_FILE_BYTES } from '../shared/scriptSources.js';
import { recordingExportBytes, scriptExportBytes, spontaneousExportBytes } from './scriptExportFiles.js';
import type { ScriptRequestHistory } from './scriptRequestHistory.js';
import { localStat } from './scriptSourcePaths.js';
import { ScriptTagGuideError, scriptTagGuideName, usedScriptTags } from './scriptTagGuide.js';
import { spontaneousExportFormats, spontaneousExportName, spontaneousPlanSchema } from '../shared/spontaneousRecording.js';

type Download = { label: string; name: string; bytes: () => Buffer | Promise<Buffer> };
type GuideDownload = (script: GeneratedScript, sounds: string[], res: Response) => Promise<Buffer>;
const obj = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : undefined;
const isMissing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';

function oneSpeakerFiles(label: string, script: GeneratedScript, speakers: 1 | 2, name: string, ids?: ScriptIdSettings,
  formats: ScriptExportFormat[] = ['txt', 'xlsx']): Download[] {
  return formats.map(format => ({
    label: `${label} (${format.toUpperCase()})`, name: scriptFileName(script.locale, name, format),
    bytes: () => scriptExportBytes(script, speakers, format, ids),
  }));
}

function recordingFiles(label: string, script: RecordingScript, role: string, name: string,
  formats: ScriptExportFormat[] = ['txt', 'xlsx']): Download[] {
  return formats.map(format => ({
    label: `${label} (${format.toUpperCase()})`, name: recordingScriptFileName(script.locale, name, script.agentGender, format),
    bytes: () => recordingExportBytes(script, role, format),
  }));
}

function generated(record: ScriptRequestRecord) {
  const input = obj(record.input);
  const settings = scriptGenerationSchema.safeParse(input?.settings);
  const script = generatedScriptSchema.safeParse(record.output);
  if (record.status !== 'completed' || !settings.success || !script.success || input?.locale !== script.data.locale ||
    !hasScriptSpeakers(script.data.utterances, settings.data.speakers)) return undefined;
  return { settings: settings.data, script: script.data, scope: input.scope, previous: input.previousScript };
}

const scriptKey = (script: GeneratedScript) => JSON.stringify([script.locale, script.utterances.map(({speaker, text}) => [speaker, text])]);
const settingsKey = (settings: ScriptGenerationRequest) => JSON.stringify(settings);

async function recoverLegacyScript(history: ScriptRequestHistory, record: ScriptRequestRecord, settings: ScriptGenerationRequest,
  script: GeneratedScript, previous: unknown): Promise<GeneratedScript | undefined> {
  const target = Math.ceil((settings.totalAudioHours ?? 0) * SCRIPT_MS_PER_HOUR);
  if (!target || script.utterances.length !== settings.utteranceCount) return undefined;
  if (!previous) return scriptAudioMs(script) >= target ? script : undefined;
  const byOutput = new Map<string, { startedAt: string; finishedAt?: string; batch: NonNullable<ReturnType<typeof generated>> }[]>();
  const key = settingsKey(settings);
  for (const summary of await history.list()) {
    if (summary.kind !== 'generate' || summary.status !== 'completed' || summary.detailsMissing ||
      summary.startedAt >= record.startedAt || !summary.title.endsWith(` · ${script.locale}`)) continue;
    const saved = await history.get(summary.id).catch(error => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw error;
    });
    const batch = saved && generated(saved);
    if (!saved || !batch || batch.scope !== undefined || settingsKey(batch.settings) !== key ||
      batch.script.utterances.length !== settings.utteranceCount) continue;
    const fingerprint = scriptKey(batch.script);
    const matches = byOutput.get(fingerprint) ?? [];
    matches.push({ startedAt: saved.startedAt, finishedAt: saved.finishedAt, batch });
    byOutput.set(fingerprint, matches);
  }
  const batches = [script];
  let startedAt = record.startedAt;
  for (let comparison: unknown = previous; comparison !== undefined;) {
    const prior = generatedScriptSchema.safeParse(comparison);
    if (!prior.success || (batches.length + 1) * settings.utteranceCount > MAX_SCRIPT_FILE_UTTERANCES) return undefined;
    const matches = (byOutput.get(scriptKey(prior.data)) ?? []).filter(match => match.finishedAt && match.finishedAt <= startedAt);
    if (matches.length !== 1 || matches[0].startedAt >= startedAt) return undefined;
    const match = matches[0];
    batches.push(match.batch.script);
    startedAt = match.startedAt;
    comparison = match.batch.previous;
  }
  const prefix = batches.slice(1).reverse();
  const priorDuration = prefix.reduce((duration, batch) => duration + scriptAudioMs(batch), 0);
  if (priorDuration >= target || priorDuration + scriptAudioMs(script) < target) return undefined;
  const spoken = new Set<string>();
  for (const batch of [...prefix, script]) {
    const keys = batch.utterances.map(({ text }) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim());
    if (keys.some(key => spoken.has(key))) return undefined;
    keys.forEach(key => spoken.add(key));
  }
  return { locale: script.locale, utterances: [...prefix, script].flatMap(batch => batch.utterances) };
}

function existingCopy(label: string, source: string, destination: string, suffix: string, extensions: string[]): Download | undefined {
  const sourcePath = path.resolve(source);
  const parsed = path.parse(sourcePath);
  const name = `${parsed.name}${suffix}${suffix === '_Reviewed' ? parsed.ext : '.txt'}`;
  if (!path.isAbsolute(source) || !path.isAbsolute(destination) || path.join(parsed.dir, name) !== destination ||
    (process.platform === 'win32' && destination.startsWith('\\\\')) ||
    !extensions.includes(parsed.ext.toLowerCase())) return undefined;
  return { label, name, bytes: async () => {
    const stat = await localStat(destination);
    const limit = suffix === '_Reviewed'
      ? parsed.ext.toLowerCase() === '.xlsx' ? MAX_REVIEW_FILE_BYTES : MAX_REVIEW_TEXT_BYTES : MAX_SCRIPT_FILE_BYTES;
    if (!stat.isFile() || stat.size > limit) throw new Error('The saved copy is not a supported local file.');
    const handle = await open(destination, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const current = await handle.stat();
      if (!current.isFile() || current.size > limit || current.dev !== stat.dev || current.ino !== stat.ino)
        throw new Error('The saved copy changed while opening it.');
      const data = Buffer.alloc(current.size);
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== data.length || (await handle.stat()).mtimeMs !== current.mtimeMs)
        throw new Error('The saved copy changed while reading it.');
      return data;
    } finally { await handle.close(); }
  } };
}

function changeReport(record: ScriptRequestRecord, value: unknown): Download {
  return { label: 'Saved changes (JSON)', name: `${record.kind}-changes-${record.id}.json`,
    bytes: () => Buffer.from(JSON.stringify(value, null, 2)) };
}

async function downloads(history: ScriptRequestHistory, record: ScriptRequestRecord, guide: GuideDownload, res: Response): Promise<Download[]> {
  function withGuide(files: Download[], label: string, script: GeneratedScript, sounds?: string[]): Download[] {
    return sounds && usedScriptTags(script).length ? [...files, {
      label: `${label} · Tag guide (TXT)`, name: scriptTagGuideName(files[0].name),
      bytes: () => guide(script, sounds, res),
    }] : files;
  }
  const output = obj(record.output);
  if (record.kind === 'spontaneous-recording') {
    const saved = spontaneousPlanSchema.safeParse(record.output);
    if (record.status !== 'completed' || !saved.success) return [];
    const plan = saved.data;
    return spontaneousExportFormats.map(format => ({
      label: `Topic guide (${format.toUpperCase()})`, name: spontaneousExportName(plan.locale, format),
      bytes: () => spontaneousExportBytes(plan, format),
    }));
  }
  if (record.kind === 'generate') {
    const saved = generated(record);
    if (!saved) return [];
    const { script, settings, scope, previous } = saved;
    const sounds = settings.oneSpeaker && settings.expressionTags
      ? scriptGenerationTagLists(settings).sounds : undefined;
    const files = (label: string, item: GeneratedScript, name: string) =>
      withGuide(oneSpeakerFiles(label, item, settings.speakers, name), label, item, sounds);
    if (settings.totalAudioHours === undefined || scope === 'complete')
      return files('Complete script', script, settings.style);
    const batch = oneSpeakerFiles('Individual batch', script, settings.speakers, `${settings.style.slice(0, 40)}_batch`);
    const full = scope === undefined ? await recoverLegacyScript(history, record, settings, script, previous) : undefined;
    const batchWithGuide = withGuide(batch, 'Individual batch', script, sounds);
    return full ? [...batch, ...files('Recovered complete script', full, settings.style), ...batchWithGuide.slice(batch.length)] : batchWithGuide;
  }
  if (record.kind === 'script-save') {
    const input = scriptExportSchema.safeParse(record.input);
    if (!input.success) return [];
    const { speakers, fileName, style, ids, format, guideSounds } = input.data;
    const scripts = input.data.scripts.map(script => {
      const label = `Saved script · ${script.locale}`;
      const files = oneSpeakerFiles(label, script, speakers, fileName ?? style, ids, [format ?? 'txt']);
      return { file: files[0], guide: withGuide(files, label, script, guideSounds)[1] };
    });
    return [...scripts.map(item => item.file), ...scripts.flatMap(item => item.guide ? [item.guide] : [])];
  }
  if (record.kind === 'recording-save') {
    const input = recordingExportSchema.safeParse(record.input);
    return input.success ? input.data.scripts.flatMap(script => recordingFiles(`Saved script · ${script.locale}${script.agentGender ? ` · ${script.agentGender}` : ''}`,
      script, input.data.recordedRole, input.data.name, [input.data.format ?? 'xlsx'])) : [];
  }
  if (record.kind === 'recording-generate' || record.kind === 'recording-batch') {
    const batch = record.kind === 'recording-batch' ? recordingBatchRequestSchema.safeParse(record.input) : undefined;
    const single = record.kind === 'recording-generate' ? recordingGenerateSchema.safeParse(record.input) : undefined;
    const settings = batch?.success ? batch.data.input : single?.success ? single.data : undefined;
    if (!settings || record.status !== 'completed') return [];
    const make = (label: string, script: RecordingScript, name: string) => recordingFiles(label,
      assignRecordingIds([script], DEFAULT_RECORDING_ID_START, settings.recordedRole)[0], settings.recordedRole, name);
    if (record.kind === 'recording-generate') {
      const script = recordingScriptSchema.safeParse(record.output);
      return script.success ? make('Complete script', script.data, 'Recording_script') : [];
    }
    const result = recordingBatchResultSchema.safeParse(output?.result);
    if (!result.success) return [];
    const added = recordingScriptSchema.safeParse({ locale: settings.locale, agentGender: settings.agentGender, rows: output?.addedRows });
    return [
      ...(added.success ? make('Individual batch', added.data, `Recording_batch_${result.data.batches}`) : []),
      ...(result.data.done ? make('Complete script', result.data.script, 'Recording_script') : []),
    ];
  }
  if (record.kind === 'tags' && output) {
    const items = z.array(z.object({ source: z.string(), name: z.string(), path: z.string().optional(), text: z.string().optional(),
      error: z.string().optional() })).safeParse(output.results);
    const suffix = obj(record.input)?.action === 'add' ? '_Tags' : '_NoTags';
    const results = items.success ? items.data : (Array.isArray(output.files) ? output.files : []).flatMap(item => {
      const saved = z.object({ source: z.string(), path: z.string() }).safeParse(item);
      return saved.success ? [{ ...saved.data, name: path.basename(saved.data.path), text: undefined, error: undefined }] : [];
    });
    const copies = results.flatMap((item): Download[] => {
      if (item.error) return [];
      if (item.text !== undefined) {
        const text = item.text;
        return [{ label: `Tagged script result · ${path.basename(item.name)}`, name: path.basename(item.name), bytes: () => Buffer.from(text) }];
      }
      const file = item.path && existingCopy(`Saved copy · ${path.basename(item.name)}`, item.source, item.path, suffix, ['.txt']);
      return file ? [file] : [];
    });
    return Array.isArray(output.files) ? [...copies, changeReport(record, output.files)] : copies;
  }
  if (record.kind === 'review' && output) {
    const result = z.object({ source: z.string(), path: z.string(), changes: z.array(z.unknown()) }).safeParse(output);
    if (!result.success) return [];
    const file = existingCopy('Saved reviewed copy', result.data.source, result.data.path, '_Reviewed', ['.txt', '.csv', '.xlsx']);
    return [...(file ? [file] : []), changeReport(record, result.data.changes)];
  }
  return [];
}

export function registerScriptHistoryDownloads(app: Express, route: string, history: ScriptRequestHistory, guide: GuideDownload) {
  app.post(`${route}/exports`, async (req, res) => {
    const { ids } = z.object({
      ids: z.array(z.string().uuid()).min(1).max(MAX_SCRIPT_HISTORY_EXPORT_REQUESTS)
        .refine(ids => new Set(ids).size === ids.length, 'Select unique requests.'),
    }).strict().parse(req.body);
    const archive = new JSZip();
    const skipped: string[] = [];
    let totalBytes = 0;
    let included = 0;
    for (const [index, id] of ids.entries()) {
      if (res.destroyed) return;
      const record = await history.get(id).catch(error => {
        if (isMissing(error)) return undefined;
        throw error;
      });
      if (!record) { skipped.push(`${id}: Saved details unavailable.`); continue; }
      const files = record.status === 'running' ? [] : await downloads(history, record, guide, res);
      if (!files.length) { skipped.push(`${record.title} (${id}): No downloadable output.`); continue; }
      const title = record.title.replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 60).replace(/[\uD800-\uDBFF]$/u, '');
      const folder = archive.folder(`${index + 1}_${title || 'request'}`)!;
      const names = new Set<string>();
      for (const file of files) {
        if (res.destroyed) return;
        let bytes: Buffer;
        try { bytes = await file.bytes(); }
        catch (error) {
          if (error instanceof ScriptTagGuideError) {
            skipped.push(`${record.title} (${id}): ${file.name}: ${error.message}`);
            continue;
          }
          if (!isMissing(error)) throw error;
          skipped.push(`${record.title} (${id}): ${file.name} is missing.`);
          continue;
        }
        totalBytes += bytes.length;
        if (totalBytes > 64 * 1024 * 1024) {
          res.status(413).json({ error: 'The export exceeds 64 MB. Select fewer requests or download large outputs individually.' });
          return;
        }
        const safeName = file.name.replace(/[\\/:*?"<>|\p{Cc}]/gu, '_').replace(/^[. ]+|[. ]+$/g, '') || 'output';
        const extension = path.extname(safeName);
        const stem = safeName.slice(0, safeName.length - extension.length);
        let name = safeName;
        for (let duplicate = 2; names.has(name.toLowerCase()); duplicate++) name = `${stem}_${duplicate}${extension}`;
        names.add(name.toLowerCase());
        folder.file(name, bytes);
        included++;
      }
    }
    if (!included) { res.status(422).json({ error: 'None of the selected requests have available files.' }); return; }
    if (skipped.length) archive.file('Skipped outputs.txt', `${skipped.join('\r\n')}\r\n`);
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Skipped-Outputs': String(skipped.length) })
      .attachment('script-history-exports.zip').send(await archive.generateAsync({ type: 'nodebuffer' }));
  });
  app.get(`${route}/:id/exports`, async (req, res) => {
    const record = await history.get(z.string().uuid().parse(req.params.id));
    res.set('Cache-Control', 'no-store').json((await downloads(history, record, guide, res)).map(({ label, name }) => ({ label, name })));
  });
  app.get(`${route}/:id/exports/:index`, async (req, res) => {
    const index = z.string().regex(/^\d{1,3}$/).transform(Number).parse(req.params.index);
    const record = await history.get(z.string().uuid().parse(req.params.id));
    const file = (await downloads(history, record, guide, res))[index];
    if (!file) { res.status(404).json({ error: 'This export is not available in the saved request.' }); return; }
    let bytes: Buffer;
    try { bytes = await file.bytes(); }
    catch (error) {
      if (error instanceof ScriptTagGuideError) { res.status(422).json({ error: error.message }); return; }
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      res.status(404).json({ error: 'The saved output file no longer exists. Download the saved changes instead, if available.' });
      return;
    }
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }).attachment(file.name).send(bytes);
  });
}
