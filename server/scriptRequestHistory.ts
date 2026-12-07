import { randomUUID } from 'node:crypto';
import { mkdir, readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  scriptRequestRecordSchema, scriptRequestSummarySchema,
  type ScriptRequestKind, type ScriptRequestRecord, type ScriptRequestSummary,
} from '../shared/scriptRequestHistory.js';
import type { Store } from './store.js';

const directory = 'script-request-history';
const missing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';

type TrackOptions<T> = {
  signal?: AbortSignal;
  status?: (value: T) => 'completed' | 'partial' | 'failed';
  output?: (value: T) => unknown;
  partial?: () => unknown;
  alreadyApplied?: boolean;
};

export class ScriptRequestHistory {
  private readonly active = new Set<string>();

  constructor(private readonly store: Store, private readonly redact: (error: unknown) => string) {}

  private summaryFile(id: string) { return path.join(directory, `${id}.json`); }
  private detailFile(id: string) { return path.join(directory, `${id}.detail.json`); }

  private summary(record: ScriptRequestRecord): ScriptRequestSummary {
    return {
      id: record.id, kind: record.kind, title: record.title, status: record.status, startedAt: record.startedAt,
      ...(record.finishedAt && { finishedAt: record.finishedAt }),
    };
  }

  private async persist(record: ScriptRequestRecord) {
    await this.store.save(this.detailFile(record.id), record);
    await this.store.save(this.summaryFile(record.id), this.summary(record));
  }

  private current<T extends ScriptRequestSummary>(record: T): T {
    return record.status === 'running' && !this.active.has(record.id)
      ? { ...record, status: 'interrupted' } : record;
  }

  async list(): Promise<ScriptRequestSummary[]> {
    let names: string[];
    try { names = await readdir(path.join(this.store.root, directory)); }
    catch (error) {
      if (missing(error)) return [];
      throw error;
    }
    const ids = new Set(names.flatMap(name => {
      const match = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.detail)?\.json$/iu.exec(name);
      return match ? [match[1]] : [];
    }));
    const summaries = await Promise.all([...ids].map(async id => {
      try {
        const detailPath = path.join(this.store.root, this.detailFile(id));
        const summaryPath = path.join(this.store.root, this.summaryFile(id));
        const summaryStat = await stat(summaryPath, { bigint: true }).catch(error => {
          if (missing(error)) return undefined;
          throw error;
        });
        const detailStat = await stat(detailPath, { bigint: true }).catch(error => {
          if (missing(error)) return undefined;
          throw error;
        });
        if (!detailStat) {
          if (!summaryStat) return undefined;
          const summary = scriptRequestSummarySchema.parse(await this.store.read<unknown>(this.summaryFile(id)));
          if (summary.id !== id) throw new Error('A saved request history ID does not match its file.');
          return { ...this.current(summary), detailsMissing: true };
        }
        const summary = !summaryStat || detailStat.mtimeNs >= summaryStat.mtimeNs
          ? this.summary(await this.get(id))
          : scriptRequestSummarySchema.parse(await this.store.read<unknown>(this.summaryFile(id)));
        if (summary.id !== id) throw new Error('A saved request history ID does not match its file.');
        return this.current(summary);
      }
      catch (error) {
        if (missing(error)) return undefined;
        throw error;
      }
    }));
    return summaries.filter((item): item is ScriptRequestSummary => item !== undefined)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id));
  }

  async get(id: string): Promise<ScriptRequestRecord> {
    const record = scriptRequestRecordSchema.parse(await this.store.read<unknown>(this.detailFile(id)));
    if (record.id !== id) throw new Error('A saved request history ID does not match its file.');
    return this.current(record);
  }

  async remove(id: string): Promise<void> {
    if (this.active.has(id)) throw new Error('A request in progress cannot be deleted. Wait for it to finish.');
    const detail = this.detailFile(id);
    const summary = this.summaryFile(id);
    const exists = await Promise.all([detail, summary].map(async file => {
      try { await stat(path.join(this.store.root, file)); return true; }
      catch (error) {
        if (missing(error)) return false;
        throw error;
      }
    }));
    if (!exists.some(Boolean)) throw Object.assign(new Error('The request history entry was not found.'), { code: 'ENOENT' });
    for (const file of [`${detail}.tmp`, `${summary}.tmp`, summary, detail]) {
      try { await this.store.remove(file); }
      catch (error) { if (!missing(error)) throw error; }
    }
  }

  async track<T>(
    kind: ScriptRequestKind, title: string, input: unknown, run: () => Promise<T>, options: TrackOptions<T> = {},
  ): Promise<{ id: string; value: T }> {
    const id = randomUUID();
    const record: ScriptRequestRecord = { id, kind, title, input, status: 'running', startedAt: new Date().toISOString() };
    this.active.add(id);
    try {
      try {
        await mkdir(path.join(this.store.root, directory), { recursive: true, mode: 0o700 });
        await this.persist(record);
      } catch (error) {
        const failures: string[] = [];
        for (const file of [this.detailFile(id), this.summaryFile(id)]) {
          for (const relative of [file, `${file}.tmp`]) {
            try { await unlink(path.join(this.store.root, relative)); }
            catch (cleanupError) { if (!missing(cleanupError)) failures.push(this.redact(cleanupError)); }
          }
        }
        const cleanup = failures.length ? ` Incomplete history files may remain: ${failures.join('; ')}` : '';
        const action = options.alreadyApplied ? 'the action was already applied' : 'the operation was not started';
        throw new Error(`Could not save request history; ${action}: ${this.redact(error)}.${cleanup}`);
      }

      let value: T;
      try {
        options.signal?.throwIfAborted();
        value = await run();
      } catch (error) {
        const partial = options.partial?.();
        const failed: ScriptRequestRecord = {
          ...record, status: options.signal?.aborted ? 'cancelled' : 'failed', finishedAt: new Date().toISOString(),
          error: this.redact(error), ...(partial === undefined ? {} : { output: partial }),
        };
        try { await this.persist(failed); }
        catch (historyError) {
          const message = `The request failed and its details could not be saved: ${this.redact(historyError)}.`;
          console.error(message);
          throw new Error(`${this.redact(error)} ${message}`);
        }
        throw error;
      }

      const completed: ScriptRequestRecord = {
        ...record, status: options.status?.(value) ?? 'completed', finishedAt: new Date().toISOString(),
        output: options.output ? options.output(value) : value,
      };
      try { await this.persist(completed); }
      catch (error) {
        throw new Error(`The operation finished, but request details could not be saved: ${this.redact(error)}. Output files may already exist; check before retrying.`);
      }
      return { id, value };
    } finally {
      this.active.delete(id);
    }
  }
}
