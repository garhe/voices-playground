import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { z } from 'zod';
import {
  MAX_SCRIPT_HISTORY_EXPORT_REQUESTS, scriptRequestRecordSchema, scriptRequestSummarySchema, scriptRequestStatusSchema,
  type ScriptRequestKind, type ScriptRequestRecord, type ScriptRequestStatus, type ScriptRequestSummary,
} from '../shared/scriptRequestHistory';
import type { AppRequest } from './AzureSettings';
import { TEST_PAGE_SIZE, TEST_PAGE_SIZES } from '../shared/history';
import { MultiFilter } from './MultiFilter';
import { useTableSort } from './TableSort';
import { ConfirmationDialog } from './ConfirmationDialog';
import { generatedScriptSchema, scriptExportSchema, scriptFileText } from '../shared/scriptGeneration';
import {
  assignRecordingIds, DEFAULT_RECORDING_ID_START, recordingBatchRequestSchema, recordingBatchResultSchema, recordingExportSchema,
  recordingGenerateSchema, recordingRowSchema, recordingScriptSchema, recordingScriptText, type RecordingScript,
} from '../shared/recordingScript';

const historyPath = '/api/script-generation/history';
const exportListSchema = z.array(z.object({ label: z.string(), name: z.string() }));
import { spontaneousPlanSchema, spontaneousPlanText } from '../shared/spontaneousRecording';

const exportKinds = new Set<ScriptRequestKind>(['generate', 'script-save', 'recording-generate', 'recording-batch', 'recording-save', 'tags', 'review', 'spontaneous-recording']);
const pageSize = 20;
const workspaces = ['One speaker script', 'Script tags', 'Callcenter turns script', 'Spontaneous recording', 'Script review'] as const;
type RequestWorkspace = typeof workspaces[number];
const labels: Record<ScriptRequestKind, RequestWorkspace> = {
  'generation-control': 'One speaker script',
  generate: 'One speaker script',
  'improve-brief': 'One speaker script',
  'script-save': 'One speaker script',
  'tag-inspection': 'Script tags',
  tags: 'Script tags',
  review: 'Script review',
  'recording-generate': 'Callcenter turns script',
  'recording-batch': 'Callcenter turns script',
  'spontaneous-recording': 'Spontaneous recording',
  'recording-save': 'Callcenter turns script',
};
const statusLabels: Record<ScriptRequestStatus, string> = {
  running: 'In progress',
  completed: 'Completed',
  partial: 'Partially completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  interrupted: 'Interrupted',
};
const errorText = (error: unknown) => error instanceof Error ? error.message : 'Could not load request history.';
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const displayDate = (value: string) => new Date(value).toLocaleString();
const fieldLabel = (name: string) => ({
  input: 'Request', output: 'Result', prompt: 'Content brief', locale: 'Language / accent',
  agentGender: 'Agent gender', recordedRole: 'Recorded role', runId: 'Run ID', previousScript: 'Previous script',
  addedRows: 'Rows added in this batch', utterances: 'Utterances', content: 'Spoken text',
  source: 'Source', path: 'Output path', reason: 'Reason', reviewed: 'Items reviewed', changed: 'Items changed',
  consent: 'Azure consent', text: 'Text', suggestion: 'Suggested brief',
} as Record<string, string>)[name] ?? name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/^./u, letter => letter.toUpperCase());

function PagedItems<T>({ items, render, label }: {
  items: readonly T[]; render: (item: T, index: number) => ReactNode; label: string;
}) {
  const [shown, setShown] = useState(pageSize);
  return <>
    {items.slice(0, shown).map((item, index) => <Fragment key={index}>{render(item, index)}</Fragment>)}
    {shown < items.length && <button type="button" className="secondary script-history-more"
      onClick={() => setShown(count => count + pageSize)}>Show more {label} ({items.length - shown} remaining)</button>}
  </>;
}

