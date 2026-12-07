import { test } from 'node:test';
import JSZip from 'jszip';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createApp } from '../server/app.js';
import { ScriptRequestHistory } from '../server/scriptRequestHistory.js';
import { Store } from '../server/store.js';
import type { ScriptRequestRecord, ScriptRequestSummary } from '../shared/scriptRequestHistory.js';
import { filterScriptRequests, ScriptRequestDetails, ScriptRequestList } from '../src/ScriptRequestHistory.js';

const redact = (error: unknown) => error instanceof Error ? error.message.replaceAll('secret-key', '[REDACTED]') : 'Unexpected failure.';

test('request filters search names, workspace and IDs and combine workspace and status selections', () => {
  const items: ScriptRequestSummary[] = [
    { id: '16720a50-0568-4ea6-9aa4-c0437ac883e3', kind: 'review', title: 'Review example',
      status: 'completed', startedAt: '2026-11-30T12:00:00.000Z' },
    { id: '16720a50-0568-4ea6-9aa4-c0437ac883e4', kind: 'tags', title: 'Remove tags',
      status: 'failed', startedAt: '2026-11-30T13:00:00.000Z' },
    { id: '16720a50-0568-4ea6-9aa4-c0437ac883e5', kind: 'recording-save', title: 'Save recording',
      status: 'partial', startedAt: '2026-11-30T14:00:00.000Z' },
  ];
  assert.deepEqual(filterScriptRequests(items, { search: ' EXAMPLE ', workspaces: [], statuses: [] }), [items[0]]);
  assert.deepEqual(filterScriptRequests(items, { search: 'Script review', workspaces: [], statuses: [] }), [items[0]]);
  assert.deepEqual(filterScriptRequests(items, { search: items[1].id, workspaces: [], statuses: [] }), [items[1]]);
  assert.deepEqual(filterScriptRequests(items, {
    search: '', workspaces: ['Script review', 'Script tags'], statuses: ['failed', 'partial'],
  }), [items[1]]);
  assert.deepEqual(filterScriptRequests(items, { search: 'no match', workspaces: [], statuses: [] }), []);
  assert.equal(items.length, 3);
});

