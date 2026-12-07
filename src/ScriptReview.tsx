import { useEffect, useRef, useState, type FormEvent } from 'react';
import { scriptPaths } from '../shared/scriptSources';
import { MAX_REVIEW_FILES, scriptReviewSchema, type ScriptReviewResult } from '../shared/scriptReview';
import type { AppRequest } from './AzureSettings';

type ReviewItem = { source: string; result?: ScriptReviewResult; error?: string };
const errorText = (error: unknown) => error instanceof Error ? error.message : 'Could not review this file.';
const statusCode = (error: unknown) => error instanceof Error && 'status' in error && typeof error.status === 'number' ? error.status : undefined;

export function ScriptReview({ request, canReview, azureBusy, statusError, onConfigure, onBusyChange, onShowDetails }: {
  request: AppRequest;
  canReview: boolean;
  azureBusy: boolean;
  statusError?: string;
  onConfigure: () => void;
  onBusyChange: (busy: boolean) => void;
  onShowDetails: (id: string) => void;
}) {
  const [paths, setPaths] = useState('');
  const [columns, setColumns] = useState('');
  const [locale, setLocale] = useState('');
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [results, setResults] = useState<ReviewItem[]>([]);
  const running = useRef<AbortController>(undefined);
  const pathList = [...new Map(scriptPaths(paths).map(value => [value.replace(/^"(.*)"$/u, '$1').toLowerCase(), value])).values()];

  useEffect(() => () => running.current?.abort(), []);

  function edited() {
    setConsent(false);
    setResults([]);
    setStatus('');
    setError('');
  }

  async function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (running.current || !canReview || azureBusy || !consent || !pathList.length) return;
    if (pathList.length > MAX_REVIEW_FILES) {
      setError(`Enter at most ${MAX_REVIEW_FILES} files per review.`);
      return;
    }
    const columnNames = scriptPaths(columns);
    const inputs = pathList.map(path => scriptReviewSchema.safeParse({ path, columns: columnNames, locale, consent }));
    const invalid = inputs.find(input => !input.success);
    if (invalid && !invalid.success) { setError(invalid.error.issues[0].message); return; }
    const controller = new AbortController();
    running.current = controller;
    setBusy(true); onBusyChange(true); setError(''); setResults([]); setStatus('Starting review…');
    let completed = 0;
    let failed = 0;
    try {
      for (const [index, path] of pathList.entries()) {
        controller.signal.throwIfAborted();
        setStatus(`Reviewing file ${index + 1} of ${pathList.length}…`);
        const input = scriptReviewSchema.parse({ path, columns: columnNames, locale, consent });
        try {
          const result = await request<ScriptReviewResult>('/api/script-generation/review', input, 'POST', controller.signal);
          controller.signal.throwIfAborted();
          completed++;
          setResults(previous => [...previous, { source: path, result }]);
        } catch (problem) {
          controller.signal.throwIfAborted();
          failed++;
          setResults(previous => [...previous, { source: path, error: errorText(problem) }]);
          const status = statusCode(problem);
          if (status === undefined || status === 409 || status >= 500 ||
            /Azure OpenAI|Foundry Responses|text deployment/i.test(errorText(problem))) throw problem;
        }
      }
      setStatus(`Finished: ${completed} reviewed${failed ? `, ${failed} failed` : ''}.`);
    } catch (problem) {
      if (controller.signal.aborted) setStatus('Stopped. Completed copies were kept; a finishing file may already have been saved.');
      else { setStatus(`Stopped after ${completed} reviewed${failed ? `, ${failed} failed` : ''}.`); setError(errorText(problem)); }
    } finally {
      running.current = undefined;
      setBusy(false);
      onBusyChange(false);
    }
  }

  return <form onSubmit={review}>
    <section className="card script-generation-card">
      <h2>01 · Script files</h2>
      <p className="muted">Review existing dialogue for natural, correct local speech using the recording-script guidance. The reviewer keeps the existing scenarios and does not apply generation quotas or add content just for variety.</p>
      <label>Absolute file paths, one per line
        <textarea rows={5} value={paths} disabled={busy} onChange={event => { setPaths(event.target.value); edited(); }}
          placeholder={'"C:\\Scripts\\en-US_calls.csv"\n"C:\\Scripts\\fr-FR_recording.xlsx"\n"C:\\Scripts\\greetings.txt"'} />
      </label>
      <p className="hint">Supports .txt, .csv and .xlsx files, up to {MAX_REVIEW_FILES} files at a time. Windows “Copy as path” quotes are accepted; folders and legacy .xls files are not supported.</p>
      <details>
        <summary>Text columns and locale</summary>
        <div className="script-tag-editor">
          <label>Exact text column headers (optional, one per line)
            <textarea rows={2} value={columns} disabled={busy} onChange={event => { setColumns(event.target.value); edited(); }}
              placeholder={'Content\nRevised utterance'} />
          </label>
          <small className="muted">By default, the reviewer selects one recognized spoken-text column per table, such as Content or Revised utterance, including in hidden worksheets. Worksheet headers must be within the first 25 populated rows. Enter headers to review other columns or more than one. Plain TXT lines do not need a header.</small>
          <label>Language / accent override (optional)
            <input value={locale} maxLength={80} disabled={busy} onChange={event => { setLocale(event.target.value); edited(); }}
              placeholder="e.g. zh-HK" />
          </label>
          <small className="muted">Leave blank to use a locale column or filename when available. An override applies to every file in this review.</small>
        </div>
      </details>
    </section>
    <section className="card script-generation-card">
      <h2>02 · Review and save</h2>
      <p className="muted">Each reviewed copy is saved beside its source with <code>_Reviewed</code> before the extension. Originals and existing outputs are never overwritten. Columns, formatting, formulas and other workbook content are preserved where possible; derived values are not recalculated.</p>
      <p className="hint">The AI review is not native-speaker, audio, or factual certification. Check the reviewed files before use.</p>
      {!canReview && <div className="callout azure-settings-prompt">
        <span>Configure an Azure text deployment to review scripts.</span>
        <button type="button" className="secondary" onClick={onConfigure}>Configure Azure text</button>
      </div>}
      <label className="checkbox-line"><input type="checkbox" checked={consent} disabled={busy}
        onChange={event => setConsent(event.target.checked)} /> Send spoken text and relevant language, speaker, scenario, turn, and column context to the configured Azure text deployment. Matching hidden worksheets are included. Charges may apply. Only use files approved for that service.</label>
      <div className="button-row" role="group" aria-label="Script review controls">
        <button className="primary" type="submit" disabled={busy || azureBusy || !canReview || !consent || !pathList.length}>Review scripts</button>
        {busy && <button className="secondary" type="button" onClick={() => running.current?.abort()}>Stop</button>}
      </div>
      {azureBusy && !busy && <p className="hint" role="status">{statusError || 'Another Azure text request is running, or its status is loading.'}</p>}
      {busy && <progress aria-label="Files reviewed" max={pathList.length} value={results.length} />}
      {status && <p role="status">{status}</p>}
      {error && <p className="error-text" role="alert">{error}</p>}
    </section>
    {results.length > 0 && <section className="card script-generation-card" aria-live="polite">
      <h2>03 · Results</h2>
      {results.map((item, index) => {
        const historyId = item.result?.historyId;
        return <div className="script-preview script-review-result" key={`${index}-${item.source}`}>
          <strong>{item.source}</strong>
          {item.error ? <p className="error-text">{item.error}</p> : item.result && <>
            <p>Saved: {item.result.path}</p>
            <p className="muted">{item.result.reviewed} text {item.result.reviewed === 1 ? 'item' : 'items'} reviewed · {item.result.changed} changed</p>
            <p className="muted">Reviewed: {item.result.selections.join('; ')}</p>
            {item.result.warnings.map((warning, warningIndex) => <p className="hint" key={warningIndex}>{warning}</p>)}
            {historyId && <button type="button" className="secondary" onClick={() => onShowDetails(historyId)}>View details</button>}
          </>}
        </div>;
      })}
    </section>}
  </form>;
}
