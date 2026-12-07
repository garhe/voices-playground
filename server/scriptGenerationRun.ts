import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  MAX_SCRIPT_FILE_UTTERANCES, SCRIPT_MS_PER_HOUR, scriptAudioMs,
  type GeneratedScript, type ScriptAudioProgress, type ScriptGenerationRequest, type ScriptGenerationRun, type ScriptLocaleOption,
} from '../shared/scriptGeneration.js';

const retryable = (result: ScriptGenerationRun['results'][number]) => 'error' in result && result.retryAfterMs !== undefined;
const localeOf = (result: ScriptGenerationRun['results'][number]) => 'script' in result ? result.script.locale : result.locale;
const initialBackoff = 1000;
const maxRegenerationRetryDelay = 2000;
const nextBackoff = (backoff: number) => Math.min(backoff * 2, 30_000);
type AudioOptions = {
  progress?: ScriptAudioProgress;
  onProgress?: (progress: ScriptAudioProgress) => void;
  shouldPause?: () => boolean;
};
type GenerateLocale = (locale: ScriptLocaleOption, signal: AbortSignal, previousError?: string, previousScript?: GeneratedScript,
  audio?: AudioOptions) => Promise<GeneratedScript>;
class ScriptGenerationPaused extends Error {}

export async function generateScriptAudioTarget(
  input: ScriptGenerationRequest, locale: string, signal: AbortSignal,
  generate: (previousScript?: GeneratedScript) => Promise<GeneratedScript>,
  previousScript?: GeneratedScript, options: AudioOptions = {},
): Promise<GeneratedScript> {
  if (input.totalAudioHours === undefined) return generate(previousScript);
  const target = Math.ceil(input.totalAudioHours * SCRIPT_MS_PER_HOUR);
  let progress = options.progress ?? { script: { locale, utterances: [] }, estimatedAudioMs: 0, batches: 0 };
  while (progress.estimatedAudioMs < target) {
    signal.throwIfAborted();
    if (options.shouldPause?.()) throw new ScriptGenerationPaused();
    if (progress.script.utterances.length + input.utteranceCount > MAX_SCRIPT_FILE_UTTERANCES)
      throw new Error(`The ${MAX_SCRIPT_FILE_UTTERANCES}-utterance safety limit was reached before the audio-hours target. Lower the target or request longer utterances. Completed batches remain in the preview.`);
    const previous = progress.script.utterances.length ? progress.script : previousScript;
    const batch = await generate(previous ? { ...previous, utterances: previous.utterances.slice(-input.utteranceCount) } : undefined);
    signal.throwIfAborted();
    const duration = scriptAudioMs(batch);
    if (duration <= 0) throw new Error('The generated batch has no estimable spoken duration. Review the content brief.');
    const earlier = new Set(progress.script.utterances.map(({ text }) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()));
    if (batch.utterances.some(({ text }) => earlier.has(text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim())))
      throw new Error('The new batch repeated earlier utterances. Completed batches remain in the preview; revise the brief or regenerate.');
    progress = {
      script: { locale, utterances: [...progress.script.utterances, ...batch.utterances] },
      estimatedAudioMs: progress.estimatedAudioMs + duration,
      batches: progress.batches + 1,
    };
    options.onProgress?.(progress);
  }
  return progress.script;
}
export const batchIsActive = (state: ScriptGenerationRun['state']) =>
  state === 'running' || state === 'pausing' || state === 'stopping' || state === 'cancelling';

export class ScriptGenerationRuns {
  current?: ScriptGenerationRun;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private wave?: AbortController;
  private regeneration?: AbortController;

  constructor(
    private readonly prepare: (input: ScriptGenerationRequest) => Promise<{
      locales: ScriptLocaleOption[];
      generate: GenerateLocale;
    }>,
    private readonly redact: (error: unknown) => string,
    private readonly retryDelay: (error: unknown) => number | undefined,
  ) {}

  get active() {
    return !!this.regeneration || (this.current !== undefined && batchIsActive(this.current.state));
  }

  start(input: ScriptGenerationRequest) {
    const run: ScriptGenerationRun = { id: randomUUID(), input, state: 'running', results: [], activeLocales: [] };
    this.current = run;
    this.launch(run);
  }