function DataValue({ value }: { value: unknown }) {
  if (value === undefined || value === null) return <span>Not provided</span>;
  if (Array.isArray(value)) {
    if (!value.length) return <span>None</span>;
    if (value.every(item => typeof item === 'string')) return <ul className="script-history-plain-list">
      {value.map((item, index) => <li key={index}>{item}</li>)}
    </ul>;
    return <div className="script-history-value-list"><PagedItems items={value} label="items"
      render={(item, index) => <div className="script-history-value-item"><strong>Item {index + 1}</strong><DataValue value={item} /></div>} /></div>;
  }
  if (isObject(value)) {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined);
    if (!entries.length) return <span>None</span>;
    return <dl className="script-history-values">{entries.map(([key, item]) => <div key={key}>
      <dt>{fieldLabel(key)}</dt><dd><DataValue value={item} /></dd>
    </div>)}</dl>;
  }
  if (typeof value === 'string') return value.length > 160 || /[\r\n]/u.test(value)
    ? <pre className="script-history-text">{value}</pre> : <span className="script-history-text">{value || 'Empty'}</span>;
  if (typeof value === 'boolean') return <span>{value ? 'Yes' : 'No'}</span>;
  if (typeof value === 'number') return <span>{value.toLocaleString()}</span>;
  return <span>Unsupported saved value</span>;
}