test('request list uses the report table, sortable columns and report pagination instead of history cards', () => {
  const items: ScriptRequestSummary[] = Array.from({ length: 35 }, (_, index) => ({
    id: `16720a50-0568-4ea6-9aa4-${String(index).padStart(12, '0')}`,
    kind: 'review', title: `Review ${index + 1}`, status: index === 34 ? 'running' : 'completed',
    startedAt: new Date(Date.UTC(2026, 10, 30, 12, index)).toISOString(),
  }));
  const html = renderToStaticMarkup(createElement(ScriptRequestList, {
    items, loading: false, deleting: false, onOpen: () => {}, onDelete: () => {}, onRefresh: () => {},
  }));
  assert.match(html, /<h1>Request history<\/h1>/);
  assert.match(html, /class="test-table script-request-table"/);
  assert.match(html, /Search requests/);
  assert.match(html, /Request status/);
  assert.match(html, /Select all eligible requests on this page/);
  assert.match(html, /disabled=""[^>]*>Export selected files/);
  assert.match(html, /disabled=""[^>]*>Delete selected/);
  assert.match(html, /aria-sort="descending"/);
  assert.equal((html.match(/class="test-name"/g) ?? []).length, 30);
  assert.ok(html.indexOf('>Review 35</button>') < html.indexOf('>Review 34</button>'));
  assert.match(html, /35 of 35 requests · 1-30 shown/);
  assert.match(html, /Requests per page/);
  assert.match(html, /<button[^>]*>Next page<\/button>/);
  assert.match(html, /disabled="" aria-label="Delete history for Review 35/);
  assert.doesNotMatch(html, /script-history-row|Show more requests/);
});

test('generated details render numbered TXT lines instead of nested utterance cards', () => {
  const record: ScriptRequestRecord = {
    id: '16720a50-0568-4ea6-9aa4-c0437ac883e3', kind: 'generate', title: 'Generate script',
    status: 'completed', startedAt: '2026-11-30T12:00:00.000Z', input: {},
    output: { locale: 'vi-VN', utterances: [{ speaker: 1, text: '[calm] Hello.' }, { speaker: 1, text: '[happy] Again!' }] },
  };
  const html = renderToStaticMarkup(createElement(ScriptRequestDetails, {
    record, onBack: () => {}, onRefresh: () => {}, onDelete: () => {}, deleting: false,
  }));
  assert.match(html, /aria-label="TXT preview"/);
  assert.match(html, /vi-VN_00001\t\[calm\] Hello\.\r\nvi-VN_00002\t\[happy\] Again!/);
  assert.doesNotMatch(html, /Item 1|Result details|<dt>Speaker/);
});

test('a failed request-list load does not imply that no requests exist', () => {
  const html = renderToStaticMarkup(createElement(ScriptRequestList, {
    items: [], loading: false, loadFailed: true, deleting: false,
    onOpen: () => {}, onDelete: () => {}, onRefresh: () => {},
  }));
  assert.doesNotMatch(html, /No requests have been recorded yet/);
  assert.match(html, /Refresh requests/);
});

test('persists request details, recovers interrupted or orphaned records, and deletes only history', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'script-request-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new Store(root);
  await store.init();
  const history = new ScriptRequestHistory(store, redact);
  assert.deepEqual(await history.list(), []);
  let release = () => {};
  let notify = () => {};
  const entered = new Promise<void>(resolve => { notify = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const running = history.track('review', 'Review sample', { path: 'sample.txt' }, async () => {
    notify();
    await gate;
    return { changed: 1, changes: [{ original: 'Before', revised: 'After', reason: 'Corrects grammar.' }] };
  });
  await entered;
  const [active] = await history.list();
  assert.equal(active.status, 'running');
  await assert.rejects(history.remove(active.id), /in progress/);
  assert.equal((await new ScriptRequestHistory(store, redact).list())[0].status, 'interrupted');
  release();
  const completed = await running;
  assert.equal(completed.id, active.id);
  const restarted = new ScriptRequestHistory(store, redact);
  const detail = await restarted.get(completed.id);
  assert.equal(detail.status, 'completed');
  assert.deepEqual(detail.output, completed.value);
  assert.deepEqual(detail.input, { path: 'sample.txt' });
  await unlink(path.join(root, 'script-request-history', `${completed.id}.json`));
  assert.equal((await restarted.list())[0].id, completed.id);
  await restarted.remove(completed.id);
  assert.deepEqual(await restarted.list(), []);
  assert.deepEqual(await readdir(path.join(root, 'script-request-history')), []);
});

test('records partial, failed and cancelled operations without exposing redacted errors', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'script-request-status-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new Store(root);
  await store.init();
  const history = new ScriptRequestHistory(store, redact);
  const partial = await history.track('tags', 'Partial tags', { action: 'remove' },
    async () => [{ path: 'first.txt' }, { error: 'Second file already exists.' }],
    { status: () => 'partial' });
  assert.equal((await history.get(partial.id)).status, 'partial');
  await assert.rejects(history.track('generate', 'Failed generation', {}, async () => {
    throw new Error('Failure using secret-key');
  }), /secret-key/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(history.track('review', 'Cancelled review', {}, async () => 'not reached', { signal: controller.signal }));
  const entries = await history.list();
  const failed = entries.find(entry => entry.title === 'Failed generation');
  const cancelled = entries.find(entry => entry.title === 'Cancelled review');
  assert.ok(failed && cancelled);
  const failedDetail = await history.get(failed.id);
  assert.equal(failedDetail.status, 'failed');
  assert.equal(failedDetail.error, 'Failure using [REDACTED]');
  assert.equal((await history.get(cancelled.id)).status, 'cancelled');
  assert.doesNotMatch(JSON.stringify(failedDetail), /secret-key/);
});

test('reports missing details without hiding other history and allows deleting the incomplete entry', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'script-request-incomplete-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new Store(root);
  await store.init();
  const history = new ScriptRequestHistory(store, redact);
  const saved = await history.track('review', 'Incomplete review', {}, async () => ({ changed: 0 }));
  const intact = await history.track('review', 'Intact review', {}, async () => ({ changed: 0 }));
  await unlink(path.join(root, 'script-request-history', `${saved.id}.detail.json`));
  const entries = await history.list();
  assert.equal(entries.find(entry => entry.id === saved.id)?.detailsMissing, true);
  assert.equal(entries.find(entry => entry.id === intact.id)?.detailsMissing, undefined);
  await history.remove(saved.id);
  assert.deepEqual((await history.list()).map(entry => entry.id), [intact.id]);
});

test('surfaces persistence failures before and after an operation, and recovers a completed detail', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'script-request-save-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new Store(root);
  await store.init();
  const history = new ScriptRequestHistory(store, redact);
  const save = store.save.bind(store);
  let calls = 0;
  store.save = async (relative, value, jobId) => {
    calls++;
    if (calls === 1) throw new Error('Disk unavailable');
    return save(relative, value, jobId);
  };
  let executed = false;
  await assert.rejects(history.track('tags', 'Blocked', {}, async () => { executed = true; }), /operation was not started/);
  assert.equal(executed, false);
  assert.deepEqual(await history.list(), []);

  calls = 0;
  store.save = async (relative, value, jobId) => {
    calls++;
    if (calls === 4) throw new Error('Could not update summary');
    return save(relative, value, jobId);
  };
  await assert.rejects(history.track('script-save', 'Saved file', {}, async () => {
    executed = true;
    return { path: 'already-created.txt' };
  }), /operation finished.*could not be saved.*Output files may already exist/);
  assert.equal(executed, true);
  store.save = save;
  const [recovered] = await history.list();
  assert.equal(recovered.status, 'completed');
  assert.deepEqual((await history.get(recovered.id)).output, { path: 'already-created.txt' });
});

