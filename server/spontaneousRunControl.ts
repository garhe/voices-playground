import type { SpontaneousRecordingProgress } from '../shared/spontaneousRecording.js';
import { RecordingBatchScheduler } from '../shared/recordingBatchScheduler.js';
import { RECORDING_BATCH_CONCURRENCY } from '../shared/recordingScript.js';

export class SpontaneousRunControl {
  readonly status: NonNullable<SpontaneousRecordingProgress['control']> = { state: 'running', limit: 0, cooldownUntil: 0, retries: {} };
  private readonly scheduler: RecordingBatchScheduler;
  private readonly waiters = new Set<() => void>();
  private active = 0;

  constructor(count: number, private readonly signal: AbortSignal) {
    this.scheduler = new RecordingBatchScheduler(Math.min(count, RECORDING_BATCH_CONCURRENCY), (limit, cooldownUntil) => {
      Object.assign(this.status, { limit, cooldownUntil });
    });
    this.signal.addEventListener('abort', this.close, { once: true });
  }

  close = () => {
    this.signal.removeEventListener('abort', this.close);
    this.scheduler.close();
    this.wake();
  };

  private wake() {
    for (const resolve of this.waiters) resolve();
  }

  setPaused(pause: boolean) {
    if (pause && this.status.state !== 'running') return;
    this.status.state = pause ? (this.active ? 'pausing' : 'paused') : 'running';
    this.scheduler.setPaused(pause);
    this.wake();
  }

  private async wait(after: number) {
    for (;;) {
      this.signal.throwIfAborted();
      const paused = this.status.state !== 'running';
      const remaining = after - Date.now();
      if (!paused && remaining <= 0) return;
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer);
          this.waiters.delete(done);
          resolve();
        };
        const timer = paused ? undefined : setTimeout(done, Math.min(remaining, 2_147_483_647));
        this.waiters.add(done);
      });
    }
  }

  async request<T>(locale: string, send: () => Promise<T>, onRetry: () => void): Promise<T> {
    const result = await this.scheduler.request(async () => {
      this.signal.throwIfAborted();
      delete this.status.retries[locale];
      this.active++;
      try {
        return { done: false, value: await send() };
      } finally {
        if (--this.active === 0 && this.status.state === 'pausing') this.status.state = 'paused';
      }
    }, retry => {
      this.status.retries[locale] = { attempt: retry.attempt + 1, after: retry.retryAt, error: retry.message };
      onRetry();
    });
    return result.value;
  }

  async retry<T>(locale: string, attempt: () => Promise<T>,
    describe: (error: unknown) => { error: string; retryAfterMs?: number }): Promise<T> {
    let failures = 0;
    let after = 0;
    for (;;) {
      await this.wait(after);
      this.signal.throwIfAborted();
      try {
        return await attempt();
      } catch (error) {
        this.signal.throwIfAborted();
        const { error: message, retryAfterMs = 0 } = describe(error);
        const backoff = Math.min(30_000, 1_000 * 2 ** Math.min(failures++, 5));
        after = Date.now() + Math.max(backoff, retryAfterMs);
        this.status.retries[locale] = { attempt: failures + 1, after, error: message };
      }
    }
  }
}