  pause(run: ScriptGenerationRun) {
    run.state = 'pausing';
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      run.retryAt = undefined;
      run.state = 'paused';
    }
  }

  stop(run: ScriptGenerationRun, cancel: boolean) {
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      run.retryAt = undefined;
    }
    if (cancel) this.stopRegeneration();
    run.state = this.wave ? (cancel ? 'cancelling' : 'stopping') : (cancel ? 'cancelled' : 'paused');
    this.wave?.abort();
  }

  resume(run: ScriptGenerationRun) {
    run.state = 'running';
    run.error = undefined;
    this.launch(run);
  }

  canRegenerate(run: ScriptGenerationRun, locale: string) {
    if (this.regeneration || (batchIsActive(run.state) && run.state !== 'running')) return false;
    if (run.activeLocales.includes(locale)) return false;
    const result = run.results.find(item => localeOf(item) === locale);
    return result ? !(run.state === 'running' && retryable(result)) : !!run.progress?.[locale];
  }

  private record(run: ScriptGenerationRun, result: ScriptGenerationRun['results'][number]) {
    const byLocale = new Map(run.results.map(item => [localeOf(item).toLowerCase(), item]));
    byLocale.set(localeOf(result).toLowerCase(), result);
    run.results = run.input.locales.flatMap(locale => byLocale.get(locale.toLowerCase()) ?? []);
    if ('script' in result) run.firstLocale ??= result.script.locale;
  }

  private launch(run: ScriptGenerationRun, backoff = initialBackoff) {
    const controller = new AbortController();
    this.wave = controller;
    void this.runWave(run, backoff, controller.signal).catch(error => {
      if (!controller.signal.aborted) {
        run.error = this.redact(error);
        run.activeLocales = [];
        run.state = 'failed';
      }
    }).finally(() => {
      this.wave = undefined;
      if (controller.signal.aborted) run.state = run.state === 'cancelling' ? 'cancelled' : 'paused';
    });
  }

  private async runWave(run: ScriptGenerationRun, backoff: number, signal: AbortSignal) {
    const { locales, generate } = await this.prepare(run.input);
    signal.throwIfAborted();
    const byLocale = new Map(run.results.map(result => [localeOf(result).toLowerCase(), result]));
    const pending = locales.filter(locale => {
      const result = byLocale.get(locale.value.toLowerCase());
      return !result || retryable(result);
    });
    for (let index = 0; index < pending.length && run.state === 'running'; index += 3) {
      const group = pending.slice(index, index + 3);
      run.activeLocales = group.map(locale => locale.value);
      await Promise.all(group.map(async locale => {
        try {
          const previous = byLocale.get(locale.value.toLowerCase());
          const script = await generate(locale, signal, previous && 'error' in previous ? previous.error : undefined, undefined, {
            progress: run.progress?.[locale.value],
            onProgress: progress => { (run.progress ??= {})[locale.value] = progress; },
            shouldPause: () => run.state === 'pausing',
          });
          if (!signal.aborted) this.record(run, { script });
        } catch (error) {
          if (error instanceof ScriptGenerationPaused) return;
          if (signal.aborted) return;
          const retryAfterMs = this.retryDelay(error);
          this.record(run, { locale: locale.value, error: this.redact(error), ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
        } finally {
          run.activeLocales = run.activeLocales.filter(code => code !== locale.value);
        }
        if (signal.aborted) return;
      }));
    }
    signal.throwIfAborted();
    const retries = run.results.flatMap(result => 'error' in result && result.retryAfterMs !== undefined ? [result.retryAfterMs] : []);
    if (run.results.length === run.input.locales.length && !retries.length) run.state = 'completed';
    else if (run.state === 'pausing') run.state = 'paused';
    else {
      const delay = Math.max(backoff, ...retries);
      run.retryAt = Date.now() + delay;
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        run.retryAt = undefined;
        this.launch(run, nextBackoff(backoff));
      }, delay);
      this.retryTimer.unref();
    }
  }

  regenerate(run: ScriptGenerationRun, locale: string) {
    const previous = run.results.find(item => localeOf(item) === locale);
    const previousScript = previous && 'script' in previous ? previous.script : undefined;
    const controller = new AbortController();
    this.regeneration = controller;
    run.regeneration = { locale, state: 'running', message: 'Regenerating…' };
    void (async () => {
      try {
        const { locales, generate } = await this.prepare({ ...run.input, locales: [locale] });
        const script = await this.regenerateWithRetry(locales[0], generate, controller.signal, previousScript, message => {
          run.regeneration = { locale, state: 'running', message };
        });
        controller.signal.throwIfAborted();
        this.record(run, { script });
        if (run.input.totalAudioHours !== undefined) (run.progress ??= {})[locale] = {
          script, estimatedAudioMs: scriptAudioMs(script), batches: Math.ceil(script.utterances.length / run.input.utteranceCount),
        };
        run.regeneration = { locale, state: 'done', message: 'Preview regenerated.' };
      } catch (error) {
        run.regeneration = controller.signal.aborted
          ? { locale, state: 'done', message: 'Regeneration stopped. Preview unchanged.' }
          : { locale, state: 'error', message: `Could not regenerate: ${this.redact(error)} Preview unchanged.` };
      } finally {
        this.regeneration = undefined;
      }
    })();
  }

  private async regenerateWithRetry(
    locale: ScriptLocaleOption,
    generate: GenerateLocale,
    signal: AbortSignal,
    previousScript: GeneratedScript | undefined,
    update: (message: string) => void,
  ): Promise<GeneratedScript> {
    let backoff = initialBackoff;
    let previousError: string | undefined;
    let progress: ScriptAudioProgress | undefined;
    for (;;) {
      signal.throwIfAborted();
      update('Regenerating…');
      try {
        const script = await generate(locale, signal, previousError, previousScript, {
          progress, onProgress: next => { progress = next; },
        });
        signal.throwIfAborted();
        return script;
      } catch (error) {
        signal.throwIfAborted();
        const retryAfterMs = this.retryDelay(error);
        if (retryAfterMs === undefined) throw error;
        previousError = this.redact(error);
        const delay = Math.min(maxRegenerationRetryDelay, Math.max(backoff, retryAfterMs));
        update(`${previousError} Retrying in ${Math.ceil(delay / 1000)} s.`);
        await sleep(delay, undefined, { signal });
        backoff = Math.min(backoff * 2, maxRegenerationRetryDelay);
      }
    }
  }

  stopRegeneration() { this.regeneration?.abort(); }
}