test('details render original, updated text, and AI reasons without interpreting script HTML', () => {
  const record: ScriptRequestRecord = {
    id: '16720a50-0568-4ea6-9aa4-c0437ac883e3', kind: 'review', title: 'Review example',
    status: 'completed', startedAt: '2026-11-30T12:00:00.000Z', finishedAt: '2026-11-30T12:01:00.000Z',
    input: { path: 'example.csv' }, output: {
      changed: 1, changes: [{ location: 'Line 2, Content', original: '<script>wrong</script>',
        revised: 'Correct wording', reason: 'Makes the grammar natural.' }],
    },
  };
  const html = renderToStaticMarkup(createElement(ScriptRequestDetails, {
    record, onBack: () => {}, onRefresh: () => {}, onDelete: () => {}, deleting: false,
  }));
  assert.match(html, /Case 1 · Line 2, Content/);
  assert.match(html, /Original/);
  assert.match(html, /&lt;script&gt;wrong&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>wrong<\/script>/);
  assert.match(html, /Updated/);
  assert.match(html, /Correct wording/);
  assert.match(html, /AI&#x27;s reason/);
  assert.match(html, /Makes the grammar natural/);
  assert.match(html, /not independently verified/);
});

test('history API records tag, improvement and save operations across app restarts', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'script-request-api-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  if (!address || typeof address === 'string') assert.fail('Expected a local TCP address.');
  const scriptFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    const content = body.messages[0].content.includes('Choose a natural delivery style')
      ? { styles: ['calm'] } : { suggestion: 'A clearer brief.' };
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }] });
  };
  const options = {
    dataDir: path.join(root, 'data'), port: address.port, endpoint: 'https://script-test.openai.azure.com',
    key: 'secret-key', scriptDeployment: 'text-default', scriptFetch,
  };
  const initial = await createApp(options);
  initial.app.use(initial.errors);
  server.on('request', initial.app);
  const base = `http://127.0.0.1:${address.port}/api/script-generation`;
  const post = (route: string, value: unknown) => fetch(`${base}/${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
  });
  const inspected = await post('tags/inspect', { source: { type: 'text', name: 'one', text: '[calm] Hello.' } });
  assert.equal(inspected.status, 200);
  const removed = await post('tags', { action: 'remove', source: { type: 'text', name: 'one', text: '[calm] Hello.' } });
  assert.equal(removed.status, 200);
  assert.equal((await removed.json())[0].text, 'Hello.');
  const added = await post('tags', { action: 'add', consent: true, source: { type: 'text', name: 'two', text: 'Hello.' } });
  assert.equal(added.status, 200);
  assert.equal((await added.json())[0].text, '[calm] Hello.');
  const improved = await post('improve-brief', { prompt: 'A brief.', style: '', speakers: 1, consent: true });
  assert.deepEqual(await improved.json(), { suggestion: 'A clearer brief.' });
  const exportRequest = { directory: root, style: 'demo', speakers: 1,
    scripts: [{ locale: 'en-US', utterances: [{ speaker: 1, text: 'Hello.' }] }] };
  assert.equal((await post('save', exportRequest)).status, 200);
  assert.equal((await post('save', exportRequest)).status, 200);
  const recordingSave = await fetch(`http://127.0.0.1:${address.port}/api/recording-script/save`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      directory: root, name: 'Recording', recordedRole: 'Agent', format: 'txt',
      scripts: [{ locale: 'en-US', rows: [{ id: '1', scenario: 'Support', turn: 1, role: 'Agent',
        content: 'Hello.', tone: 'Calm', wordCount: 1 }] }],
    }),
  });
  assert.equal(recordingSave.status, 200);

  const restarted = await createApp(options);
  restarted.app.use(restarted.errors);
  server.removeListener('request', initial.app);
  server.on('request', restarted.app);
  const list = await (await fetch(`${base}/history`)).json() as ScriptRequestSummary[];
  for (const kind of ['tag-inspection', 'tags', 'improve-brief', 'script-save', 'recording-save'])
    assert.ok(list.some(item => item.kind === kind), `Missing ${kind} history`);
  assert.ok(list.some(item => item.kind === 'script-save' && item.status === 'failed'));
  const tag = list.find(item => item.title === 'Add script tags');
  assert.ok(tag);
  const tagDetail = await (await fetch(`${base}/history/${tag.id}`)).json();
  assert.deepEqual(tagDetail.output.files[0].changes, [{ line: 1, original: 'Hello.', revised: '[calm] Hello.' }]);
  assert.doesNotMatch(JSON.stringify(tagDetail), /secret-key/);
  const tagDownload = await fetch(`${base}/history/${tag.id}/exports/0`);
  assert.equal(tagDownload.status, 200);
  assert.match(tagDownload.headers.get('Content-Disposition') ?? '', /two_Tags\.txt/);
  assert.equal(await tagDownload.text(), '[calm] Hello.');
  const savedRecording = list.find(item => item.kind === 'recording-save');
  assert.ok(savedRecording);
  const recordingDownload = await fetch(`${base}/history/${savedRecording.id}/exports/0`);
  assert.equal(recordingDownload.status, 200);
  assert.match(await recordingDownload.text(), /1\tSupport\t1\tAgent\tHello\.\tCalm\t1/);
  const source = path.join(root, 'Review.txt');
  const reviewPath = path.join(root, 'Review_Reviewed.txt');
  await writeFile(reviewPath, 'Exact reviewed copy.');
  const history = new ScriptRequestHistory(restarted.store, redact);
  const review = await history.track('review', 'Review script', { path: source }, async () => ({
    source, path: reviewPath, changes: [{ original: 'Before', revised: 'Exact reviewed copy.' }],
  }));
  assert.equal(await (await fetch(`${base}/history/${review.id}/exports/0`)).text(), 'Exact reviewed copy.');
  await unlink(reviewPath);
  assert.equal((await fetch(`${base}/history/${review.id}/exports/0`)).status, 404);
  assert.deepEqual(await (await fetch(`${base}/history/${review.id}/exports/1`)).json(),
    [{ original: 'Before', revised: 'Exact reviewed copy.' }]);
  const bulk = await post('history/exports', { ids: [tag.id, savedRecording.id, review.id] });
  assert.equal(bulk.status, 200);
  assert.equal(bulk.headers.get('X-Skipped-Outputs'), '1');
  const zip = await JSZip.loadAsync(await bulk.arrayBuffer());
  assert.equal(await zip.file('1_Add_script_tags/two_Tags.txt')?.async('string'), '[calm] Hello.');
  assert.match(await zip.file('2_Save_recording_scripts/en-US_Recording.txt')?.async('string') ?? '', /1\tSupport\t1\tAgent\tHello\./);
  assert.match(await zip.file('Skipped outputs.txt')?.async('string') ?? '', /Review_Reviewed\.txt is missing/);
  assert.equal((await post('history/exports', { ids: [tag.id, tag.id] })).status, 400);
  const brief = list.find(item => item.kind === 'improve-brief');
  assert.ok(brief);
  const briefDetail = await (await fetch(`${base}/history/${brief.id}`)).json();
  assert.equal(briefDetail.input.prompt, 'A brief.');
  assert.equal(briefDetail.output.suggestion, 'A clearer brief.');
  await unlink(path.join(options.dataDir, 'script-request-history', `${tag.id}.detail.json`));
  const incompleteList = await (await fetch(`${base}/history`)).json() as ScriptRequestSummary[];
  assert.equal(incompleteList.find(item => item.id === tag.id)?.detailsMissing, true);
  assert.ok(incompleteList.some(item => item.id === brief.id && !item.detailsMissing));
  assert.equal((await fetch(`${base}/history/${tag.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await fetch(`${base}/history/${tag.id}`)).status, 404);
  assert.equal((await fetch(`${base}/history/not-a-uuid`)).status, 400);
});