function DataSection({ title, value, initiallyOpen = false }: { title: string; value: unknown; initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  return <details className="script-preview script-history-disclosure" open={open}
    onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{title}</summary>
    {open && <DataValue value={value} />}
  </details>;
}

type Change = { location: string; original: string; revised: string; reason?: string };

function ChangeCases({ changes, reasonLabel, missingReason }: {
  changes: readonly Change[]; reasonLabel: string; missingReason: string;
}) {
  if (!changes.length) return <p>No text changes were recorded.</p>;
  return <div className="script-history-cases"><PagedItems items={changes} label="changes" render={(change, index) =>
    <article className="script-preview script-history-case">
      <h4>Case {index + 1} · {change.location}</h4>
      <div className="script-history-comparison">
        <div><strong>Original</strong><pre className="script-history-text">{change.original}</pre></div>
        <div><strong>Updated</strong><pre className="script-history-text">{change.revised}</pre></div>
      </div>
      <p><strong>{reasonLabel}:</strong> {change.reason || missingReason}</p>
    </article>} /></div>;
}

function ReviewChanges({ output }: { output: Record<string, unknown> }) {
  if (!Array.isArray(output.changes)) return <p className="error-text" role="alert">The saved review has no usable change list.</p>;
  const changes: Change[] = [];
  for (const item of output.changes) {
    if (!isObject(item) || typeof item.location !== 'string' || typeof item.original !== 'string' ||
      typeof item.revised !== 'string' || typeof item.reason !== 'string' || !item.reason.trim())
      return <p className="error-text" role="alert">Some saved review changes are invalid and cannot be displayed.</p>;
    changes.push({ location: item.location, original: item.original, revised: item.revised, reason: item.reason });
  }
  if (typeof output.changed !== 'number' || output.changed !== changes.length)
    return <p className="error-text" role="alert">The saved change count does not match the review details.</p>;
  return <section className="script-history-section" aria-label="Review changes">
    <h3>Changes · {changes.length}</h3>
    <p className="hint">Reasons are provided by AI, not independently verified. Check each change before use.</p>
    <ChangeCases changes={changes} reasonLabel="AI's reason" missingReason="No explanation was provided." />
  </section>;
}

function TagChanges({ output, input }: { output: Record<string, unknown>; input: unknown }) {
  if (!Array.isArray(output.files)) return null;
  const files: { source: string; error?: string; changes: Change[] }[] = [];
  for (const item of output.files) {
    if (!isObject(item) || typeof item.source !== 'string' || !Array.isArray(item.changes))
      return <p className="error-text" role="alert">Some saved tag details are invalid and cannot be displayed.</p>;
    const changes: Change[] = [];
    for (const change of item.changes) {
      if (!isObject(change) || typeof change.line !== 'number' || typeof change.original !== 'string' || typeof change.revised !== 'string')
        return <p className="error-text" role="alert">Some saved tag changes are invalid and cannot be displayed.</p>;
      changes.push({ location: `Line ${change.line}`, original: change.original, revised: change.revised });
    }
    files.push({ source: item.source, ...(typeof item.error === 'string' && { error: item.error }), changes });
  }
  const removing = isObject(input) && input.action === 'remove';
  return <section className="script-history-section" aria-label="Tag changes">
    <h3>Changes by script</h3>
    <p className="hint">{removing ? 'Tags were removed as requested.' :
      'Tags were added as requested; individual AI tag-selection reasons were not returned.'}</p>
    <PagedItems items={files} label="scripts" render={file => <div className="script-history-file">
      <h4>{file.source}</h4>
      {file.error ? <p className="error-text">{file.error}</p> : <ChangeCases changes={file.changes}
        reasonLabel="Action" missingReason={removing ? 'Remove tags was requested.' : 'Add tags was requested.'} />}
    </div>} />
  </section>;
}

function BriefChanges({ input, output }: { input: unknown; output: Record<string, unknown> }) {
  if (!isObject(input) || typeof input.prompt !== 'string' || typeof output.suggestion !== 'string') return null;
  return <section className="script-history-section" aria-label="Brief suggestion">
    <h3>Brief suggestion</h3>
    <p className="hint">The suggestion was not applied automatically. Individual reasons were not returned for this request.</p>
    <ChangeCases changes={[{ location: 'Content brief', original: input.prompt, revised: output.suggestion }]}
      reasonLabel="Purpose" missingReason="Improve the brief as requested." />
  </section>;
}

function scriptPreviews(record: ScriptRequestRecord): { label: string; text: string }[] {
  if (record.kind === 'spontaneous-recording') {
    const plan = spontaneousPlanSchema.safeParse(record.output);
    return plan.success ? [{ label: `${plan.data.locale} · ${plan.data.hours} h target`, text: spontaneousPlanText(plan.data) }] : [];
  }
  const recording = (script: RecordingScript, role: string, label: string) => ({
    label: `${label} · ${script.locale}${script.agentGender ? ` · ${script.agentGender}` : ''}`,
    text: recordingScriptText(script, role),
  });
  if (record.kind === 'generate') {
    const script = generatedScriptSchema.safeParse(record.output);
    if (!script.success) return [];
    const speakers = script.data.utterances.some(line => line.speaker === 2) ? 2 : 1;
    return [{ label: script.data.locale, text: scriptFileText(script.data, speakers) }];
  }
  if (record.kind === 'script-save') {
    const input = scriptExportSchema.safeParse(record.input);
    return input.success ? input.data.scripts.map(script => ({
      label: script.locale, text: scriptFileText(script, input.data.speakers, input.data.ids),
    })) : [];
  }
  if (record.kind === 'recording-save') {
    const input = recordingExportSchema.safeParse(record.input);
    return input.success ? input.data.scripts.map(script => recording(script, input.data.recordedRole, 'Script')) : [];
  }
  if (record.kind === 'recording-generate' || record.kind === 'recording-batch') {
    const input = record.kind === 'recording-generate' ? recordingGenerateSchema.safeParse(record.input)
      : recordingBatchRequestSchema.transform(value => value.input).safeParse(record.input);
    if (!input.success) return [];
    const role = input.data.recordedRole;
    const preview = (script: RecordingScript, label: string) =>
      recording(assignRecordingIds([script], DEFAULT_RECORDING_ID_START, role)[0], role, label);
    if (record.kind === 'recording-generate') {
      const script = recordingScriptSchema.safeParse(record.output);
      return script.success ? [preview(script.data, 'Script')] : [];
    }
    const output = isObject(record.output) ? record.output : undefined;
    const result = recordingBatchResultSchema.safeParse(output?.result);
    if (result.success && result.data.done) return [preview(result.data.script, 'Complete script')];
    const added = z.array(recordingRowSchema).nonempty().safeParse(output?.addedRows);
    return added.success ? [preview({ locale: input.data.locale, agentGender: input.data.agentGender, rows: added.data }, 'Batch')] : [];
  }
  return [];
}

async function saveDownload(response: Response, name: string) {
  if (!response.ok) {
    const detail = response.headers.get('Content-Type')?.includes('application/json') ? await response.json() : undefined;
    throw new Error(typeof detail?.error === 'string' ? detail.error : 'Could not download the saved output.');
  }
  const objectUrl = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

function HistoryDownloads({ record, request }: { record: ScriptRequestRecord; request: AppRequest }) {
  const [files, setFiles] = useState<z.infer<typeof exportListSchema>>();
  const [listError, setListError] = useState('');
  const [downloadError, setDownloadError] = useState('');
  const [busy, setBusy] = useState(false);
  const url = `${historyPath}/${record.id}/exports`;
  useEffect(() => {
    const controller = new AbortController();
    setFiles(undefined); setListError('');
    void request<unknown>(url, undefined, 'GET', controller.signal).then(result => {
      if (!controller.signal.aborted) setFiles(exportListSchema.parse(result));
    }).catch(error => {
      if (!controller.signal.aborted) setListError(errorText(error));
    });
    return () => controller.abort();
  }, [request, url, record]);

  async function download(index: number, name: string) {
    setBusy(true); setDownloadError('');
    try {
      await saveDownload(await fetch(`${url}/${index}`), name);
    } catch (error) { setDownloadError(errorText(error)); }
    finally { setBusy(false); }
  }

  return <section className="script-history-section" aria-label="Download output">
    <h3>Download output</h3>
    {!files && !listError && <p role="status">Checking available downloads…</p>}
    {files?.length === 0 && <p className="muted">No downloadable output was saved for this request.</p>}
    {!!files?.length && <div className="button-row">{files.map((file, index) =>
      <button type="button" className="secondary" key={index} disabled={busy} title={file.name}
        onClick={() => void download(index, file.name)}>{file.label}</button>)}</div>}
    {(listError || downloadError) && <p className="error-text" role="alert">{listError || downloadError}</p>}
  </section>;
}

export function ScriptRequestDetails({ record, onBack, onRefresh, onDelete, deleting, request }: {
  record: ScriptRequestRecord;
  onBack: () => void;
  onRefresh: () => void;
  onDelete: () => void;
  deleting: boolean;
  request?: AppRequest;
}) {
  const output = isObject(record.output) ? record.output : undefined;
  const previews = scriptPreviews(record);
  const hasSpecialDetails = !!output && ['review', 'tags', 'improve-brief'].includes(record.kind);
  const result = output && record.kind === 'review'
    ? Object.fromEntries(Object.entries(output).filter(([key]) => key !== 'changes'))
    : output && record.kind === 'tags'
      ? Object.fromEntries(Object.entries(output).filter(([key]) => key !== 'files')) : record.output;
  return <>
    <div className="page-title test-library-title">
      <div><h1>Request details</h1><p className="muted">{record.title}</p></div>
      <button type="button" className="secondary" onClick={onBack}>Back to request history</button>
    </div>
    <section className="card script-generation-card script-history-detail" aria-label="Request details">
      <div className="section-with-action script-history-heading">
        <h2>Request summary</h2>
        <div className="button-row">
          <button type="button" className="secondary" onClick={onRefresh}>Refresh</button>
          <button type="button" className="secondary danger" disabled={deleting || record.status === 'running'} onClick={onDelete}>
            {deleting ? 'Deleting…' : 'Delete history'}
          </button>
        </div>
      </div>
      <dl className="script-history-meta">
        <div><dt>Workspace</dt><dd>{labels[record.kind]}</dd></div>
        <div><dt>Status</dt><dd>{statusLabels[record.status]}</dd></div>
        <div><dt>Started</dt><dd>{displayDate(record.startedAt)}</dd></div>
        {record.finishedAt && <div><dt>Finished</dt><dd>{displayDate(record.finishedAt)}</dd></div>}
        <div><dt>Request ID</dt><dd>{record.id}</dd></div>
      </dl>
      {record.status === 'running' && <p className="hint" role="status">This request is still in progress. Refresh to see its latest details.</p>}
      {record.status === 'interrupted' && <p className="hint">This request did not finish on the current server. Output files may already exist; check before retrying.</p>}
      {record.error && <p className="error-text" role="alert">{record.error}</p>}
      {record.kind === 'generation-control' && <p className="hint">This entry records a run control action. Individual script generations have their own history entries.</p>}
      {request && exportKinds.has(record.kind) && record.status !== 'running' &&
        <HistoryDownloads record={record} request={request} />}
      {output && record.kind === 'review' && <ReviewChanges output={output} />}
      {output && record.kind === 'tags' && <TagChanges output={output} input={record.input} />}
      {output && record.kind === 'improve-brief' && <BriefChanges input={record.input} output={output} />}
      {!!previews.length && <section className="script-history-section" aria-label="TXT preview">
        <h3>TXT preview</h3>
        {previews.map(({ label, text }, index) => <div key={index}>
          <strong>{label}</strong>
          <pre className="script-history-txt" tabIndex={0} role="region" aria-label={`${label} script preview`}>{text}</pre>
        </div>)}
      </section>}
      <DataSection title="Request parameters" value={record.input} />
      {!previews.length && (record.output !== undefined ? <DataSection title="Result details" value={result} initiallyOpen={!hasSpecialDetails} />
        : <p className="muted">No result details were saved for this request.</p>)}
    </section>
  </>;
}

type RequestFilters = { search: string; workspaces: RequestWorkspace[]; statuses: ScriptRequestStatus[] };
const defaultFilters: RequestFilters = { search: '', workspaces: [], statuses: [] };

export function filterScriptRequests(items: readonly ScriptRequestSummary[], filters: RequestFilters): ScriptRequestSummary[] {
  const search = filters.search.trim().toLocaleLowerCase();
  return items.filter(item =>
    (!search || [item.title, item.id, labels[item.kind]].join('\n').toLocaleLowerCase().includes(search)) &&
    (!filters.workspaces.length || filters.workspaces.includes(labels[item.kind])) &&
    (!filters.statuses.length || filters.statuses.includes(item.status)));
}

export function ScriptRequestList({ items, loading, loadFailed = false, deleting, exporting = false, onOpen, onDelete, onRefresh,
  onBulkDelete, onBulkExport }: {
  items: ScriptRequestSummary[]; loading: boolean; loadFailed?: boolean; deleting: boolean;
  onOpen: (item: ScriptRequestSummary) => void; onDelete: (item: ScriptRequestSummary) => void; onRefresh: () => void;
  exporting?: boolean; onBulkDelete?: (items: ScriptRequestSummary[]) => void; onBulkExport?: (items: ScriptRequestSummary[]) => void;
}) {
  const [filters, setFilters] = useState<RequestFilters>(defaultFilters);
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState<number>(TEST_PAGE_SIZE);
  const [selectedIds, setSelectedIds] = useState(new Set<string>());
  const selectPage = useRef<HTMLInputElement>(null);
  const sort = useTableSort({ key: 'startedAt', direction: 'descending' });
  const matches = sort.rows(filterScriptRequests(items, filters), {
    title: item => item.title, startedAt: item => item.startedAt,
    workspace: item => labels[item.kind], status: item => statusLabels[item.status],
  });
  const pages = Math.max(1, Math.ceil(matches.length / limit));
  const currentPage = Math.max(1, Math.min(page, pages));
  const rows = matches.slice((currentPage - 1) * limit, currentPage * limit);
  const eligible = rows.filter(item => item.status !== 'running');
  const pageSelected = eligible.filter(item => selectedIds.has(item.id)).length;
  const selected = matches.filter(item => item.status !== 'running' && selectedIds.has(item.id));
  const exportable = selected.filter(item => !item.detailsMissing && exportKinds.has(item.kind));
  const busy = loading || deleting || exporting || loadFailed;
  useEffect(() => {
    if (selectPage.current) selectPage.current.indeterminate = pageSelected > 0 && pageSelected < eligible.length;
  }, [pageSelected, eligible.length]);
  function select(selection: ScriptRequestSummary[], checked: boolean) {
    setSelectedIds(previous => {
      const next = new Set(previous);
      for (const item of selection) checked ? next.add(item.id) : next.delete(item.id);
      return next;
    });
  }
  const hasFilters = !!(filters.search || filters.workspaces.length || filters.statuses.length);
  function update<K extends keyof RequestFilters>(key: K, value: RequestFilters[K]) {
    setFilters(previous => ({ ...previous, [key]: value }));
    setSelectedIds(new Set());
    setPage(1);
  }
  return <>
    <div className="page-title test-library-title">
      <div><h1>Request history</h1><p className="muted">Open a request to revisit its parameters, results, and changes.</p></div>
      <button type="button" className="secondary" disabled={loading || deleting || exporting} onClick={onRefresh}>Refresh requests</button>
    </div>
    <section className="card test-library" aria-label="Saved script requests">
      <p className="hint">History is saved locally in the app data folder and can contain script text and AI explanations. Deleting a history entry does not delete source or output files. Requests made before this feature are not available.</p>
      <div className="test-filters filter-bar">
        <label className="test-search">Search requests<input type="search" placeholder="Request name, workspace or ID"
          value={filters.search} onChange={event => update('search', event.target.value)} /></label>
        <MultiFilter label="Workspace" all="All workspaces" options={workspaces} value={filters.workspaces}
          onChange={value => update('workspaces', value)} />
        <MultiFilter label="Request status" all="All statuses" value={filters.statuses}
          options={scriptRequestStatusSchema.options.map(value => ({ value, label: statusLabels[value] }))}
          onChange={value => update('statuses', value)} />
      </div>
      <div className="test-list-meta">
        <p className="test-count" role="status">{matches.length} of {items.length} requests{matches.length > 0 &&
          ` · ${(currentPage - 1) * limit + 1}-${Math.min(currentPage * limit, matches.length)} shown`}</p>
        <div className="script-history-actions">
          {!!selected.length && <span role="status">{selected.length} selected</span>}
          <button type="button" className="secondary" disabled={busy || !exportable.length || selected.length > MAX_SCRIPT_HISTORY_EXPORT_REQUESTS}
            onClick={() => onBulkExport?.(selected)}>{exporting ? 'Exporting…' : 'Export selected files'}</button>
          <button type="button" className="secondary danger" disabled={busy || !selected.length}
            onClick={() => onBulkDelete?.(selected)}>Delete selected</button>
          {!!selected.length && <button type="button" className="text-button" disabled={busy} onClick={() => setSelectedIds(new Set())}>Clear selection</button>}
          <button type="button" className="text-button" disabled={!hasFilters} onClick={() => { setFilters(defaultFilters); setSelectedIds(new Set()); setPage(1); }}>Clear filters</button>
        </div>
      </div>
      {selected.length > MAX_SCRIPT_HISTORY_EXPORT_REQUESTS && <p className="hint">Select at most {MAX_SCRIPT_HISTORY_EXPORT_REQUESTS} requests per download.</p>}
      <div className="table-scroll test-table-scroll" tabIndex={0} role="region" aria-label="Saved request list">
        <table className="test-table script-request-table">
          <caption className="sr-only">Saved script requests, up to {limit} requests per page</caption>
          <thead><tr>
            <th scope="col" className="test-select"><input type="checkbox" ref={selectPage}
              aria-label="Select all eligible requests on this page" disabled={busy || !eligible.length}
              checked={!!eligible.length && pageSelected === eligible.length}
              onChange={event => select(eligible, event.currentTarget.checked)} /></th>
            {sort.header('title', 'Request name', 'ascending', () => setPage(1))}
            {sort.header('startedAt', 'Request time', 'descending', () => setPage(1))}
            {sort.header('workspace', 'Workspace', 'ascending', () => setPage(1))}
            {sort.header('status', 'Status', 'ascending', () => setPage(1))}
            <th scope="col">Actions</th>
          </tr></thead>
          <tbody>{rows.map(item => <tr key={item.id}>
            <td className="test-select"><input type="checkbox" aria-label={`Select ${item.title}, ${displayDate(item.startedAt)}`}
              checked={item.status !== 'running' && selectedIds.has(item.id)} disabled={busy || item.status === 'running'}
              onChange={event => select([item], event.currentTarget.checked)} /></td>
            <td data-label="Request name">{item.detailsMissing ? <strong>{item.title}</strong> :
              <button type="button" className="test-name" title={`${item.title} · ${item.id}`} disabled={loading || deleting || exporting}
                onClick={() => onOpen(item)}>{item.title}</button>}
              {item.detailsMissing && <small className="error-text">Saved details are missing; status may be outdated.</small>}
            </td>
            <td data-label="Request time"><time dateTime={item.startedAt} title={displayDate(item.startedAt)}>
              {new Date(item.startedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}
              <small>{new Date(item.startedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}</small>
            </time></td>
            <td data-label="Workspace">{labels[item.kind]}</td>
            <td data-label="Status"><span className={`status-badge ${item.status}`}>{statusLabels[item.status]}</span></td>
            <td data-label="Actions"><button type="button" className="text-button danger" disabled={busy || item.status === 'running'}
              aria-label={`Delete history for ${item.title}, ${displayDate(item.startedAt)}`} onClick={() => onDelete(item)}>Delete history</button></td>
          </tr>)}
            {!rows.length && !loading && !loadFailed && <tr><td colSpan={6}><h3>{items.length ? 'No matching requests' : 'No requests have been recorded yet.'}</h3>
              <p>{items.length ? 'Change or clear the filters to see more requests.' : 'Use Script tools to make a request. Its details will appear here.'}</p>
            </td></tr>}
          </tbody>
        </table>
      </div>
      <nav className="test-pagination" aria-label="Request pages">
        <label>Requests per page<select value={limit} onChange={event => { setLimit(Number(event.target.value)); setPage(1); }}>
          {TEST_PAGE_SIZES.map(size => <option key={size} value={size}>{size}</option>)}
        </select></label>
        <button type="button" className="secondary" disabled={currentPage === 1} onClick={() => setPage(currentPage - 1)}>Previous page</button>
        <label>Page<select aria-label="Request page" value={currentPage} onChange={event => setPage(Number(event.target.value))}>
          {Array.from({ length: pages }, (_, index) => <option key={index + 1} value={index + 1}>{index + 1}</option>)}
        </select></label><span>of {pages} · {limit} per page</span>
        <button type="button" className="secondary" disabled={currentPage === pages} onClick={() => setPage(currentPage + 1)}>Next page</button>
      </nav>
    </section>
  </>;
}

export function ScriptRequestHistory({ request, active, selectedId, onSelect }: {
  request: AppRequest; active: boolean; selectedId?: string; onSelect: (id: string | undefined) => void;
}) {
  const [items, setItems] = useState<ScriptRequestSummary[]>([]);
  const [record, setRecord] = useState<ScriptRequestRecord>();
  const [revision, setRevision] = useState(0);
  const [listLoading, setListLoading] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [listError, setListError] = useState('');
  const [detailError, setDetailError] = useState('');
  const [deleteError, setDeleteError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<ScriptRequestSummary[]>();
  const [exporting, setExporting] = useState(false);
  const [actionMessage, setActionMessage] = useState('');
  const [exportError, setExportError] = useState('');
  useEffect(() => { if (!active) setConfirmDelete(undefined); }, [active]);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setListLoading(true);
    setListError('');
    void (async () => {
      try {
        const value = await request<unknown>(historyPath, undefined, 'GET', controller.signal);
        if (!controller.signal.aborted) setItems(z.array(scriptRequestSummarySchema).parse(value));
      } catch (problem) {
        if (!controller.signal.aborted) setListError(errorText(problem));
      } finally {
        if (!controller.signal.aborted) setListLoading(false);
      }
    })();
    return () => controller.abort();
  }, [active, request, revision]);

  useEffect(() => {
    if (!active || !selectedId) return;
    const controller = new AbortController();
    setDetailLoading(true);
    setDetailError('');
    void (async () => {
      try {
        const value = await request<unknown>(`${historyPath}/${selectedId}`, undefined, 'GET', controller.signal);
        if (controller.signal.aborted) return;
        const saved = scriptRequestRecordSchema.parse(value);
        setRecord(saved);
        setItems(previous => previous.map(item => item.id === saved.id
          ? { ...item, status: saved.status, finishedAt: saved.finishedAt, detailsMissing: false } : item));
      } catch (problem) {
        if (!controller.signal.aborted) setDetailError(errorText(problem));
      } finally {
        if (!controller.signal.aborted) setDetailLoading(false);
      }
    })();
    return () => controller.abort();
  }, [active, request, selectedId, revision]);

  async function deleteHistory(targets: ScriptRequestSummary[]) {
    if (deleting || exporting || targets.some(item => item.status === 'running')) return;
    setDeleting(true);
    setDeleteError('');
    setActionMessage('');
    const deleted = new Set<string>();
    const failed: ScriptRequestSummary[] = [];
    const messages = new Set<string>();
    try {
      for (const item of targets) {
        try {
          await request<{ deleted: boolean }>(`${historyPath}/${item.id}`, undefined, 'DELETE');
          deleted.add(item.id);
        } catch (problem) {
          if (isObject(problem) && problem.status === 404) deleted.add(item.id);
          else { failed.push(item); messages.add(errorText(problem)); }
        }
      }
      setItems(previous => previous.filter(entry => !deleted.has(entry.id)));
      if (selectedId && deleted.has(selectedId)) {
        setRecord(undefined);
        onSelect(undefined);
      }
      setConfirmDelete(failed.length ? failed : undefined);
      if (deleted.size) setActionMessage(`Removed ${deleted.size} ${deleted.size === 1 ? 'request' : 'requests'} from history.`);
      if (failed.length) setDeleteError(`Could not delete ${failed.length} ${failed.length === 1 ? 'request' : 'requests'}. ${[...messages].join(' ')}`);
    } finally { setDeleting(false); }
  }

  async function exportHistory(targets: ScriptRequestSummary[]) {
    if (exporting || deleting || !targets.length) return;
    setActionMessage(''); setExportError(''); setExporting(true);
    try {
      const response = await fetch(`${historyPath}/exports`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: targets.map(item => item.id) }),
      });
      await saveDownload(response, 'script-history-exports.zip');
      setActionMessage(Number(response.headers.get('X-Skipped-Outputs')) > 0
        ? 'Export downloaded. See Skipped outputs.txt inside the ZIP for unavailable items.' : 'Export downloaded.');
    } catch (problem) { setExportError(errorText(problem)); }
    finally { setExporting(false); }
  }

  const refresh = () => setRevision(value => value + 1);
  const showDelete = (targets: ScriptRequestSummary[]) => { setDeleteError(''); setExportError(''); setConfirmDelete(targets); };
  const error = selectedId ? detailError : listError;
  const loading = selectedId ? detailLoading : listLoading;
  return <div className="script-request-history">
    {error && !confirmDelete && <p className="error-text" role="alert">{error}</p>}
    {exportError && <p className="error-text" role="alert">{exportError}</p>}
    {actionMessage && <p role="status">{actionMessage}</p>}
    {loading && <p role="status">Loading request history…</p>}
    {selectedId && <>
      {record?.id === selectedId && <ScriptRequestDetails key={record.id} record={record}
        onBack={() => { setRecord(undefined); onSelect(undefined); }} onRefresh={refresh}
        onDelete={() => showDelete([record])} deleting={deleting} request={request} />}
      {!loading && record?.id !== selectedId && <button type="button" className="secondary"
        onClick={() => onSelect(undefined)}>Back to request history</button>}
    </>}
    <div hidden={!!selectedId}><ScriptRequestList items={items} loading={listLoading} loadFailed={!!listError} deleting={deleting}
      exporting={exporting} onBulkDelete={showDelete} onBulkExport={exportHistory}
      onOpen={item => { setRecord(undefined); onSelect(item.id); }} onDelete={item => showDelete([item])} onRefresh={refresh} /></div>
    {active && confirmDelete && <ConfirmationDialog title="Delete request history?"
      description="Only the selected history entries will be deleted. Source and output files will not be deleted."
      busy={deleting} onCancel={() => setConfirmDelete(undefined)}>
      <p>{confirmDelete.length === 1 ? confirmDelete[0].title : `${confirmDelete.length} selected requests`}</p>
      {deleteError && <p className="error-text" role="alert">{deleteError}</p>}
      <div className="button-row">
        <button type="button" className="secondary" data-dialog-cancel disabled={deleting}
          onClick={() => setConfirmDelete(undefined)}>Keep history</button>
        <button type="button" className="primary" disabled={deleting}
          onClick={() => void deleteHistory(confirmDelete)}>{deleting ? 'Deleting…' : 'Delete history'}</button>
      </div>
    </ConfirmationDialog>}
  </div>;
}
