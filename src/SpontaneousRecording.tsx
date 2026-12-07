import { useId, useRef, useState, type FormEvent } from 'react';
import { MAX_SCRIPT_AUDIO_HOURS, MAX_SCRIPT_STYLE_LENGTH, SCRIPT_EXPORT_BATCH_SIZE, type ScriptExportFormat, type ScriptExportResult, type ScriptLocaleOption } from '../shared/scriptGeneration';
import { DEFAULT_SPONTANEOUS_FILENAME, SPONTANEOUS_MINUTES_PER_TOPIC, estimatedPlanSeconds, spontaneousRequestSchema, spontaneousSaveSchema, spontaneousTopicHeaders,
  type SpontaneousRecordingProgress, type SpontaneousResult } from '../shared/spontaneousRecording';
import { studioLocaleLabel } from '../shared/studioVoices';
import type { AppRequest } from './AzureSettings';
import { generateSpontaneousPreview, spontaneousEndpoint } from './spontaneousRecordingProgress';

const minutesFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

export function SpontaneousRecording({ request, catalog, initialLocales, catalogLoading, localeError, ready, blocked, progress, cancelling,
  commandPending, onControl, refresh, onShowDetails }: {
  request: AppRequest; catalog: ScriptLocaleOption[]; initialLocales: string[]; catalogLoading: boolean;
  localeError: string; ready: boolean; blocked: boolean; progress?: SpontaneousRecordingProgress; cancelling?: boolean;
  commandPending: boolean; onControl: (action: 'pause' | 'resume', onError: (message: string) => void) => void;
  refresh: () => void; onShowDetails?: (id: string) => void;
}) {
  const heading = useId();
  const previewHeading = useId();
  const [hours, setHours] = useState('0.1');
  const [format, setFormat] = useState<ScriptExportFormat>('xlsx');
  const [directory, setDirectory] = useState('');
  const [fileName, setFileName] = useState(DEFAULT_SPONTANEOUS_FILENAME);
  const [selection, setSelection] = useState<string[]>();
  const [search, setSearch] = useState('');
  const [results, setResults] = useState<SpontaneousResult[]>();
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [controlError, setControlError] = useState('');
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<ScriptExportResult>([]);
  const [saveError, setSaveError] = useState('');
  const pending = useRef<AbortController | null>(null);
  const available = new Set(catalog.map(option => option.value));
  const locales = (selection ?? initialLocales).filter(code => available.has(code));
  const visible = catalog.filter(option => option.label.toLowerCase().includes(search.trim().toLowerCase()));
  const input = spontaneousRequestSchema.safeParse({ hours: Number(hours), locales });
  const historyIds = results?.flatMap(result => 'plan' in result ? [result.historyId] : []) ?? [];
  const saveSettings = { directory: directory.trim().replace(/^"(.*)"$/, '$1'), format, fileName };
  const canSave = spontaneousSaveSchema.safeParse({ ...saveSettings, historyIds: historyIds.slice(0, SCRIPT_EXPORT_BATCH_SIZE) }).success;
  const control = progress?.control;
  const activeLocales = control?.state === 'paused' ? [] : progress?.locales.filter(locale => locale.state === 'generating') ?? [];
  const retries = Object.entries(control?.retries ?? {});
  const queuedLocales = progress?.locales.filter(locale => locale.state === 'queued' && !control?.retries?.[locale.locale]) ?? [];
  const completedLocales = progress?.locales.filter(locale => locale.state === 'completed').length;
  const failedLocales = progress?.locales.filter(locale => locale.state === 'failed' && !control?.retries?.[locale.locale]).length;

  async function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!input.success || !ready || blocked || saving || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true); setMessage(''); setError(''); setControlError(''); setResults(undefined);
    setSaved([]); setSaveError('');
    try {
      setResults(await generateSpontaneousPreview(input.data, setResults, controller.signal));
    } catch (cause) {
      if (controller.signal.aborted) setMessage('Generation stopped. Completed guides remain in Request history.');
      else setError(cause instanceof Error ? cause.message : 'Could not generate topic guides.');
    } finally { pending.current = null; setBusy(false); }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave || busy || saving) return;
    setSaving(true); setSaved([]); setSaveError('');
    try {
      for (let index = 0; index < historyIds.length; index += SCRIPT_EXPORT_BATCH_SIZE) {
        const batch = await request<ScriptExportResult>(`${spontaneousEndpoint}/save`, {
          ...saveSettings, historyIds: historyIds.slice(index, index + SCRIPT_EXPORT_BATCH_SIZE),
        }, 'POST');
        setSaved(previous => [...previous, ...batch]);
      }
    } catch (cause) {
      setSaveError(cause instanceof Error ? cause.message : 'Could not save topic guides.');
    } finally { setSaving(false); }
  }

  return <>
    <form className="card script-generation-card" aria-labelledby={heading} onSubmit={generate}>
      <h2 id={heading}>Spontaneous recording</h2>
      <fieldset disabled={busy || saving}>
        <div className="filter-bar filter-bar--single">
          <label>Target recording hours per locale<input type="number" min="0.01" max={MAX_SCRIPT_AUDIO_HOURS}
            step="0.01" value={hours} onChange={event => setHours(event.target.value)} required /></label>
        </div>
        <div className="filter-bar spontaneous-locale-toolbar">
          <label>Search locales<input value={search} onChange={event => setSearch(event.target.value)} placeholder="e.g. English, French, en-GB" /></label>
          <div className="button-row">
            <button type="button" className="secondary" disabled={catalogLoading || !catalog.length || locales.length === catalog.length}
              onClick={() => setSelection(catalog.map(option => option.value))}>Select all</button>
            <button type="button" className="secondary" disabled={!locales.length} onClick={() => setSelection([])}>Clear all</button>
            <button type="button" className="secondary" disabled={catalogLoading} onClick={refresh}>Refresh locales</button>
            <span role="status">{catalogLoading ? 'Loading locales…' : `${locales.length} of ${catalog.length} selected`}</span>
          </div>
        </div>
        {localeError && <p className="error-text" role="alert">{localeError}</p>}
        {!!catalog.length && <div className="script-locale-options" role="group" aria-label="Spontaneous recording locales">
          {visible.length ? <div className="script-locale-columns">{visible.map(({ value, label }) => <label key={value}>
            <input type="checkbox" checked={locales.includes(value)} onChange={event =>
              setSelection(event.target.checked ? [...locales, value] : locales.filter(locale => locale !== value))} />{label}
          </label>)}</div> : <p className="muted">No matching locales.</p>}
        </div>}
      </fieldset>
      {!ready && !catalogLoading && !localeError && <p className="muted">Connect Azure Speech and configure an Azure text deployment to generate guides.</p>}
      <div className="button-row">
        <button type="submit" className="primary" disabled={!ready || blocked || busy || saving || !input.success}>Generate preview</button>
        {busy && control && <button type="button" className={control.state === 'running' ? 'secondary' : 'primary'}
          disabled={commandPending || cancelling} onClick={() => {
            setControlError('');
            onControl(control.state === 'running' ? 'pause' : 'resume', setControlError);
          }}>{control.state === 'running' ? 'Pause' : 'Resume'}</button>}
        {busy && <button type="button" className="secondary" onClick={() => pending.current?.abort()}>Stop generation</button>}
        <span className="muted spontaneous-topic-estimate">Topic count adapts to the target · up to {SPONTANEOUS_MINUTES_PER_TOPIC} min per topic</span>
      </div>
      {progress ? <>
        <p role="status">{cancelling ? 'Stopping generation' : control?.state === 'paused' ? 'Paused'
          : control?.state === 'pausing' ? 'Pausing after active batches finish'
          : control?.cooldownUntil ? 'Waiting for Azure cooldown'
          : retries.length && !activeLocales.length ? 'Waiting to retry' : 'Generating topic guides'} · {completedLocales}/{progress.locales.length} locales generated
          {' · '}{activeLocales.length} active · {queuedLocales.length} queued{retries.length ? ` · ${retries.length} waiting to retry` : ''}
          {failedLocales ? ` · ${failedLocales} failed` : ''}{control?.limit ? ` · parallel limit ${control.limit}` : ''}
        </p>
        {retries.map(([locale, retry]) => <p key={locale} role="status">{studioLocaleLabel(locale)} · Attempt {retry.attempt} {control?.state === 'paused' ? 'on hold' : 'pending'}
          {' — '}{retry.error}</p>)}
        {activeLocales.map(({ locale, topicCount, estimatedSeconds }) =>
          <p key={locale} role="status">{studioLocaleLabel(locale)} · {topicCount} {topicCount === 1 ? 'topic' : 'topics'} generated
            {' · '}{minutesFormat.format(estimatedSeconds / 60)} / {minutesFormat.format(progress.targetSeconds / 60)} estimated min
          </p>)}
        {!!queuedLocales.length && <details className="script-preview">
          <summary>Queued locales ({queuedLocales.length})</summary>
          <ul>{queuedLocales.map(({ locale }) => <li key={locale}>{studioLocaleLabel(locale)}</li>)}</ul>
        </details>}
      </> : busy ? <p role="status">Starting generation · 0/{locales.length} locales generated…</p>
        : results && !message && !error && <p role="status">Run finished · {historyIds.length}/{results.length} locales generated
          {historyIds.length < results.length && ` · ${results.length - historyIds.length} failed`}
        </p>}
      {message && <p role="status">{message}</p>}
      {controlError && <p className="error-text" role="alert">{controlError}</p>}
      {error && <p className="error-text" role="alert">{error}</p>}
      <small>Failed locales retry automatically. Keep this tab open to pause or resume the run. Azure OpenAI charges may apply to each attempt.</small>
    </form>
    <form className="card script-generation-card" aria-labelledby={previewHeading} onSubmit={save}>
      <h2 id={previewHeading}>02 · Preview and save</h2>
      {busy && <p role="status">{historyIds.length} of {locales.length} guides ready to preview.</p>}
      <p className="muted">{historyIds.length ? 'Start with the main topic. Use follow-up questions only if needed. Aim for up to two minutes of talent speech per topic.'
        : busy ? 'Completed guides will appear here as they are generated.' : 'Generate a successful preview before saving.'}</p>
      {results?.map(result => {
        if (!('plan' in result)) return <div className="script-preview script-locale-issue" key={result.locale}>
          <p><strong>{studioLocaleLabel(result.locale)}</strong> · Not generated</p>
          <p className="error-text">{result.error}</p>
        </div>;
        const seconds = estimatedPlanSeconds(result.plan);
        return <details key={result.historyId} className="script-preview" open={result.historyId === historyIds[0]}>
        <summary>{studioLocaleLabel(result.plan.locale)} · {result.plan.topics.length} {result.plan.topics.length === 1 ? 'topic' : 'topics'} · {result.plan.hours} h target
          {seconds !== undefined && ` · ~${minutesFormat.format(seconds / 60)} min planned`}</summary>
        <div className="table-scroll spontaneous-topic-table" tabIndex={0} role="region" aria-label={`Topic guide for ${result.plan.locale}`}><table lang={result.plan.locale}>
          <caption className="sr-only">Topic guide for {result.plan.locale}</caption>
          <thead lang="en"><tr>{spontaneousTopicHeaders.map(header => <th key={header} scope="col">{header}</th>)}</tr></thead>
          <tbody>{result.plan.topics.map(topic => <tr key={topic.mainTopic}>
            <th scope="row">{topic.mainTopic}</th>
            <td><ul>{topic.questions.map(question => <li key={question}>{question}</li>)}</ul></td>
          </tr>)}</tbody>
        </table></div>
        {onShowDetails && <div className="button-row">
          <button type="button" className="secondary" onClick={() => onShowDetails(result.historyId)}>View in Request history</button>
        </div>}
      </details>;
      })}
      <fieldset disabled={busy || saving}>
        <div className="filter-bar spontaneous-settings">
          <label>File name<input value={fileName} onChange={event => setFileName(event.target.value)} maxLength={MAX_SCRIPT_STYLE_LENGTH} required /></label>
          <label>File type<select value={format} onChange={event => setFormat(event.target.value === 'txt' ? 'txt' : 'xlsx')}>
            <option value="xlsx">Excel (.xlsx)</option><option value="txt">TXT (.txt)</option>
          </select></label>
          <label>Destination folder<input value={directory} onChange={event => setDirectory(event.target.value)} maxLength={2048}
            placeholder="C:\Users\You\Documents\Topic guides" required /></label>
        </div>
      </fieldset>
      <p className="muted">Saves one file per locale. Existing files are not overwritten.</p>
      <button type="submit" className="primary" disabled={!canSave || busy || saving}>{historyIds.length === 1 ? 'Save 1 guide'
        : historyIds.length ? `Save ${historyIds.length} guides` : 'Save guides'}</button>
      {saving && <p role="status">Saving guides…</p>}
      {saveError && <p className="error-text" role="alert">{saveError}</p>}
      {!!saved.length && <ul className="script-save-results" aria-live="polite">
        {saved.map((file, index) => <li key={`${file.file}-${index}`}>{file.path ? `Saved: ${file.path}` :
          <span className="error-text">{file.file}: {file.error}</span>}</li>)}
      </ul>}
    </form>
  </>;
}
