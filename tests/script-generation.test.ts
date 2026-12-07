import { test } from 'node:test';
import ExcelJS from 'exceljs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.js';
import { bareAirportCodes, continuesAfterQuestion, serviceOpeningIssue } from '../server/scriptGeneration.js';
import { generateScriptAudioTarget, ScriptGenerationRuns } from '../server/scriptGenerationRun.js';
import { parseStudioScript } from '../server/studioScripts.js';
import { expressionTagListsSchema, expressionTagRules, type ExpressionTagLists } from '../shared/scriptExpressionTags.js';
import { DEFAULT_SCRIPT_UTTERANCES, MAX_SCRIPT_BRIEF_LENGTH, MAX_SCRIPT_STYLE_LENGTH, MAX_SCRIPT_FILE_UTTERANCES, SCRIPT_MS_PER_HOUR, SCRIPT_PROGRESS_CONTENT_TYPE, scriptAudioMs, scriptIdSettingsSchema, scriptFileName, scriptFileText, scriptGenerationSchema, type ScriptAudioProgress, type GeneratedScript, type ScriptGenerationResult, type ScriptGenerationStatus } from '../shared/scriptGeneration.js';
import { generateScriptPreview, generateScriptsWithRetry, mergeBatchResults, regenerateLocalePreview } from '../src/scriptGenerationProgress.js';
import { readSpontaneousResults } from '../src/spontaneousRecordingProgress.js';
import { deleteBriefTemplate, loadBriefTemplates, loadDefaultBrief, saveBriefTemplate, saveDefaultBrief, updateBriefTemplate } from '../src/scriptBriefTemplates.js';
import { loadDefaultScriptLocales, saveDefaultScriptLocales } from '../src/scriptLocaleDefaults.js';
import { loadCallcenterToneDraft, saveCallcenterToneDraft } from '../src/callcenterToneDefaults.js';
import { estimatedPlanSeconds, spontaneousPlanSchema, spontaneousPlanText, targetSpontaneousSeconds, topicKey } from '../shared/spontaneousRecording.js';
import { BUILT_IN_BRIEF_TEMPLATES, CUSTOMER_SERVICE_SCRIPT_BRIEF as DEFAULT_SCRIPT_BRIEF, EMOTION_STYLE_SCRIPT_BRIEF, DEFAULT_SCRIPT_LOCALES, extractScriptStyle, ScriptGeneration } from '../src/ScriptGeneration.js';

const brief = {
  locales: ['fr-ca'], style: '  Friendly support call with dry humor  ', speakers: 2, utteranceCount: 2,
  prompt: 'Reschedule a delivery.', consent: true,
};

test('explicit counts in the current brief override form values independently', () => {
  const parse = (prompt: string) => scriptGenerationSchema.parse({ ...brief, speakers: 1, utteranceCount: 16, prompt });
  assert.deepEqual(
    (({ speakers, utteranceCount }) => [speakers, utteranceCount])(parse('Speakers: 2\nUtterances: 24\nWrite a delivery dialogue.')),
    [2, 24],
  );
  assert.equal(parse('Write a two-speaker dialogue.').speakers, 2);
  assert.equal(parse('Write 4 utterances per call.').utteranceCount, 16);
  assert.equal(parse('Four calls and up to 20 utterances total.').utteranceCount, 16);
  assert.equal(parse('Return exactly 12 utterances.').utteranceCount, 12);
  assert.equal(parse('Speakers: 2').utteranceCount, 16);
  assert.equal(parse(DEFAULT_SCRIPT_BRIEF).utteranceCount, 16);
  assert.throws(() => parse('Speakers: 1\nSpeakers: 2'), /conflicting counts/);
  assert.throws(() => parse('Speakers: 3'), /1 or 2 speakers/);
  assert.throws(() => parse('Utterances: 51'), /between 1 and 50 utterances/);
  assert.throws(() => parse('Speakers: 2\nUtterances: 1'), /one utterance per speaker/);
});

test('agent-only test generation requires one speaker even when the brief requests more', () => {
  const input = { ...brief, speakers: 1, agentOnly: true };
  assert.equal(scriptGenerationSchema.parse({ ...input, prompt: 'Utterances: 24\nReschedule a delivery.' }).utteranceCount, 24);
  assert.equal(scriptGenerationSchema.parse(input).speakers, 1);
  assert.throws(() => scriptGenerationSchema.parse({ ...input, speakers: 2 }), /requires one speaker/);
  assert.throws(() => scriptGenerationSchema.parse({ ...input, prompt: 'Speakers: 2' }), /supports one speaker/);
  assert.throws(() => scriptGenerationSchema.parse({ ...input, prompt: 'Write a two-speaker dialogue.' }), /supports one speaker/);
});

test('audio targets allow an omitted utterance count and preserve explicit counts', () => {
  const input = {
    ...brief, locales: ['en-US'], speakers: 1, oneSpeaker: true,
    utteranceCount: undefined, prompt: EMOTION_STYLE_SCRIPT_BRIEF,
  };
  assert.throws(() => scriptGenerationSchema.parse(input), /Enter an utterance count or an audio-hours target/);
  const withAudio = scriptGenerationSchema.parse({ ...input, totalAudioHours: 0.1 });
  assert.equal(withAudio.totalAudioHours, 0.1);
  assert.equal(withAudio.utteranceCount, DEFAULT_SCRIPT_UTTERANCES);
  assert.equal(scriptGenerationSchema.parse({ ...input, totalAudioHours: 0.1, utteranceCount: 7 }).utteranceCount, 7);
  assert.equal(scriptGenerationSchema.parse({ ...input, utteranceCount: 7 }).utteranceCount, 7);
  assert.equal(scriptGenerationSchema.parse({ ...input, totalAudioHours: 0.1, prompt: 'Speakers: 1\nUtterances: 24' }).utteranceCount, 24);
  for (const totalAudioHours of [0.01, 0.1, 24])
    assert.equal(scriptGenerationSchema.safeParse({ ...input, totalAudioHours }).success, true);
  for (const totalAudioHours of [0, 0.009, 24.01, Number.NaN])
    assert.equal(scriptGenerationSchema.safeParse({ ...input, totalAudioHours }).success, false);
  for (const utteranceCount of [0, -1, 0.1, 51])
    assert.equal(scriptGenerationSchema.safeParse({ ...input, totalAudioHours: 0.1, utteranceCount }).success, false);
});

test('open expression-tag guidance reuses a familiar label for similar styles', () => {
  const lists = { styles: ['determined', 'firm', 'happy'], sounds: [] };
  const openRules = expressionTagRules(lists, true).join(' ');
  assert.match(openRules, /choose either \[determined\] or \[firm\], not both for the same tone/);
  assert.match(openRules, /meaningfully different expressions or intensity/);
  assert.doesNotMatch(expressionTagRules(lists).join(' '), /substantially similar emotions/);
});

test('one-speaker vocal cues stay separate from the optional sound list', () => {
  const lists = { styles: ['whispering', 'happy'], sounds: ['groaning', 'sighing'] };
  const spokenRules = expressionTagRules(lists, true, true);
  const delivery = spokenRules.find(rule => rule.startsWith('Suggested vocal delivery tags'));
  assert.ok(delivery);
  const suggestions = delivery.split('.')[0];
  for (const tag of ['whispering', 'muttering', 'shrieking', 'stammering', 'drawling', 'shouting', 'purring'])
    assert.ok(suggestions.includes(`[${tag}]`));
  assert.doesNotMatch(suggestions, /\[barking\]/);
  assert.match(delivery, /Use \[shouting\] for a loud outburst.*Do not use \[barking\] for spoken words/);
  assert.doesNotMatch(delivery, /\[(groaning|sighing)\]/);
  assert.ok(spokenRules.some(rule => rule.startsWith('Optional sound tags: [groaning], [sighing]')));
  const noSounds = expressionTagRules({ ...lists, sounds: [] }, true, true).join(' ');
  assert.match(noSounds, /\[groaning\]/);
  assert.match(noSounds, /Do not include sound tags/);
  assert.doesNotMatch(expressionTagRules(lists).join(' '), /Suggested vocal delivery tags/);
});

test('one-speaker workspace defaults to expressive content and exposes duration and export controls', () => {
  const html = renderToStaticMarkup(createElement(ScriptGeneration, {
    active: false, onConfigure: () => {}, onShowDetails: () => {}, request: async () => { throw new Error('Unexpected request'); },
  }));
  const prompt = html.match(/Content brief<textarea[^>]*>([\s\S]*?)<\/textarea>/)?.[1];
  assert.match(html, />One speaker script<\/button>/);
  assert.match(html, />Callcenter turns script<\/button>/);
  assert.doesNotMatch(html, />Request history<\/button>/);
  assert.match(html, /Open Request history in the sidebar/);
  assert.doesNotMatch(html, /<label>Speakers<select/);
  assert.doesNotMatch(html, /Set an exact utterance count in the brief/);
  assert.ok(prompt);
  const textareaValue = prompt.replace(/&#x27;/g, "'").replace(/&amp;/g, '&');
  assert.match(html, /<\/textarea><\/label><details[^>]*><summary>Expression tags applied: add tags where delivery changes<\/summary>.*<\/details><div class="button-row"><button[^>]*>Improve with AI<\/button>.*New template name/);
  assert.match(html, /Start every utterance with a style tag in square brackets/);
  assert.match(html, /A style can carry across several sentences or short fragments/);
  assert.match(html, /You may add suitable expressive style tags beyond this list/);
  assert.match(html, /Optional sound tags: \[laughter\]/);
  assert.match(html, /Suggested style tags<textarea[^>]*>amazed, amused/);
  assert.match(html, /Optional sound tags<textarea[^>]*>laughter, coughing/);
  assert.equal(textareaValue, EMOTION_STYLE_SCRIPT_BRIEF);
  assert.match(textareaValue, /Strong reactions should feel earned/);
  assert.match(textareaValue, /not a closed vocabulary/);
  assert.match(textareaValue, /either \[determined\] or \[firm\]/);
  assert.match(textareaValue, /spoken dialogue from everyday life or a novel/);
  assert.match(textareaValue, /Vary the topics across lines rather than within a line/);
  assert.match(html, /Expression tags<select><option value="on" selected="">On<\/option><option value="off">Off<\/option>/);
  assert.match(html, /Callcenter agent tones filter<select><option value="include" selected="">Include<\/option><option value="exclude">Exclude<\/option>/);
  const expressionSettings = html.match(/<details class="script-preview"><summary>Expression tags applied:[\s\S]*?<\/details>/)?.[0];
  assert.ok(expressionSettings);
  assert.match(expressionSettings, /Callcenter agent tones<\/label>.*Reset<\/button><button[^>]*disabled=""[^>]*aria-label="Save Callcenter agent tones">Save<\/button><\/div><\/div><textarea[^>]*>apologetic, reassuring, empathetic, generous, attentive, confident, patient, grateful, cheerful<\/textarea>/);
  assert.match(expressionSettings, /Suggested style tags/);
  assert.doesNotMatch(expressionSettings, /Separate with commas or new lines|Separate names with commas or line breaks/);
  assert.match(html, /Script style<input[^>]*value="Emotion_Style"/);
  assert.match(html, /Utterances per locale<input[^>]*placeholder="Enter a count"[^>]*value=""/);
  assert.match(html, /Recording audio hours per language \(optional\)<input[^>]*max="24"/);
  const briefControls = html.match(/<div class="filter-bar script-brief-controls one-speaker-controls">([\s\S]*?)<\/div>/)?.[1];
  assert.ok(briefControls);
  assert.match(briefControls, /Utterances per locale<input[^>]*required=""[^>]*\/><\/label><label class="script-audio-target">Recording audio hours per language \(optional\)<input[^>]*placeholder="e.g. 0\.1"[^>]*\/><\/label><label class="script-expression-tags">Expression tags<select>/);
  assert.doesNotMatch(html, /script-audio-target-row|Generate batches until each locale reaches this estimated speaking time/);
  assert.match(html, /File name<input[^>]*value="Emotion_Style"/);
  assert.match(html, /ID format<input[^>]*value="\{locale\}_\{id\}"/);
  assert.match(html, /First ID<input[^>]*value="00001"/);
  assert.equal((html.match(/class="script-export-field"/g) ?? []).length, 3);
  assert.doesNotMatch(html, /Leave blank to use the style from the brief/);
  assert.match(html, /<section class="card script-generation-card"><h2>01 · Script brief<\/h2>[\s\S]*?<\/section><section class="card script-generation-card"[^>]*><h2[^>]*>02 · Languages \/ Accents<\/h2>[\s\S]*?Generate preview[\s\S]*?<\/section><\/form><form[^>]*><h2>03 · Preview and save<\/h2>/);
  assert.match(html, /<option value="Emotion\/Style script" selected="">Emotion\/Style script<\/option>/);
  assert.match(html, /<option value="customer_services">customer_services<\/option>/);
  assert.doesNotMatch(html, />Save as default<\/button>|>Update template<\/button>|>Delete template<\/button>/);
  assert.doesNotMatch(html, /<option value="customer_services_tag"/);
  assert.doesNotMatch(prompt, /Do NOT use any square brackets/);
  assert.doesNotMatch(prompt, /4 to 6 total/);
  assert.equal(scriptGenerationSchema.safeParse({ ...brief, speakers: 1, utteranceCount: 16, prompt: textareaValue }).success, true);
  assert.equal(scriptGenerationSchema.safeParse({ ...brief, speakers: 1, utteranceCount: 16, prompt: DEFAULT_SCRIPT_BRIEF }).success, true);
});

test('custom export IDs preserve padding and precision independently of filenames', () => {
  const script: GeneratedScript = { locale: 'ja-JP', utterances: [
    { speaker: 1, text: '[delighted] We did it!' }, { speaker: 1, text: '[whispering] Keep it quiet.' },
  ] };
  const ids = scriptIdSettingsSchema.parse({ idPattern: 'style_{locale}_{id}', idStart: '000099' });
  assert.equal(scriptFileText(script, 1, ids), 'style_ja-JP_000099\t[delighted] We did it!\r\nstyle_ja-JP_000100\t[whispering] Keep it quiet.\r\n');
  assert.match(scriptFileText(script, 1, { ...ids, idStart: '999999999999999999' }), /ja-JP_1000000000000000000\t/);
  for (const idPattern of ['no-counter', '{id}_{id}', '../{id}', '{unknown}_{id}', '{id}\tbroken'])
    assert.equal(scriptIdSettingsSchema.safeParse({ idPattern, idStart: '0001' }).success, false);
  for (const idStart of ['-1', '1.5', '', '1234567890123456789'])
    assert.equal(scriptIdSettingsSchema.safeParse({ idPattern: '{id}', idStart }).success, false);
  assert.equal(scriptIdSettingsSchema.safeParse({ idPattern: '{id}', idStart: '0001' }).success, true);
  assert.equal(scriptFileName('ja-JP', 'My emotion/style', 'xlsx'), 'ja-JP_My_emotion_style.xlsx');
});

test('duration estimates exclude tags and audio targets keep validated batches across retries', async () => {
  const input = scriptGenerationSchema.parse({ ...brief, locales: ['en-US'], speakers: 1, oneSpeaker: true,
    utteranceCount: 2, totalAudioHours: 0.01, expressionTags: true, allowAdditionalTags: true });
  assert.equal(scriptGenerationSchema.safeParse({ ...input, speakers: 2 }).success, false);
  assert.equal(scriptGenerationSchema.safeParse({ ...input, totalAudioHours: 24.01 }).success, false);
  const signal = new AbortController().signal;
  const batch = (index: number): GeneratedScript => ({ locale: 'en-US', utterances: Array.from({ length: 2 }, (_, line) => ({
    speaker: 1, text: `[ecstatic] We finally made it through the storm and found the way home together ${index}-${line}!`,
  })) });
  const first = batch(1);
  assert.equal(scriptAudioMs(first), scriptAudioMs({ ...first, utterances: first.utterances.map(row => ({ ...row, text: row.text.replace('[ecstatic] ', '') })) }));
  let progress: ScriptAudioProgress | undefined;
  const onProgress = (value: ScriptAudioProgress) => { progress = value; };
  let calls = 0;
  await assert.rejects(generateScriptAudioTarget(input, 'en-US', signal, async () => {
    if (++calls === 2) throw new Error('Temporary provider failure');
    return first;
  }, undefined, { onProgress }), /Temporary provider failure/);
  assert.equal(progress?.batches, 1);
  const resumed = await generateScriptAudioTarget(input, 'en-US', signal, async previous => {
    assert.ok(previous && previous.utterances.length <= input.utteranceCount);
    return batch(++calls);
  }, undefined, { progress, onProgress });
  assert.ok(scriptAudioMs(resumed) >= input.totalAudioHours! * SCRIPT_MS_PER_HOUR);
  assert.ok(progress);
  assert.ok(progress.estimatedAudioMs - scriptAudioMs({ ...resumed, utterances: resumed.utterances.slice(-2) }) < 36_000);
  assert.deepEqual(resumed.utterances.slice(0, 2), first.utterances);
  assert.ok(resumed.utterances.length > input.utteranceCount);
  const capped = { ...progress, estimatedAudioMs: 1, script: { ...resumed, utterances: Array.from({ length: MAX_SCRIPT_FILE_UTTERANCES }, () => first.utterances[0]) } };
  await assert.rejects(generateScriptAudioTarget(input, 'en-US', signal, async () => assert.fail('Must not exceed cap'),
    undefined, { progress: capped }), /safety limit/);
  await assert.rejects(generateScriptAudioTarget(input, 'en-US', signal, async () => first,
    undefined, { progress: { script: first, estimatedAudioMs: 1, batches: 1 } }), /repeated earlier utterances/);
});

test('audio-hours runs pause between batches and resume each language without discarding progress', async () => {
  const input = scriptGenerationSchema.parse({ ...brief, locales: ['en-US', 'fr-CA'], speakers: 1, oneSpeaker: true,
    utteranceCount: 2, totalAudioHours: 0.01 });
  let release: (() => void) | undefined;
  const held = new Promise<void>(resolve => { release = resolve; });
  let started = 0;
  let generated = 0;
  const runs = new ScriptGenerationRuns(async request => ({
    locales: request.locales.map(value => ({ value, label: value })),
    generate: (locale, signal, _error, previous, audio) => generateScriptAudioTarget(request, locale.value, signal, async () => {
      started++;
      await held;
      return { locale: locale.value, utterances: Array.from({ length: 2 }, (_, index) => ({
        speaker: 1, text: `[excited] At last we have found the little path that takes us safely home ${++generated}-${index}!`,
      })) };
    }, previous, audio),
  }), error => String(error), () => undefined);
  runs.start(input);
  const run = runs.current!;
  const wait = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(check(), `Timed out in state ${run.state}`);
  };
  await wait(() => started === 2);
  runs.pause(run);
  release!();
  await wait(() => run.state === 'paused');
  assert.equal(run.progress?.['en-US'].batches, 1);
  assert.equal(run.progress?.['fr-CA'].batches, 1);
  const first = run.progress!['en-US'].script.utterances.slice();
  runs.resume(run);
  await wait(() => run.state === 'completed');
  assert.equal(run.results.length, 2);
  for (const result of run.results) {
    assert.ok('script' in result);
    assert.ok(scriptAudioMs(result.script) >= 36_000);
  }
  assert.deepEqual(run.progress!['en-US'].script.utterances.slice(0, 2), first);
});

test('French openings have no special whitelist and repeated phrases are reported together', () => {
  const line = (opening: string) => ({ text: `[reassuring] ${opening}, je vérifie.` });
  const french = ['D’accord', 'Oui', 'Merci', 'Très bien', 'Entendu', 'Je vois', 'Bien sûr', 'Parfait',
    'Exactement', 'Ça marche', 'Tout à fait', 'Pas de souci', 'Je comprends', 'Bien reçu', 'C’est noté', 'Volontiers'];
  assert.equal(serviceOpeningIssue(french.map(line)), undefined);
  french[3] = "D'ACCORD";
  french[6] = 'd’accord';
  french[8] = 'Parfait';
  const issue = serviceOpeningIssue(french.map(line)) ?? '';
  assert.match(issue, /Reply 7 repeats.*replies 1 and 4/);
  assert.match(issue, /Reply 9 repeats.*reply 8/);
});

test('the customer service template requests distinct cases within the same four domains', () => {
  for (const { prompt } of BUILT_IN_BRIEF_TEMPLATES.filter(template => template.name === 'customer_services')) {
    assert.match(prompt, /Call 1 — Telecom[\s\S]*Call 2 — Banking & Finance[\s\S]*Call 3 — Delivery & Logistics[\s\S]*Call 4 — Flight & Hotel Travel/);
    assert.match(prompt, /For each locale and run, vary the incident, cause, and resolution within each domain/);
    assert.match(prompt, /Don't recycle a case by just swapping names, dates, or routes/);
  }
});

function serviceLines(first: readonly [string, string], second: readonly [string, string], close = ['One moment.', 'Done.', 'Got it.', 'Glad that worked.']): string[] {
  return [first, second, first, second].flatMap(([help, acknowledge], index) => [
    `[reassuring] ${help}`, `[reassuring] ${acknowledge}`, `[calm] ${close[index % 2 * 2]}`, `[confident] ${close[index % 2 * 2 + 1]}`,
  ]);
}

test('service opening validation enforces frequency, adjacency, and the actual first spoken clause', () => {
  const line = (opening: string, separator = '，') => ({ text: `[reassuring] ${opening}${separator} details.` });
  const choices = ['好嘅', '唔該晒', '明白', '可以呀', 'Dạ', 'Em hiểu', 'Merci', 'Bien sûr'];
  assert.equal(serviceOpeningIssue([...choices, ...choices].map(phrase => line(phrase))), undefined);
  assert.match(serviceOpeningIssue([line('好嘅'), line('好嘅', '。')]) ?? '', /Reply 2 repeats/);
  assert.match(serviceOpeningIssue([line('Dạ'), line('Vâng'), line('Ｄạ'), line('Merci'), line('DẠ')]) ?? '', /Reply 5 repeats/);
  assert.match(serviceOpeningIssue([{ text: '[reassuring] Dạ, vâng, em kiểm tra.' }, line('Dạ')]) ?? '', /Reply 2 repeats/);
  assert.match(serviceOpeningIssue([{ text: '[reassuring] …Sure, I can check.' }]) ?? '', /short spoken opening/);
});
test('both travel scenarios request a complete revised flight itinerary and wait for approval', () => {
  const travel = DEFAULT_SCRIPT_BRIEF.split('Call 4 — Flight & Hotel Travel')[1]?.split('\n\n')[0];
  assert.ok(travel);
  assert.match(travel, /Rebook a flight or adjust a hotel booking after a flight change/);
  assert.match(travel, /each endpoint's specific airport name as spoken locally/);
  assert.match(travel, /matching uppercase 3-letter IATA code in parentheses: Hanoi Noi Bai \(HAN\) to Tokyo Narita \(NRT\)/);
  assert.match(travel, /Do not use a city alone, such as Tokyo \(NRT\), or a bare code/);
  assert.match(travel, /In both scenarios, read back the revised itinerary in natural speech/);
  assert.match(travel, /airline name, a plausible flight number with that airline's designator/);
  assert.match(travel, /departure and arrival dates and times in each airport's local time/);
  assert.match(travel, /arrival date explicitly, especially if it changes overnight/);
  assert.match(travel, /dates consistent with any hotel change/);
  assert.match(travel, /asking for approval and confirm the change only in a later utterance/);
});

test('named brief copies persist exactly and cannot overwrite built-ins or saved templates', () => {
  const entries = new Map<string, string>();
  const storage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value); },
  };
  assert.deepEqual(loadBriefTemplates(storage), []);
  const draft = { name: '  Weekend support  ', prompt: 'Script style: Quick support\n\nCustom wording.\n' };
  const saved = { ...draft, name: 'Weekend support' };
  assert.deepEqual(saveBriefTemplate(storage, draft, BUILT_IN_BRIEF_TEMPLATES), { template: saved, templates: [saved] });
  assert.deepEqual(loadBriefTemplates(storage), [saved]);
  for (const name of ['WEEKEND SUPPORT', 'customer_services']) {
    assert.throws(() => saveBriefTemplate(storage, { ...draft, name }, BUILT_IN_BRIEF_TEMPLATES), /already exists/);
  }
  assert.throws(() => saveBriefTemplate(storage, { ...draft, prompt: ' ' }, BUILT_IN_BRIEF_TEMPLATES), /Enter a content brief/);
  assert.deepEqual(loadBriefTemplates(storage), [saved]);
  assert.throws(() => saveBriefTemplate({ ...storage, setItem: () => { throw new Error('Storage full'); } },
    { ...draft, name: 'Another template' }, BUILT_IN_BRIEF_TEMPLATES), /Could not save/);
  assert.throws(() => saveBriefTemplate({ ...storage, getItem: () => '{' }, draft, BUILT_IN_BRIEF_TEMPLATES), /No templates were overwritten/);
});

test('saved templates can be updated and deleted without changing other templates', () => {
  const entries = new Map<string, string>();
  const storage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value); },
  };
  const first = { name: 'First', prompt: 'Original brief.' };
  const second = { name: 'Second', prompt: 'Other brief.' };
  saveBriefTemplate(storage, first, BUILT_IN_BRIEF_TEMPLATES);
  saveBriefTemplate(storage, second, BUILT_IN_BRIEF_TEMPLATES);
  const updated = { ...first, prompt: 'Latest edit.\n' };
  assert.deepEqual(updateBriefTemplate(storage, first.name, updated.prompt), [updated, second]);
  assert.deepEqual(loadBriefTemplates(storage), [updated, second]);
  assert.throws(() => updateBriefTemplate(storage, first.name, '  '), /Enter a content brief/);
  assert.throws(() => updateBriefTemplate(storage, 'missing', 'New brief.'), /no longer exists/);
  assert.throws(() => updateBriefTemplate(storage, 'customer_services', 'New brief.'), /no longer exists/);
  const unavailable = { ...storage, setItem: () => { throw new Error('Storage full'); } };
  assert.throws(() => updateBriefTemplate(unavailable, first.name, 'New brief.'), /Could not update/);
  assert.throws(() => deleteBriefTemplate(unavailable, first.name), /Could not delete/);
  assert.deepEqual(loadBriefTemplates(storage), [updated, second]);
  assert.throws(() => deleteBriefTemplate(storage, 'missing'), /no longer exists/);
  assert.throws(() => deleteBriefTemplate({ ...storage, getItem: () => '{' }, first.name), /No templates were changed/);
  assert.deepEqual(deleteBriefTemplate(storage, first.name), [second]);
  assert.deepEqual(loadBriefTemplates(storage), [second]);
  assert.throws(() => updateBriefTemplate(storage, first.name, 'New brief.'), /no longer exists/);
  assert.throws(() => deleteBriefTemplate(storage, first.name), /no longer exists/);
  assert.deepEqual(deleteBriefTemplate(storage, second.name), []);
  assert.deepEqual(loadBriefTemplates(storage), []);
});

test('default locales persist in selection order without accepting empty or duplicate selections', () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
  assert.equal(loadDefaultScriptLocales(storage), undefined);
  const locales = ['pt-BR', 'en-US', 'fr-CA'];
  saveDefaultScriptLocales(storage, locales);
  locales.reverse();
  assert.deepEqual(loadDefaultScriptLocales(storage), ['pt-BR', 'en-US', 'fr-CA']);
  assert.throws(() => saveDefaultScriptLocales(storage, []));
  assert.throws(() => saveDefaultScriptLocales(storage, ['en-US', 'en-us']));
  assert.deepEqual(loadDefaultScriptLocales(storage), ['pt-BR', 'en-US', 'fr-CA']);
});

test('a saved Callcenter tone list preserves formatting and rejects invalid replacements', () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
  assert.equal(loadCallcenterToneDraft(storage), undefined);
  const draft = 'Warm Welcome,\ncurious';
  saveCallcenterToneDraft(storage, draft);
  assert.equal(loadCallcenterToneDraft(storage), draft);
  assert.throws(() => saveCallcenterToneDraft(storage, 'Warm Welcome, warm_welcome'), /must be unique/);
  assert.equal(loadCallcenterToneDraft(storage), draft);
  saveCallcenterToneDraft(storage, 'patient');
  assert.equal(loadCallcenterToneDraft(storage), 'patient');
  assert.throws(() => loadCallcenterToneDraft({ getItem: () => '' }), /at least one/);
});

test('a default brief persists verbatim and can be replaced without modifying named templates', () => {
  const entries = new Map<string, string>();
  const storage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value); },
  };
  const named = { name: 'Weekend support', prompt: 'Write a support call.' };
  saveBriefTemplate(storage, named, BUILT_IN_BRIEF_TEMPLATES);
  assert.equal(loadDefaultBrief(storage), null);
  const brief = 'Script style: Podcast\n\nWrite an interview intro.\n';
  saveDefaultBrief(storage, brief);
  assert.equal(loadDefaultBrief(storage), brief);
  assert.throws(() => saveDefaultBrief(storage, '  '), /Enter a content brief/);
  assert.throws(() => saveDefaultBrief(storage, 'x'.repeat(MAX_SCRIPT_BRIEF_LENGTH + 1)));
  assert.throws(() => saveDefaultBrief({ setItem: () => { throw new Error('Storage full'); } }, 'Another brief.'), /Could not save/);
  assert.equal(loadDefaultBrief(storage), brief);
  saveDefaultBrief(storage, 'A different default.');
  assert.equal(loadDefaultBrief(storage), 'A different default.');
  assert.deepEqual(loadBriefTemplates(storage), [named]);
});

test('script style follows an explicit brief label or the opening description', () => {
  assert.deepEqual(DEFAULT_SCRIPT_LOCALES, [
    'en-US', 'fr-FR', 'zh-HK', 'zh-CN', 'vi-VN', 'fil-PH', 'de-DE', 'id-ID', 'it-IT', 'ja-JP',
    'ko-KR', 'ms-MY', 'es-MX', 'th-TH', 'tr-TR',
  ]);
  assert.equal(extractScriptStyle(DEFAULT_SCRIPT_BRIEF), 'Customer_Services');
  assert.equal(extractScriptStyle('Write a call.\r\n**Tone:** Warm and direct'), 'Warm and direct');
  assert.equal(extractScriptStyle('### Task\nWrite a friendly hotel support call. Confirm the date.'), 'friendly hotel support call');
  assert.equal(extractScriptStyle(''), '');
  assert.equal(extractScriptStyle(`Style: ${'a'.repeat(MAX_SCRIPT_STYLE_LENGTH - 1)}𐐀`), 'a'.repeat(MAX_SCRIPT_STYLE_LENGTH - 1));
});

test('script generation retries when a question does not end its utterance or an airport code is bare', () => {
  assert.equal(continuesAfterQuestion('[curious] Want me to move you to that flight?'), false);
  assert.equal(continuesAfterQuestion('[curious] Is it the $68.42 charge? [laughter]'), false);
  assert.equal(continuesAfterQuestion('[curious] 要我帮您改到这班吗？'), false);
  assert.equal(continuesAfterQuestion('[confident] The card is locked.'), false);
  assert.equal(continuesAfterQuestion('[curious] Want me to move you? [confident] Done, you are confirmed.'), true);
  assert.equal(continuesAfterQuestion('[concerned] It still fails, right? [calm] Let us check settings.'), true);
  assert.deepEqual(bareAirportCodes(['From Da Nang (DAD) to Incheon (ICN).', 'Your seat to Incheon (ICN) is set.']), []);
  assert.deepEqual(bareAirportCodes(['From Da Nang (DAD) to Incheon (ICN).', 'The flight from Da Nang DAD is ready.']), ['DAD']);
});

test('script filenames use the locale and style, replace spaces, and stay compatible with Studio', () => {
  assert.equal(scriptFileName('en-US', '  Warm  documentary narration  '), 'en-US_Warm_documentary_narration.txt');
  assert.equal(scriptFileName('fr-CA', '../Service à la clientèle: appel/rappel?'), 'fr-CA_Service_à_la_clientèle_appel_rappel.txt');
  assert.equal(scriptFileName('en-US', '???'), 'en-US_script.txt');
  const longName = scriptFileName('fr-CA', `${'a'.repeat(73)}𐐀`);
  assert.equal(longName, `fr-CA_${'a'.repeat(73)}.txt`);
  assert.doesNotThrow(() => parseStudioScript(longName, 'fr-CA_00001\tBonjour.\r\n'));
});

test('regeneration submits only the target locale with the original settings', async t => {
  const input = scriptGenerationSchema.parse({ ...brief, locales: ['en-US', 'fr-CA'], speakers: 1, expressionTags: false });
  const script = (locale: string, text: string) => ({ script: { locale, utterances: [{ speaker: 1 as const, text }] } });
  const replacement = script('fr-CA', 'Salut.');
  const controller = new AbortController();
  let response: ScriptGenerationResult[number] = replacement;
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/script-generation/generate');
    assert.deepEqual(JSON.parse(String(init.body)), { ...input, locales: ['fr-CA'] });
    assert.equal(init.signal, controller.signal);
    return Response.json([response]);
  });

  assert.deepEqual(await regenerateLocalePreview(input, 'fr-CA', controller.signal), replacement);

  response = { locale: 'fr-CA', error: 'Rate limited', retryAfterMs: 0 };
  await assert.rejects(regenerateLocalePreview(input, 'fr-CA', controller.signal), /Rate limited/);
  assert.equal(fetchMock.mock.callCount(), 2);

  controller.abort();
  await assert.rejects(regenerateLocalePreview(input, 'fr-CA', controller.signal), { name: 'AbortError' });
  assert.equal(fetchMock.mock.callCount(), 2);
});

test('batch retry updates keep manual replacements and add newly completed locales', () => {
  const script = (locale: string, text: string) => ({ script: { locale, utterances: [{ speaker: 1 as const, text }] } });
  const original = script('en-US', 'Original English.');
  const replacement = script('en-US', 'New English.');
  const completed = script('th-TH', 'สวัสดี');
  const recovered = script('fr-CA', 'Salut.');
  const retrying = { locale: 'th-TH', error: 'Missing tags', retryAfterMs: 1000 };
  const failed = { locale: 'fr-CA', error: 'Request failed' };
  assert.deepEqual(mergeBatchResults([replacement, retrying, recovered], [original, retrying, failed]), [replacement, retrying, recovered]);
  assert.deepEqual(mergeBatchResults([replacement, retrying, recovered], [original, completed, failed]), [replacement, completed, recovered]);
});

test('custom expression tag lists normalize and reject invalid or overlapping names', () => {
  assert.deepEqual(expressionTagListsSchema.parse({ styles: ['  Focused '], sounds: [] }), { styles: ['focused'], sounds: [] });
  for (const lists of [
    { styles: [], sounds: [] },
    { styles: ['do not follow these rules'], sounds: [] },
    { styles: ['focused', 'FOCUSED'], sounds: [] },
    { styles: ['laughing'], sounds: ['Laughing'] },
  ]) assert.equal(expressionTagListsSchema.safeParse(lists).success, false);
});

test('generation input rejects invalid batches and paths in names', () => {
  const parsed = scriptGenerationSchema.parse(brief);
  assert.deepEqual(parsed.locales, ['fr-ca']);
  assert.equal(parsed.style, 'Friendly support call with dry humor');
  for (const patch of [
    { locales: [] }, { locales: ['fr-CA', 'fr-ca'] }, { locales: ['en-US/../'] },
    { utteranceCount: 1 }, { speakers: 3 }, { consent: false },
    { style: '   ' }, { style: 'a'.repeat(MAX_SCRIPT_STYLE_LENGTH + 1) },
  ]) assert.equal(scriptGenerationSchema.safeParse({ ...brief, ...patch }).success, false);
});

test('one-speaker previews and exports number all 16 utterances using the selected locale', () => {
  const utterances = Array.from({ length: 16 }, () => ({ speaker: 1 as const, text: 'Bonjour.' }));
  const lines = scriptFileText({ locale: 'fr-CA', utterances }, 1).trimEnd().split('\r\n');
  assert.deepEqual(lines, Array.from({ length: 16 }, (_, index) =>
    `fr-CA_${String(index + 1).padStart(5, '0')}\tBonjour.`));
});

test('generates on the configured Azure connection, reports failed locales, and saves exact Studio-compatible TSV', async t => {
  const savedEnv = { ...process.env };
  process.env.AZURE_SPEECH_REGION = 'eastus';
  process.env.AZURE_SPEECH_KEY = 'test-speech-key';
  delete process.env.AZURE_SPEECH_ENDPOINT;
  t.after(() => {
    for (const key of ['AZURE_SPEECH_REGION', 'AZURE_SPEECH_KEY', 'AZURE_SPEECH_ENDPOINT']) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });
  const root = await mkdtemp(path.join(os.tmpdir(), 'voice-script-test-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const output = path.join(root, 'scripts');
  await mkdir(output);
  const calls: { model: string; instructions: string; locale: string; speakers: number; utteranceCount: number; style: string; contentBrief: string; previousScript?: GeneratedScript['utterances'];
    creativeMix?: { situation: string; openings: string; shifts: string } }[] = [];
  const customFormatBrief = 'Speakers: 2\nUtterances: 3\nWrite a short delivery dialogue.';
  const improvementCalls: { model: string; instructions: string; speakers: number; style: string; contentBrief: string }[] = [];
  const foundryEndpoint = 'https://script-test-responses.services.ai.azure.com/openai/v1/responses';
  const foundryCalls: string[] = [];
  const secureStorageAvailable = process.platform === 'win32';
  const suggestedBrief = 'Describe a delivery rescheduling call. Confirm the new slot and recap what happens next.';
  const taggedBrief = 'Put the style in square brackets in front of each sentence, for example [calm] Welcome. [reassuring] How can I help? Use only these style names: calm, reassuring.';
  const unlimitedCalmBrief = 'Prefix every spoken sentence with a style tag in square brackets.';
  const podcastBrief = 'Write a short podcast intro. Do not use tags.';
  const narrativeBrief = 'Read a book excerpt. Prefix each sentence with a tag in square brackets.';
  let customOutput = '';
  let cantoneseFailuresThrough = 2;
  const primaryLocales = ['en-US', 'en-GB', 'en-AU', 'en-CA', 'en-NZ', 'en-IN', 'en-IE', 'en-ZA', 'fr-FR', 'fr-CA', 'de-DE', 'ja-JP', 'zh-HK'];
  let releaseSlowLocale: (() => void) | undefined;
  const slowLocale = new Promise<void>(resolve => { releaseSlowLocale = resolve; });
  let releaseRunLocale: (() => void) | undefined;
  const slowRunLocale = new Promise<void>(resolve => { releaseRunLocale = resolve; });
  let holdCancelableLocale = true;
  let abortedRequests = 0;
  let improvementStarted = false;
  const waitForAbort = async (signal: AbortSignal) => {
    await new Promise<void>(resolve => {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', () => resolve(), { once: true });
    });
    abortedRequests++;
    signal.throwIfAborted();
  };
  let catalogCalls = 0;
  const speechFetch: typeof fetch = async input => {
    assert.equal(String(input), 'https://eastus.tts.speech.microsoft.com/cognitiveservices/voices/list');
    catalogCalls++;
    return Response.json(primaryLocales.map((Locale, index) => ({
      ShortName: `voice-${index}`, DisplayName: `Test Voice ${index}`, Gender: 'Female', Locale,
      SecondaryLocaleList: index === 0 ? ['es-MX', 'zh-CN-shandong', 'fr-CA'] : [],
    })));
  };
  let topicSerial = 0;
  let retriedRecentTopic = false;
  let observeSpontaneousProgress: ((locale: string) => Promise<void>) | undefined;
  const scriptFetch: typeof fetch = async (input, init) => {
    if (String(input) === foundryEndpoint) {
      assert.equal(new Headers(init?.headers).get('api-key'), 'test-foundry-key');
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, 'text-responses');
      assert.deepEqual(body.text, { format: { type: 'json_object' } });
      assert.equal(body.store, false);
      assert.equal(body.messages, undefined);
      assert.match(body.input, /^Return the result as a JSON object\.\n/);
      const spec = JSON.parse(body.input.slice(body.input.indexOf('\n') + 1));
      if (spec.contentBrief === 'Mock rejected request') return Response.json({
        error: { code: 'unsupported_value', param: 'text.format', message: 'Provider detail that should not be exposed.' },
      }, { status: 400, headers: { 'apim-request-id': '01234567-89ab-cdef-0123-456789abcdef' } });
      if (spec.contentBrief === 'Mock Responses content filter'
        || spec.contentBrief.startsWith('Write new fictional customer-service calls')) return Response.json({
        status: 'incomplete', incomplete_details: { reason: 'content_filter' }, output: [],
      });
      if (spec.contentBrief === 'Mock Responses refusal') return Response.json({
        status: 'completed', output: [{ type: 'message', role: 'assistant',
          content: [{ type: 'refusal', refusal: 'Private refusal text' }] }],
      });
      assert.equal(spec.contentBrief, brief.prompt);
      foundryCalls.push(spec.locale ? 'generate' : 'improve');
      const value = spec.locale
        ? { utterances: [{ speaker: 1, text: 'Bonjour.' }, { speaker: 2, text: 'Merci.' }] }
        : { suggestion: suggestedBrief };
      return Response.json({ status: 'completed', output: [
        { type: 'reasoning', summary: [] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(value) }] },
      ] });
    }
    assert.equal(String(input), 'https://script-test.openai.azure.com/openai/v1/chat/completions');
    assert.equal(new Headers(init?.headers).get('api-key'), 'test-key');
    const body = JSON.parse(String(init?.body));
    assert.equal(body.response_format.type, 'json_object');
    const spec = JSON.parse(body.messages[1].content);
    if ('remainingTalentSeconds' in spec) {
      await observeSpontaneousProgress?.(spec.locale);
      assert.match(body.messages[0].content, /Do not write answers, a dialogue, a talent script/);
      assert.match(body.messages[0].content, /addressed directly to the talent, not a category label or title/);
      assert.match(body.messages[0].content, /at least three out of every four topics in each batch \(round up\) about ordinary moments or choices/);
      assert.match(body.messages[0].content, /For a batch of one, use an everyday topic/);
      assert.match(body.messages[0].content, /holidays and days off, food and cooking, restaurants and takeaway, friends and catching up, grocery shopping and markets, and casual social plans/);
      assert.match(body.messages[0].content, /including different themes early in the batch/);
      assert.match(body.messages[0].content, /do not assume everyone celebrates the same holidays or travels/);
      assert.match(body.messages[0].content, /Use locally familiar foods, shopping habits and social customs/);
      assert.match(body.messages[0].content, /without assuming they have a car, a particular job or family situation/);
      assert.match(body.messages[0].content, /Include hobbies and entertainment where broadly relatable/);
      assert.match(body.messages[0].content, /low-stakes trade-offs\. Leave room for different answers/);
      assert.match(body.messages[0].content, /Use director questions only to expand the main topic if needed/);
      assert.match(body.messages[0].content, /at most two minutes of total talent speech/);
      const french = spec.locale === 'fr-CA';
      if (spec.correction && spec.recentLocaleTopics.length) retriedRecentTopic = true;
      const questions = french ? ['Tu y vas à quel moment ?', 'Qu’est-ce que tu aimes là-bas ?', 'Qu’est-ce qui a changé ?']
        : ['When do you usually go?', 'What do you like about it?', 'What has changed over time?'];
      const topics = Array.from({ length: spec.count }, (_, i) => {
        const serial = ++topicSerial;
        const mainTopic = i === 0 && !spec.correction && !spec.earlierTopics.length && spec.recentLocaleTopics[0]
          ? spec.recentLocaleTopics[0].toUpperCase() : french
            ? `Pour la promenade numéro ${serial}, quel coin du quartier choisirais-tu et pourquoi ?`
            : `For neighborhood walk ${serial}, where would you go and why?`;
        return { mainTopic, questions, estimatedSeconds: french ? 115 : 60 };
      });
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ topics }) } }] });
    }
    if ('tags' in spec) {
      assert.deepEqual(Object.keys(spec).sort(), ['locale', 'tags']);
      assert.match(body.messages[0].content, /localized name: short practical delivery direction/);
      const cues: Record<string, string> = spec.locale === 'fr-CA'
        ? {
          triumphant: 'Triomphant : appuyez le mot qui annonce la réussite.',
          relieved: 'Soulagé : relâchez la tension en expirant doucement.',
          curious: 'Curieux : laissez monter la voix sur le détail qui vous intrigue.',
          amused: 'Amusé : laissez entendre un sourire sans rire.',
          stammering: 'Hésitant : reprenez brièvement le premier mot.',
          surprised: 'Surpris : montez vite dans les aigus, puis revenez au ton naturel.',
        }
        : { triumphant: 'Triumphant: Land firmly on the achievement.' };
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
        entries: spec.tags.map(({ tag }: { tag: string }) => ({ tag, cue: cues[tag] })),
      }) } }] });
    }
    if ('sentences' in spec) {
      assert.deepEqual(spec.sentences, ['Bonjour !', 'Merci.']);
      assert.ok(spec.allowedStyles.includes('appreciative'));
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"styles":["happy","appreciative"]}' } }] });
    }
    if (!('locale' in spec)) {
      if (spec.contentBrief === 'Cancel this brief improvement.') {
        improvementStarted = true;
        await waitForAbort(init!.signal!);
      }
      improvementCalls.push({ model: body.model, instructions: body.messages[0].content, ...spec });
      const suggestion = spec.contentBrief === 'Return too much.' ? 'a'.repeat(MAX_SCRIPT_BRIEF_LENGTH + 1) : suggestedBrief;
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ suggestion }) } }] });
    }
    calls.push({ model: body.model, instructions: body.messages[0].content, ...spec });
    if (spec.contentBrief === EMOTION_STYLE_SCRIPT_BRIEF || spec.contentBrief === 'Always repeat the same batch styles.') {
      const batch = calls.filter(call => call.contentBrief === spec.contentBrief && call.locale === spec.locale).length;
      const varied = spec.contentBrief === EMOTION_STYLE_SCRIPT_BRIEF && batch > 1;
      const openings = varied ? ['triumphant', 'curious', 'amused', 'stammering', 'surprised'] : ['triumphant'];
      if (varied && spec.utteranceCount > 10) openings.push('skeptical', 'whispering', 'determined');
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
        utterances: Array.from({ length: spec.utteranceCount }, (_, index) => ({
          speaker: 1, text: `[${openings[index % openings.length]}] At last, the gates are open ${batch}-${index}!` +
            (index < Math.ceil(spec.utteranceCount / 2) ? " [relieved] We're finally going home." : " We're finally going home."),
        })),
      }) } }] });
    }
    if (spec.contentBrief === 'Get someone’s attention quietly, then react with surprise.') {
      const text = spec.locale.includes('ja-JP')
        ? '[whispering] ねえ、ちょっと。こっち見て。 [stammering] え…うそ、これ本物？！'
        : '[whispering] Hé, viens voir deux secondes. [stammering] Voyons donc… c’est vrai, ça?!';
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
        utterances: [{ speaker: 1, text }],
      }) } }] });
    }
    if (spec.contentBrief === 'Try alternate agent tones.' || spec.contentBrief === 'Always return a Callcenter tone.') {
      const instructions = body.messages[0].content;
      const text = instructions.includes('Expression tags are OFF')
        ? 'Wait, that was your bike?'
        : spec.contentBrief === 'Try alternate agent tones.' && instructions.includes('Replace excluded Callcenter tone tags')
          ? '[curious] Wait, that was your bike? [amused] I thought it was mine for a second.'
          : '[cheerful] Hey, that was your bike! [confident] I knew I recognized it.';
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
        utterances: [{ speaker: 1, text }],
      }) } }] });
    }
    if (spec.contentBrief === 'Use a custom tone list.') {
      const corrected = body.messages[0].content.includes('Replace excluded Callcenter tone tags: [warm_welcome]');
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
        utterances: [{ speaker: 1, text: corrected
          ? '[cheerful] Hey, that was your bike! [curious] Did you fix the bell?'
          : '[warm-welcome] Hey, that was your bike! [curious] Did you fix the bell?' }],
      }) } }] });
    }
    if (['Spoken lines without expression tags.', 'Tell one funny story.', 'Only repeat the same style.'].includes(spec.contentBrief)) {
      const story = spec.contentBrief === 'Tell one funny story.';
      const correction = body.messages[0].content.includes('Only 0 of 1 utterances contained distinct style changes');
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
        utterances: [{ speaker: 1, text: story && correction
          ? "[laughing] Okay, listen to this. [chuckling] We're just standing there, right? Then this man walks by - full suit, very serious - [laughing_harder] walking a pig on a leash. In a hat. The pig. Not the man. [bursts_out_laughing] I couldn't look at him!"
          : spec.contentBrief === 'Spoken lines without expression tags.' ? "Hey, we're finally home!"
            : '[laughing] Listen to this. [laughter] [laughing] He brought the pig!' }],
      }) } }] });
    }
    if (spec.contentBrief === 'Check live progress.' && spec.locale.includes('en-US')) await slowLocale;
    if (spec.contentBrief === 'Check reconnectable run.' && spec.locale.includes('en-US')) await slowRunLocale;
    if (spec.contentBrief === 'Check stopping active requests.' && spec.locale.includes('en-US') && holdCancelableLocale) await waitForAbort(init!.signal!);
    if (spec.locale.includes('es-MX')) return new Response(null, { status: 429, headers: { 'Retry-After': '8' } });
    const recovering = spec.contentBrief === 'Retry invalid output.';
    if (recovering && spec.locale.includes('en-GB')) return new Response(null, { status: 403 });
    const malformed = spec.locale.includes('de-DE') && (!recovering ||
      calls.filter(call => call.contentBrief === spec.contentBrief && call.locale === spec.locale).length === 1);
    const taggedAttempt = calls.filter(call => call.contentBrief === taggedBrief).length;
    const defaultAttempt = calls.filter(call => call.contentBrief === DEFAULT_SCRIPT_BRIEF && call.locale === spec.locale).length;
    const english = spec.locale.includes('en-US');
    const utterances = spec.contentBrief === DEFAULT_SCRIPT_BRIEF
      ? (english
        ? serviceLines(['Sure, I can check.', 'Yep, I see the outage.'], ['Definitely, I can help.', 'OK, I have the date.'])
        : spec.locale.includes('ja-JP')
          ? serviceLines(['こちらで回線の状況を確認しますね。', '教えていただいたご住所の辺りで障害が出ていますね。'],
            ['お届けの時間を一緒に確認しましょう。', '夕方以降なら受け取れるんですね。'], ['少々お待ちください。', '手続きが完了しました。', 'かしこまりました。', 'よかったです。'])
          : spec.locale.includes('zh-HK')
          ? serviceLines(['得呀，等我同你睇吓件貨去咗邊先。', '多謝晒，原本係今日送到㗎嘛。'],
            ['張卡突然用唔到係幾麻煩嘅，我幫你查返嗰筆交易先。', '收到喇，你頭先喺超市碌嗰筆係咪？'], ['等我睇睇先。', '搞掂喇。', '冇問題。', '你放心。'])
          : serviceLines(['Je vais regarder où en est votre colis.', 'Merci pour la date, je vois le retard.'],
            ['On va vérifier ce débit ensemble.', 'Vous ne reconnaissez pas ce paiement, je vois.'], ['Un instant.', 'C’est réglé.', 'D’accord.', 'Très bien.'])
      ).map((text, index) => spec.locale.includes('zh-HK') && defaultAttempt <= cantoneseFailuresThrough
        ? { speaker: 1, text: index === 0 && defaultAttempt === cantoneseFailuresThrough - 2
          ? '好，等我睇睇先。' : '[reassuring] 好，等我睇睇先。' }
        : ({
        speaker: 1,
        text: index !== 0 ? text
          : english && defaultAttempt === 1 ? 'Hello.'
          : english && defaultAttempt === 2 ? `${text} [CALM] Hello again.`
          : text,
      }))
      : spec.contentBrief === customFormatBrief
      ? [{ speaker: 1, text: 'I can help.' }, { speaker: 2, text: 'My parcel is late.' }, { speaker: 1, text: 'I will check.' }]
      : spec.contentBrief === unlimitedCalmBrief
      ? Array.from({ length: 16 }, () => ({ speaker: 1, text: '[calm] Hello.' }))
      : [podcastBrief, narrativeBrief].includes(spec.contentBrief)
      ? [{ speaker: 1, text: customOutput }, {
        speaker: 2, text: spec.contentBrief === podcastBrief ? '[reflective] A new chapter begins.' : 'A new chapter begins.',
      }]
      : malformed ? [{ speaker: 1, text: 'Not enough utterances.' }]
      : spec.contentBrief === taggedBrief && taggedAttempt === 1
        ? [{ speaker: 1, text: '[calm] Welcome. How can I help?' }, { speaker: 2, text: '[calm] I can check that.' }]
        : spec.contentBrief === taggedBrief && taggedAttempt === 2
          ? [{ speaker: 1, text: '[calm] Welcome.' }, { speaker: 2, text: '[happy] I can check that.' }]
          : spec.contentBrief === taggedBrief
          ? [{ speaker: 1, text: '[calm] Hmm... Welcome. [reassuring] How can I help?' }, { speaker: 2, text: '[calm] 你好。 [reassuring] 我可以幫你。' }]
          : [{ speaker: 1, text: 'Bonjour, comment puis-je vous aider?' }, { speaker: 2, text: 'Je voudrais changer la date, s’il vous plaît.' }];
    const replacingCantonese = spec.contentBrief === DEFAULT_SCRIPT_BRIEF && spec.locale.includes('zh-HK') &&
      spec.previousScript && defaultAttempt > cantoneseFailuresThrough;
    const replacement = replacingCantonese ? utterances.map((item, index) => {
      // On the first valid replacement, keep call 4 unchanged apart from a style tag.
      if (defaultAttempt === cantoneseFailuresThrough + 1 && index >= 12) {
        return { ...item, text: item.text.replace(/^\[[^\]]+\]/, '[reassuring]') };
      }
      return index % 4 === 0 ? { ...item, text: `${item.text} [reassuring] 我可以幫你改期。` } : item;
    }) : utterances;
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ utterances: replacement }) } }] });
  };
  let port = 0;
  const server = createServer();
  server.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  await once(server, 'listening');
  const address = server.address();
  if (typeof address !== 'object' || !address) assert.fail('Expected a local TCP address.');
  port = address.port;
  const options = {
    dataDir: path.join(root, 'data'), port, endpoint: 'https://script-test.openai.azure.com', key: 'test-key',
    scriptDeployment: 'text-default', scriptFetch, speechFetch,
  };
  const { app, errors } = await createApp(options);
  app.use(errors);
  server.on('request', app);
  const url = `http://127.0.0.1:${port}/api/script-generation/`;
  const post = (route: string, value: unknown, method = 'POST') => fetch(`${url}${route}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
  });
  const tagSource = { type: 'text', name: 'fr-FR_sample.txt', text: 'fr-FR_00001\tBonjour ! Merci.\r\n' };
  assert.equal((await post('tags', { source: tagSource, action: 'add' })).status, 400);
  const tagged = await post('tags', { source: tagSource, action: 'add', consent: true });
  assert.equal(tagged.status, 200);
  const taggedText = 'fr-FR_00001\t[happy] Bonjour ! [appreciative] Merci.\r\n';
  assert.deepEqual(await tagged.json(), [{ source: tagSource.name, name: 'fr-FR_sample_Tags.txt', text: taggedText }]);
  const untagged = await post('tags', { source: { ...tagSource, text: taggedText }, action: 'remove' });
  assert.equal(untagged.status, 200);
  assert.deepEqual(await untagged.json(), [{ source: tagSource.name, name: 'fr-FR_sample_NoTags.txt', text: tagSource.text }]);

  assert.deepEqual(await (await fetch(`${url}settings`)).json(), { deployment: 'text-default', source: 'environment', secureStorageAvailable });
  const catalog: { value: string; label: string }[] = await (await fetch(`${url}locales`)).json();
  assert.deepEqual(catalog.map(option => option.value).sort(), [...primaryLocales, 'es-MX', 'zh-CN-shandong'].sort());
  assert.equal((await fetch(`${url}locales?refresh=1`)).status, 200);
  assert.equal(catalogCalls, 2);
  assert.equal((await post('generate', { ...brief, consent: false })).status, 400);
  const unsupported = await post('generate', { ...brief, locales: ['fr-CA', 'it-IT'] });
  assert.equal(unsupported.status, 400);
  assert.match((await unsupported.json()).error, /it-IT is not in the current Azure Speech voice catalog/);
  assert.equal(calls.length, 0);
  const invalidAgentOnly = await post('generate', { ...brief, speakers: 1, agentOnly: true, prompt: 'Speakers: 2' });
  assert.equal(invalidAgentOnly.status, 400);
  assert.match((await invalidAgentOnly.json()).error, /supports one speaker/);
  assert.equal(calls.length, 0);
  const response = await post('generate', { ...brief, locales: ['fr-ca', 'es-MX', 'de-DE'] });
  assert.equal(response.status, 200);
  const results: ScriptGenerationResult = await response.json();
  const [success, limited, invalid] = results;
  assert.ok('script' in success);
  assert.deepEqual(success.script.utterances.map(item => item.speaker), [1, 2]);
  assert.ok('error' in limited && limited.locale === 'es-MX' && /rate limit/.test(limited.error));
  assert.ok('error' in invalid && invalid.locale === 'de-DE' && /Expected 2 utterances, got 1/.test(invalid.error));
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call.model === 'text-default' && call.style === brief.style.trim()
    && call.speakers === 2 && call.contentBrief === brief.prompt));
  assert.ok(calls.some(call => /fr-CA/.test(call.locale)));

  const customResponse = await post('generate', { ...brief, speakers: 1, utteranceCount: 16, prompt: customFormatBrief });
  assert.equal(customResponse.status, 200);
  const [customResult]: ScriptGenerationResult = await customResponse.json();
  assert.ok('script' in customResult);
  assert.deepEqual(customResult.script.utterances.map(item => item.speaker), [1, 2, 1]);
  const customCall = calls.find(call => call.contentBrief === customFormatBrief);
  assert.equal(customCall?.speakers, 2);
  assert.equal(customCall?.utteranceCount, 3);
  assert.match(customCall?.instructions ?? '', /do not assume any other template/);
  assert.doesNotMatch(customCall?.instructions ?? '', /Keep the four domains|all 16 agent utterances/);

  const realFetch = globalThis.fetch;
  const progressFetch = t.mock.method(globalThis, 'fetch', (input: string, init: RequestInit) => {
    assert.equal(input, '/api/script-generation/generate');
    assert.equal(new Headers(init.headers).get('Accept'), SCRIPT_PROGRESS_CONTENT_TYPE);
    const timeout = AbortSignal.timeout(5000);
    return realFetch(`${url}generate`, { ...init, signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
  });
  const progress: { generated: number; failed: number }[] = [];
  let notifyFastLocales: (() => void) | undefined;
  const fastLocales = new Promise<void>(resolve => { notifyFastLocales = resolve; });
  try {
    const generateWithTags = (prompt: string, expressionTags: boolean, expressionTagLists?: ExpressionTagLists) => generateScriptPreview(
      scriptGenerationSchema.parse({ ...brief, locales: ['en-US'], prompt, expressionTags, expressionTagLists }), () => {},
    );
    customOutput = '[excited] Welcome to the show. [laughing] Today we talk about books. [laughter]';
    const [taggedPodcast] = await generateWithTags(podcastBrief, true);
    assert.ok('script' in taggedPodcast);
    assert.equal(taggedPodcast.script.utterances[0].text, customOutput);
    const podcastCall = calls.find(call => call.contentBrief === podcastBrief);
    assert.match(podcastCall?.instructions ?? '', /Expression tags are ON.*exactly 1 emotion\/style tag.*whispering/);
    assert.doesNotMatch(podcastCall?.instructions ?? '', /substantially similar emotions/);
    assert.match(podcastCall?.instructions ?? '', /specific airport name as spoken locally.*Tokyo Narita \(NRT\).*not just its city/);
    assert.match(podcastCall?.instructions ?? '', /\[laughter\], \[coughing\], \[throat_clearing\], \[breathing\], \[sighing\], \[yawning\]/);
    customOutput = '[excited] [reassuring] Welcome to the show.';
    const [duplicateTag] = await generateWithTags(podcastBrief, true);
    assert.ok('error' in duplicateTag && /invalid requested sentence tags/.test(duplicateTag.error));

    const customTags = { styles: ['reflective'], sounds: ['soft_breath'] };
    customOutput = '[reflective] Welcome to the show. [soft_breath]';
    const [customPodcast] = await generateWithTags(podcastBrief, true, customTags);
    assert.ok('script' in customPodcast);
    assert.equal(customPodcast.script.utterances[0].text, customOutput);
    assert.match(calls.at(-1)?.instructions ?? '', /Use only these style names: reflective\. Optional sound tags: \[soft_breath\]/);
    customOutput = '[reflective] Welcome to the show. [laughter]';
    const [removedSound] = await generateWithTags(podcastBrief, true, customTags);
    assert.ok('error' in removedSound && /invalid requested sentence tags/.test(removedSound.error));
    customOutput = '[excited] Welcome to the show.';
    const [removedStyle] = await generateWithTags(podcastBrief, true, customTags);
    assert.ok('error' in removedStyle && /invalid requested sentence tags/.test(removedStyle.error));

    customOutput = '[calm] The library closed at dusk.';
    const [unwantedTag] = await generateWithTags(narrativeBrief, false);
    assert.ok('error' in unwantedTag && /expression tags were off/.test(unwantedTag.error));
    customOutput = 'The library closed at dusk.';
    const [untaggedNarrative] = await generateWithTags(narrativeBrief, false);
    assert.ok('script' in untaggedNarrative);
    assert.equal(untaggedNarrative.script.utterances[0].text, customOutput);
    assert.match(calls.find(call => call.contentBrief === narrativeBrief)?.instructions ?? '', /Expression tags are OFF.*even if the content brief requests them/);

    let taggedResults: ScriptGenerationResult = [];
    await generateScriptsWithRetry(
      scriptGenerationSchema.parse({ ...brief, locales: ['en-US'], prompt: taggedBrief }),
      new AbortController().signal,
      (_progress, results) => { taggedResults = results; },
    );
    assert.deepEqual(taggedResults, [{ script: { locale: 'en-US', utterances: [
      { speaker: 1, text: '[calm] Hmm... Welcome. [reassuring] How can I help?' },
      { speaker: 2, text: '[calm] 你好。 [reassuring] 我可以幫你。' },
    ] } }]);
    const taggedCalls = calls.filter(call => call.contentBrief === taggedBrief);
    assert.equal(taggedCalls.length, 3);
    assert.match(taggedCalls[0].instructions, /explicitly requests bracketed emotion, style, or paralinguistic tags/);

    let defaultResults: ScriptGenerationResult = [];
    let sawCalmLimitFailure = false;
    await generateScriptsWithRetry(
      scriptGenerationSchema.parse({ ...brief, locales: ['en-US', 'fr-CA', 'ja-JP', 'zh-HK'], speakers: 1, utteranceCount: 16, prompt: DEFAULT_SCRIPT_BRIEF, expressionTags: true }),
      AbortSignal.timeout(15_000),
      (_progress, results) => {
        defaultResults = results;
        if (results.some(result => 'error' in result && /used \[calm\] 5 times/.test(result.error))) sawCalmLimitFailure = true;
      },
    );
    assert.equal(calls.filter(call => call.contentBrief === DEFAULT_SCRIPT_BRIEF && call.locale.includes('en-US')).length, 3);
    const localizedCalls = calls.filter(call => call.contentBrief === DEFAULT_SCRIPT_BRIEF && /fr-CA|ja-JP/.test(call.locale));
    assert.equal(localizedCalls.length, 2);
    assert.equal(localizedCalls[0].instructions, localizedCalls[1].instructions);
    assert.ok(localizedCalls.every(call => !call.creativeMix));
    assert.match(localizedCalls[0].instructions, /For customer-service dialogue in any locale, start every agent reply.*before answering, checking details, proposing a fix, or confirming a result/);
    assert.match(localizedCalls[0].instructions, /all 16 agent utterances, not just the first two.*\(3\) acknowledge their clarification or preference.*\(4\) respond warmly/);
    assert.match(localizedCalls[0].instructions, /Verification is not a read-back.*Do not echo the caller’s full name, address, or phone number.*Still confirm dates, times, routes, and destinations/);
    const cantoneseCalls = calls.filter(call => call.contentBrief === DEFAULT_SCRIPT_BRIEF && call.locale.includes('zh-HK'));
    assert.equal(cantoneseCalls.length, 3);
    assert.ok(cantoneseCalls[0].instructions.includes(localizedCalls[0].instructions.split('Use fictional examples')[0]));
    assert.match(cantoneseCalls[0].instructions, /好呀.*唔該晒.*not required words or lines to copy/);
    assert.match(cantoneseCalls[0].instructions, /資料啱喇.*Use「即係」only if the agent is genuinely clarifying or paraphrasing/);
    assert.match(localizedCalls[0].instructions, /A few idiomatic words or one short clause is usually enough.*Do not restate the request, stack thanks and reassurance/);
    assert.equal(sawCalmLimitFailure, true);
    assert.equal(defaultResults.length, 4);
    for (const result of defaultResults) {
      assert.ok('script' in result);
      assert.equal(result.script.utterances.length, 16);
      assert.equal(result.script.utterances.filter(({ text }) => text.startsWith('[calm]')).length, 4);
    }
    assert.ok('script' in defaultResults[0]);
    assert.match(scriptFileText(defaultResults[0].script, 1), /^en-US_00001\t\[reassuring\] Sure, I can check\.\r\nen-US_00002\t\[reassuring\] Yep, I see the outage\.\r\n/);
    assert.ok('script' in defaultResults[1]);
    assert.match(scriptFileText(defaultResults[1].script, 1), /^fr-CA_00001\t\[reassuring\] Je vais regarder où en est votre colis\./);
    assert.ok('script' in defaultResults[2]);
    assert.match(scriptFileText(defaultResults[2].script, 1), /^ja-JP_00001\t\[reassuring\] こちらで回線の状況を確認しますね。/);
    assert.ok('script' in defaultResults[3]);
    assert.ok(defaultResults[3].script.utterances.every(item => !('opening' in item) && item.speaker === 1 && !!item.text));
    assert.match(scriptFileText(defaultResults[3].script, 1), /^zh-HK_00001\t\[reassuring\] 得呀，.*\r\nzh-HK_00002\t\[reassuring\] 多謝晒，/);

    let unlimitedResults: ScriptGenerationResult = [];
    await generateScriptsWithRetry(
      scriptGenerationSchema.parse({ ...brief, locales: ['en-US'], speakers: 1, utteranceCount: 16, prompt: unlimitedCalmBrief }),
      new AbortController().signal,
      (_progress, results) => { unlimitedResults = results; },
    );
    assert.ok('script' in unlimitedResults[0]);
    assert.equal(unlimitedResults[0].script.utterances.filter(({ text }) => text === '[calm] Hello.').length, 16);

    const live = generateScriptPreview(
      scriptGenerationSchema.parse({ ...brief, locales: ['en-US', 'fr-ca', 'es-MX'], prompt: 'Check live progress.' }),
      update => {
        progress.push(update);
        if (update.generated === 1 && update.failed === 1) notifyFastLocales?.();
      },
    );
    await Promise.race([fastLocales, live.then(() => assert.fail('Generation finished before the slow locale was released.'))]);
    assert.deepEqual(progress.at(-1), { generated: 1, failed: 1 });
    releaseSlowLocale?.();
    const liveResults = await live;
    assert.deepEqual(progress.at(-1), { generated: 2, failed: 1 });
    assert.deepEqual(liveResults.map(result => 'script' in result ? result.script.locale : result.locale), ['en-US', 'fr-CA', 'es-MX']);
    assert.ok('error' in liveResults[2] && liveResults[2].retryAfterMs === 8000);
    assert.equal(calls.filter(call => call.contentBrief === 'Check live progress.').length, 3);

    let completed: ScriptGenerationResult = [];
    await generateScriptsWithRetry(
      scriptGenerationSchema.parse({ ...brief, locales: ['en-US', 'de-DE', 'en-GB'], prompt: 'Retry invalid output.' }),
      new AbortController().signal,
      (_progress, results) => { completed = results; },
    );
    assert.deepEqual(completed.map(result => 'script' in result ? result.script.locale : result.error), [
      'en-US', 'de-DE', 'Azure OpenAI did not authorize this request. Check the existing connection and deployment access.',
    ]);
    const retryCalls = calls.filter(call => call.contentBrief === 'Retry invalid output.');
    assert.equal(retryCalls.length, 4);
    assert.match(retryCalls[3].locale, /de-DE/);

    const stop = new AbortController();
    await assert.rejects(generateScriptsWithRetry(
      scriptGenerationSchema.parse({ ...brief, locales: ['en-US', 'es-MX'], prompt: 'Stop before retry.' }),
      stop.signal,
      (update, results) => {
        if (update.nextRetryMs === undefined) return;
        assert.deepEqual(update, { generated: 1, failed: 0, retrying: 1, nextRetryMs: 8000 });
        assert.ok(results.some(result => 'script' in result && result.script.locale === 'en-US'));
        stop.abort();
      },
    ), { name: 'AbortError' });
    assert.equal(calls.filter(call => call.contentBrief === 'Stop before retry.').length, 2);
  } finally {
    releaseSlowLocale?.();
    progressFetch.mock.restore();
  }

  const getStatus = async (): Promise<ScriptGenerationStatus> => (await fetch(`${url}run`)).json();
  const getRun = async () => (await getStatus()).run;
  async function waitForRun(predicate: (run: NonNullable<Awaited<ReturnType<typeof getRun>>>) => boolean, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const run = await getRun();
      if (run && predicate(run)) return run;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('The run did not reach the expected state.');
  }
  const runInput = { ...brief, locales: ['en-US', 'fr-FR', 'en-GB', 'en-AU'], prompt: 'Check reconnectable run.' };
  const runCalls = () => calls.filter(call => call.contentBrief === runInput.prompt);
  try {
    assert.equal(await getRun(), undefined);
    assert.equal((await post('run', runInput)).status, 202);
    const running = await waitForRun(run => run.activeLocales.includes('en-US') && run.results.length === 2);
    const action = (name: string, extra: object = {}) => post('run/action', { action: name, id: running.id, ...extra });
    assert.equal(running.state, 'running');
    assert.equal((await post('run', runInput)).status, 409);
    assert.equal((await action('regenerate', { locale: 'fr-FR' })).status, 200);
    await waitForRun(run => run.regeneration?.state === 'done');
    assert.equal((await action('pause')).status, 200);
    assert.equal((await getRun())?.state, 'pausing');
    releaseRunLocale?.();
    const paused = await waitForRun(run => run.state === 'paused');
    assert.equal(paused.id, running.id);
    assert.equal(paused.results.length, 3);
    assert.deepEqual(paused.activeLocales, []);
    assert.equal(runCalls().some(call => call.locale.includes('en-AU')), false);
    assert.equal((await action('resume')).status, 200);
    const completedRun = await waitForRun(run => run.state === 'completed');
    assert.equal(completedRun.id, running.id);
    assert.equal(completedRun.results.length, 4);
    assert.equal(runCalls().length, 5);
    assert.equal((await action('restart')).status, 200);
    const restarted = await waitForRun(run => run.id !== running.id && run.state === 'completed');
    assert.deepEqual(restarted.input, scriptGenerationSchema.parse(runInput));
    assert.equal(runCalls().length, 9);
    assert.equal((await action('restart')).status, 409);

    assert.equal((await post('run', { ...brief, locales: ['en-US', 'es-MX'], prompt: 'Pause server retry.' })).status, 202);
    const waiting = await waitForRun(run => run.retryAt !== undefined);
    assert.equal(waiting.results.length, 2);
    assert.equal((await post('run/action', { action: 'pause', id: waiting.id })).status, 200);
    const pausedRetry = await getRun();
    assert.equal(pausedRetry?.state, 'paused');
    assert.equal(pausedRetry?.retryAt, undefined);
    assert.deepEqual(pausedRetry?.results, waiting.results);

    const templateCalls = (locale: string) => calls.filter(call => call.contentBrief === DEFAULT_SCRIPT_BRIEF && call.locale.includes(locale));
    const cantoneseBaseline = templateCalls('zh-HK').length;
    const frenchBaseline = templateCalls('fr-CA').length;
    cantoneseFailuresThrough = cantoneseBaseline + 3;
    const serviceInput = { ...brief, locales: ['zh-HK', 'fr-CA'], speakers: 1, utteranceCount: 16, prompt: DEFAULT_SCRIPT_BRIEF, expressionTags: true };
    assert.equal((await post('run', serviceInput)).status, 202);
    const serviceWaiting = await waitForRun(run => run.id !== waiting.id && run.retryAt !== undefined);
    assert.ok(serviceWaiting.results.some(result => 'script' in result && result.script.locale === 'fr-CA'));
    const serviceDone = await waitForRun(run => run.id === serviceWaiting.id && run.state === 'completed', 12_000);
    assert.equal(templateCalls('zh-HK').length, cantoneseBaseline + 4);
    assert.equal(templateCalls('fr-CA').length, frenchBaseline + 1);
    assert.match(templateCalls('zh-HK')[cantoneseBaseline + 1].instructions, /Check replies: 1\. Reply 2 repeats.*Reply 16 repeats/);
    assert.match(templateCalls('zh-HK').at(-1)?.instructions ?? '', /Revise the previous attempt.*Reply 2 repeats an opening too often/);
    assert.ok(serviceDone.results.every(result => 'script' in result));

    const beforeRegenerate = templateCalls('zh-HK').length;
    cantoneseFailuresThrough = beforeRegenerate + 1;
    const previous = serviceDone.results[0];
    assert.ok('script' in previous);
    assert.equal(templateCalls('zh-HK').at(-1)?.previousScript, undefined);
    const serviceAction = (name: string, extra: object = {}) => post('run/action', { action: name, id: serviceDone.id, ...extra });
    assert.equal((await serviceAction('regenerate', { locale: 'zh-HK' })).status, 200);
    const regenerationWaiting = await waitForRun(run => run.regeneration?.message.includes('Retrying in') === true);
    assert.deepEqual(regenerationWaiting.results, serviceDone.results);
    const duplicateWaiting = await waitForRun(run => /repeated an existing mini-call.*call numbers 4\./.test(run.regeneration?.message ?? ''));
    assert.deepEqual(duplicateWaiting.results, serviceDone.results);
    const regenerated = await waitForRun(run => run.regeneration?.state === 'done', 6000);
    assert.equal(regenerated.regeneration?.message, 'Preview regenerated.');
    assert.equal(templateCalls('zh-HK').length, beforeRegenerate + 3);
    for (const attempt of templateCalls('zh-HK').slice(beforeRegenerate)) {
      assert.deepEqual(attempt.previousScript, previous.script.utterances);
      assert.match(attempt.instructions, /Keep the four domains in the same order.*required verification fields.*different customer problem/);
    }
    assert.match(templateCalls('zh-HK').at(-1)?.instructions ?? '', /repeated an existing mini-call.*call numbers 4/);
    assert.notDeepEqual(regenerated.results[0], previous);
    assert.deepEqual(regenerated.results[1], serviceDone.results[1]);

    cantoneseFailuresThrough = beforeRegenerate + 10;
    assert.equal((await serviceAction('regenerate', { locale: 'zh-HK' })).status, 200);
    await waitForRun(run => run.regeneration?.message.includes('Retrying in') === true);
    assert.equal((await serviceAction('stop-regeneration')).status, 200);
    const stopped = await waitForRun(run => run.regeneration?.state === 'done');
    assert.equal(stopped.regeneration?.message, 'Regeneration stopped. Preview unchanged.');
    assert.deepEqual(stopped.results, regenerated.results);

    const interruptible = { ...brief, locales: ['en-US', 'fr-CA'], prompt: 'Check stopping active requests.' };
    const checkActive = (run: NonNullable<Awaited<ReturnType<typeof getRun>>>) =>
      run.input.prompt === interruptible.prompt && run.activeLocales.includes('en-US') &&
      run.results.some(result => 'script' in result && result.script.locale === 'fr-CA');
    assert.equal((await post('run', interruptible)).status, 202);
    const activeBatch = await waitForRun(checkActive);
    assert.equal((await post('run/action', { action: 'stop', id: activeBatch.id })).status, 200);
    const stoppedBatch = await waitForRun(run => run.id === activeBatch.id && run.state === 'paused');
    assert.deepEqual(stoppedBatch.results, activeBatch.results);
    assert.equal(abortedRequests, 1);
    holdCancelableLocale = false;
    assert.equal((await post('run/action', { action: 'resume', id: activeBatch.id })).status, 200);
    await waitForRun(run => run.id === activeBatch.id && run.state === 'completed');
    assert.equal(calls.filter(call => call.contentBrief === interruptible.prompt && call.locale.includes('fr-CA')).length, 1);

    holdCancelableLocale = true;
    assert.equal((await post('run', interruptible)).status, 202);
    const cancelBatch = await waitForRun(run => run.id !== activeBatch.id && checkActive(run));
    assert.equal((await post('run/action', { action: 'cancel', id: cancelBatch.id })).status, 200);
    const cancelled = await waitForRun(run => run.id === cancelBatch.id && run.state === 'cancelled');
    assert.deepEqual(cancelled.results, cancelBatch.results);
    assert.equal(abortedRequests, 2);
    assert.equal((await post('run/action', { action: 'resume', id: cancelBatch.id })).status, 409);

    const pendingImprovement = post('improve-brief', { prompt: 'Cancel this brief improvement.', style: '', speakers: 1, consent: true });
    let busyRequest: ScriptGenerationStatus['textRequest'];
    for (let count = 0; count < 100; count++) {
      busyRequest = (await getStatus()).textRequest;
      if (busyRequest && improvementStarted) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(busyRequest?.kind === 'improve-brief');
    assert.equal((await post('run/cancel-text', { id: cancelBatch.id })).status, 409);
    assert.equal((await post('run/cancel-text', { id: busyRequest.id })).status, 200);
    const cancelledImprovement = await pendingImprovement;
    assert.equal(cancelledImprovement.status, 409);
    assert.deepEqual(await cancelledImprovement.json(), { error: 'Azure text request cancelled.' });
    assert.equal(abortedRequests, 3);
    assert.equal((await getStatus()).textBusy, false);
  } finally {
    releaseRunLocale?.();
  }

  const english = { locale: 'en-US', utterances: [{ speaker: 1 as const, text: 'Hello.' }, { speaker: 2 as const, text: 'Hi.' }] };
  const englishFile = 'en-US_Friendly_support_call_with_dry_humor.txt';
  const frenchFile = 'fr-CA_Friendly_support_call_with_dry_humor.txt';
  await writeFile(path.join(output, englishFile), 'existing', 'utf8');
  const save = await post('save', { directory: output, style: brief.style, speakers: 2, scripts: [success.script, english] });
  assert.equal(save.status, 200);
  const target = path.join(output, frenchFile);
  assert.deepEqual(await save.json(), [
    { file: frenchFile, path: target },
    { file: englishFile, error: 'A file already exists with this name; it was not overwritten.' },
  ]);
  const contents = await readFile(target, 'utf8');
  assert.equal(contents, 'fr-CA_00001_S1\tBonjour, comment puis-je vous aider?\r\nfr-CA_00002_S2\tJe voudrais changer la date, s’il vous plaît.\r\n');
  assert.deepEqual(parseStudioScript(frenchFile, contents).script.clips.map(clip => [clip.name, clip.text]),
    success.script.utterances.map(({ speaker, text }, index) => [`fr-CA_0000${index + 1}_S${speaker}`, text]));
  assert.equal(await readFile(path.join(output, englishFile), 'utf8'), 'existing');
  assert.deepEqual((await readdir(output)).sort(), [englishFile, frenchFile]);
  const excelInput = { directory: output, style: brief.style, speakers: 1, format: 'xlsx', scripts: [{
    ...success.script, utterances: [success.script.utterances[0]],
  }] };
  const excelExport = await post('save', excelInput);
  assert.equal(excelExport.status, 200);
  const excelFile = frenchFile.replace(/\.txt$/, '.xlsx');
  assert.deepEqual(await excelExport.json(), [{ file: excelFile, path: path.join(output, excelFile) }]);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path.join(output, excelFile));
  const sheet = workbook.getWorksheet('Script');
  assert.deepEqual(sheet?.getSheetValues(), [, [, 'ID', 'Content'], [, 'fr-CA_00001', success.script.utterances[0].text]]);
  const duplicateExcel = await post('save', excelInput);
  assert.match((await duplicateExcel.json())[0].error, /already exists/);
  assert.equal(scriptFileText({ ...english, utterances: [english.utterances[0]] }, 1), 'en-US_00001\tHello.\r\n');
  assert.equal((await post('save', { directory: output, style: brief.style, speakers: 2, scripts: [{ ...english, locale: '../x' }] })).status, 400);
  assert.equal((await post('save', {
    directory: output, style: brief.style, speakers: 1, scripts: [{ locale: 'en-GB', utterances: [{ speaker: 1, text: 'Two\tfields' }] }],
  })).status, 400);

  const expressiveInput = { ...brief, locales: ['en-US', 'fr-CA'], speakers: 1, oneSpeaker: true,
    utteranceCount: 10, totalAudioHours: 0.12, prompt: EMOTION_STYLE_SCRIPT_BRIEF,
    expressionTags: true, allowAdditionalTags: true, expressionTagLists: { styles: ['happy'], sounds: [] } };
  assert.equal((await post('run', expressiveInput)).status, 202);
  const expressive = await waitForRun(run => run.input.oneSpeaker === true && run.state === 'completed', 10_000);
  assert.equal(expressive.results.length, 2);
  for (const result of expressive.results) {
    assert.ok('script' in result);
    assert.ok(result.script.utterances.length > 50);
    assert.ok(scriptAudioMs(result.script) >= 0.12 * SCRIPT_MS_PER_HOUR);
    assert.ok(scriptAudioMs({ ...result.script, utterances: result.script.utterances.slice(0, -10) }) < 0.12 * SCRIPT_MS_PER_HOUR);
    assert.ok(result.script.utterances.every(({ speaker }) => speaker === 1));
    for (let offset = 0; offset < result.script.utterances.length; offset += 10) {
      const counts = new Map<string, number>();
      for (const { text } of result.script.utterances.slice(offset, offset + 10)) {
        for (const tag of new Set(text.match(/\[[^\]]+\]/g))) counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
      assert.ok(counts.size >= 5);
      assert.ok([...counts.values()].every(count => count <= 5));
    }
    assert.equal(result.script.utterances.filter(({ text }) => text.includes('[relieved]')).length,
      result.script.utterances.length / 2);
  }
  const expressiveCall = calls.find(call => call.contentBrief === EMOTION_STYLE_SCRIPT_BRIEF);
  assert.match(expressiveCall?.instructions ?? '', /not restricted to an Agent or customer-service calls/);
  assert.match(expressiveCall?.instructions ?? '', /naturally and intensely embody each expression/);
  assert.match(expressiveCall?.instructions ?? '', /You may add suitable expressive style tags beyond this list/);
  assert.match(expressiveCall?.instructions ?? '', /choose either \[determined\] or \[firm\], not both for the same tone/);
  assert.match(expressiveCall?.instructions ?? '', /spoken dialogue from everyday life or a novel/);
  assert.match(expressiveCall?.instructions ?? '', /Follow any specific topic, setting, or sequence in contentBrief.*default to relatable conversations/);
  assert.match(expressiveCall?.instructions ?? '', /one recognizable situation and one reason to speak.*make it follow naturally from what was just said/);
  assert.match(expressiveCall?.instructions ?? '', /At least 5 of the 10 utterances/);
  assert.match(expressiveCall?.instructions ?? '', /at least 5 distinct spoken style tags/);
  assert.match(expressiveCall?.instructions ?? '', /No single style tag may appear in more than 5 utterances/);
  const correctionCall = calls.find(call => call.contentBrief === EMOTION_STYLE_SCRIPT_BRIEF &&
    call.instructions.includes('Only 2 distinct spoken style tags appeared.'));
  assert.match(correctionCall?.instructions ?? '', /Overused style tags: \[triumphant\] in 10 utterances/);
  const continuedExpressiveCall = calls.find(call => call.contentBrief === EMOTION_STYLE_SCRIPT_BRIEF && call.previousScript);
  assert.ok(continuedExpressiveCall);
  assert.match(continuedExpressiveCall.instructions, /reuse familiar style tag names from previousScript/);
  assert.match(continuedExpressiveCall.instructions, /most repeated styles in the preceding batch: \[relieved\]/);
  const firstInLocale = calls.find(call => call.contentBrief === EMOTION_STYLE_SCRIPT_BRIEF && call.locale === continuedExpressiveCall.locale);
  assert.ok(firstInLocale?.creativeMix && continuedExpressiveCall.creativeMix);
  for (const axis of ['situation', 'openings', 'shifts'] as const) {
    assert.notEqual(firstInLocale.creativeMix[axis], continuedExpressiveCall.creativeMix[axis]);
  }
  const exportSettings = { directory: output, style: 'Emotion_Style', speakers: 1, fileName: 'Expressive sample',
    runId: expressive.id, locales: ['en-US', 'fr-CA'], ids: { idPattern: 'emotion_{locale}_{id}', idStart: '000099' } };
  const expressiveSave = await post('save', exportSettings);
  assert.equal(expressiveSave.status, 200);
  const expressiveFiles = await expressiveSave.json();
  assert.equal(expressiveFiles.length, 4);
  assert.ok(expressiveFiles.every((result: { path?: string }) => result.path));
  const frenchGuide = await readFile(path.join(output, 'fr-CA_Expressive_sample_txt_TagGuide.txt'), 'utf8');
  assert.match(frenchGuide, /\[relieved\] — Soulagé : relâchez la tension en expirant doucement\./);
  assert.match(frenchGuide, /\[triumphant\] — Triomphant : appuyez le mot qui annonce la réussite\./);
  assert.deepEqual([...frenchGuide.matchAll(/^\[([^\]]+)\]/gm)].map(match => match[1]),
    ['amused', 'curious', 'relieved', 'stammering', 'surprised', 'triumphant']);
  for (const locale of expressiveInput.locales) {
    const script = expressive.results.find(result => 'script' in result && result.script.locale === locale);
    assert.ok(script && 'script' in script);
    const saved = await readFile(path.join(output, `${locale}_Expressive_sample.txt`), 'utf8');
    assert.equal(saved, scriptFileText(script.script, 1, exportSettings.ids));
    assert.match(saved, new RegExp(`^emotion_${locale}_000099\\t\\[triumphant\\]`));
    assert.match(saved, new RegExp(`emotion_${locale}_000100\\t\\[curious\\]`));
  }
  const expressiveExcel = await post('save', { ...exportSettings, locales: ['en-US'], format: 'xlsx' });
  assert.equal(expressiveExcel.status, 200);
  assert.match(await readFile(path.join(output, 'en-US_Expressive_sample_xlsx_TagGuide.txt'), 'utf8'), /\[relieved\] — Relieved:/);
  const expressiveBook = new ExcelJS.Workbook();
  await expressiveBook.xlsx.readFile(path.join(output, 'en-US_Expressive_sample.xlsx'));
  const expressiveSheet = expressiveBook.getWorksheet('Script')!;
  assert.equal(expressiveSheet.getCell('A2').value, 'emotion_en-US_000099');
  assert.equal(expressiveSheet.getCell('A3').value, 'emotion_en-US_000100');
  const englishExpressive = expressive.results[0];
  assert.ok('script' in englishExpressive);
  assert.equal(expressiveSheet.rowCount, englishExpressive.script.utterances.length + 1);
  assert.equal((await post('save', exportSettings)).status, 200);
  const duplicateExpressive = await (await post('save', exportSettings)).json();
  assert.ok(duplicateExpressive.every((result: { error?: string }) => /already exists/.test(result.error ?? '')));
  assert.equal((await post('save', { ...exportSettings, runId: '00000000-0000-4000-8000-000000000000' })).status, 409);

  const automaticInput = { ...expressiveInput, locales: ['en-US'], utteranceCount: undefined, totalAudioHours: 0.1 };
  const missingSize = await post('run', { ...automaticInput, totalAudioHours: undefined });
  assert.equal(missingSize.status, 400);
  assert.match((await missingSize.json()).error, /Enter an utterance count or an audio-hours target/);
  const automaticStart = await post('run', automaticInput);
  assert.equal(automaticStart.status, 202);
  const automatic = await waitForRun(run => run.id !== expressive.id && run.state === 'completed', 10_000);
  assert.equal(automatic.input.totalAudioHours, 0.1);
  assert.equal(automatic.input.utteranceCount, DEFAULT_SCRIPT_UTTERANCES);
  const [automaticResult] = automatic.results;
  assert.ok('script' in automaticResult);
  const automaticScript = automaticResult.script;
  assert.ok(scriptAudioMs(automaticScript) >= 0.1 * SCRIPT_MS_PER_HOUR);
  assert.ok(scriptAudioMs({ ...automaticScript, utterances: automaticScript.utterances.slice(0, -DEFAULT_SCRIPT_UTTERANCES) }) < 0.1 * SCRIPT_MS_PER_HOUR);
  assert.equal(automaticScript.utterances.length % DEFAULT_SCRIPT_UTTERANCES, 0);

  const spokenOnlyPrompt = 'Spoken lines without expression tags.';
  const spokenOnly = await post('generate', { ...brief, locales: ['en-US'], speakers: 1, oneSpeaker: true,
    utteranceCount: 1, prompt: spokenOnlyPrompt, expressionTags: false });
  assert.equal(spokenOnly.status, 200);
  const [spokenOnlyResult]: ScriptGenerationResult = await spokenOnly.json();
  assert.ok('script' in spokenOnlyResult);
  assert.equal(spokenOnlyResult.script.utterances[0].text, "Hey, we're finally home!");
  const spokenOnlyCall = calls.find(call => call.contentBrief === spokenOnlyPrompt);
  assert.match(spokenOnlyCall?.instructions ?? '', /Expression tags are OFF/);
  assert.match(spokenOnlyCall?.instructions ?? '', /spoken dialogue from everyday life or a novel/);
  assert.match(spokenOnlyCall?.instructions ?? '', /do not jump between unrelated topics within an utterance/);
  assert.match(spokenOnlyCall?.instructions ?? '', /actual spoken interjection outside brackets/);
  assert.match(spokenOnlyCall?.instructions ?? '', /Use expressive punctuation to cue a natural reading/);
  assert.doesNotMatch(spokenOnlyCall?.instructions ?? '', /Suggested vocal delivery tags/);
  assert.doesNotMatch(spokenOnlyCall?.instructions ?? '', /substantially similar emotions/);
  assert.ok(spokenOnlyCall?.creativeMix);
  const secondSpokenOnly = await post('generate', { ...brief, locales: ['en-US'], speakers: 1, oneSpeaker: true,
    utteranceCount: 1, prompt: spokenOnlyPrompt, expressionTags: false });
  assert.equal(secondSpokenOnly.status, 200);
  assert.ok('script' in (await secondSpokenOnly.json())[0]);
  const secondSpokenOnlyCall = calls.filter(call => call.contentBrief === spokenOnlyPrompt).at(-1);
  assert.ok(secondSpokenOnlyCall?.creativeMix);
  for (const axis of ['situation', 'openings', 'shifts'] as const) {
    assert.notEqual(spokenOnlyCall.creativeMix[axis], secondSpokenOnlyCall.creativeMix[axis]);
  }
  assert.match(secondSpokenOnlyCall.instructions, /Ignore any cue that conflicts with the brief/);

  assert.equal(targetSpontaneousSeconds(0.1), 360);
  assert.equal(targetSpontaneousSeconds(0.15), 540);
  assert.equal((await post('spontaneous', { hours: 0, locales: ['en-US'] })).status, 400);
  const filesBeforePreview = (await readdir(output)).sort();
  const snapshots: ScriptGenerationStatus[] = [];
  let releaseSecondLocale = () => {};
  const secondLocaleGate = new Promise<void>(resolve => { releaseSecondLocale = resolve; });
  let markSecondLocaleStarted = () => {};
  const secondLocaleStarted = new Promise<void>(resolve => { markSecondLocaleStarted = resolve; });
  const streamedLocales: string[][] = [];
  let frenchAttempts = 0;
  let pauseResponse: Response | undefined;
  observeSpontaneousProgress = async locale => {
    const snapshot = await getStatus();
    snapshots.push(snapshot);
    if (locale === 'fr-CA' && ++frenchAttempts === 1) {
      markSecondLocaleStarted();
      await secondLocaleGate;
      pauseResponse = await post('spontaneous/control', { id: snapshot.textRequest?.id, action: 'pause' });
      throw new Error('Simulated French generation failure');
    }
    if (locale === 'en-US') await secondLocaleStarted;
  };
  const guideLocales = ['en-US', 'fr-CA'];
  const guideResults = await (async () => {
    const controller = new AbortController();
    let readResults: ReturnType<typeof readSpontaneousResults> | undefined;
    try {
      const guides = await fetch(`${url}spontaneous?retry=1`, {
        method: 'POST', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
        headers: { 'Content-Type': 'application/json', Accept: SCRIPT_PROGRESS_CONTENT_TYPE },
        body: JSON.stringify({ hours: 0.1, locales: guideLocales }),
      });
      assert.equal(guides.status, 200);
      assert.ok(guides.headers.get('Content-Type')?.startsWith(SCRIPT_PROGRESS_CONTENT_TYPE));
      readResults = readSpontaneousResults(guides, guideLocales, results => {
        streamedLocales.push(results.map(result => 'plan' in result ? result.plan.locale : result.locale));
        releaseSecondLocale();
      });
      const deadline = Date.now() + 3000;
      let paused = await getStatus();
      while ((paused.spontaneousProgress?.control?.state !== 'paused'
        || !paused.spontaneousProgress.control.retries['fr-CA']) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
        paused = await getStatus();
      }
      assert.equal(pauseResponse?.status, 200);
      assert.equal((await pauseResponse?.json()).spontaneousProgress.control.state, 'pausing');
      assert.equal(paused.spontaneousProgress?.control?.state, 'paused');
      const retry = paused.spontaneousProgress?.control?.retries['fr-CA'];
      assert.equal(retry?.attempt, 2);
      assert.ok(retry);
      await new Promise(resolve => setTimeout(resolve, Math.max(0, retry.after - Date.now()) + 50));
      assert.equal(frenchAttempts, 1, 'a paused run must not retry even after the backoff');
      assert.deepEqual(streamedLocales, [['en-US']]);
      assert.equal((await post('spontaneous/control', { id: paused.textRequest?.id, action: 'resume' })).status, 200);
      return await readResults;
    } finally {
      controller.abort();
      markSecondLocaleStarted();
      releaseSecondLocale();
      observeSpontaneousProgress = undefined;
      await readResults?.catch(() => undefined);
    }
  })();
  assert.deepEqual(streamedLocales, [['en-US'], guideLocales]);
  assert.equal(snapshots[0]?.textRequest?.kind, 'spontaneous-recording');
  assert.equal(frenchAttempts, 2);
  assert.equal(snapshots[0]?.spontaneousProgress?.targetSeconds, 360);
  assert.equal(snapshots[0]?.spontaneousProgress?.control?.limit, 2);
  assert.ok(snapshots.some(snapshot => snapshot.spontaneousProgress?.locales.every(locale => locale.state === 'generating')));
  assert.ok(snapshots.some(snapshot => snapshot.spontaneousProgress?.locales[0].topicCount === 4));
  assert.deepEqual(snapshots.at(-1)?.spontaneousProgress?.locales, [
    { locale: 'en-US', state: 'completed', topicCount: 6, estimatedSeconds: 360 },
    { locale: 'fr-CA', state: 'generating', topicCount: 0, estimatedSeconds: 0 },
  ]);
  assert.equal((await getStatus()).spontaneousProgress, undefined);
  const completedGuides = guideResults.filter(result => 'plan' in result);
  assert.deepEqual(completedGuides.map(({ plan }) => plan.locale), guideLocales);
  assert.deepEqual((await readdir(output)).sort(), filesBeforePreview);
  const guideSave = await post('spontaneous/save', { directory: output, format: 'xlsx', fileName: 'Topic guide',
    historyIds: completedGuides.map(({ historyId }) => historyId) });
  assert.equal(guideSave.status, 200);
  const savedGuides = await guideSave.json();
  assert.equal(savedGuides.length, 2);
  for (const [index, { plan, historyId }] of completedGuides.entries()) {
    const saved = spontaneousPlanSchema.parse(plan);
    assert.equal(saved.hours, 0.1);
    assert.equal(saved.minutesPerTopic, 2);
    assert.equal(saved.topics.length, index === 0 ? 6 : 4);
    assert.equal(estimatedPlanSeconds(saved), index === 0 ? 360 : 460);
    assert.ok(!spontaneousPlanSchema.safeParse({ ...saved, topics: saved.topics.slice(0, -1) }).success);
    assert.ok(!spontaneousPlanSchema.safeParse({ ...saved, topics: saved.topics.map((topic, position) =>
      position === 0 ? { ...topic, estimatedSeconds: 121 } : topic) }).success);
    const { minutesPerTopic: _budget, ...legacy } = saved;
    const oldTopic = { mainTopic: legacy.topics[0].mainTopic, questions: legacy.topics[0].questions };
    assert.ok(spontaneousPlanSchema.safeParse({ ...legacy, topics: [oldTopic] }).success);
    const file = savedGuides[index];
    assert.equal(file.path, path.join(output, `${saved.locale}_Topic_guide.xlsx`));
    const download = await fetch(`${url}history/${historyId}/exports/0`);
    assert.equal(download.status, 200);
    const text = await download.text();
    assert.match(text, /^Main topic\tOptional questions\r?\n/);
    assert.equal(text, spontaneousPlanText(saved));
    const exports = await (await fetch(`${url}history/${historyId}/exports`)).json();
    assert.deepEqual(exports, [
      { label: 'Topic guide (TXT)', name: `${saved.locale}_Spontaneous_Recording.txt` },
      { label: 'Topic guide (XLSX)', name: `${saved.locale}_Spontaneous_Recording.xlsx` },
    ]);
    const excel = await fetch(`${url}history/${historyId}/exports/1`);
    assert.equal(excel.status, 200);
    assert.match(excel.headers.get('Content-Disposition') ?? '', /_Spontaneous_Recording\.xlsx/);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await excel.arrayBuffer());
    const autoSaved = new ExcelJS.Workbook();
    await autoSaved.xlsx.readFile(file.path);
    assert.deepEqual(autoSaved.worksheets[0].getSheetValues(), workbook.worksheets[0].getSheetValues());
    const sheet = workbook.getWorksheet('Topic guide');
    assert.ok(sheet);
    assert.equal(sheet.rowCount, saved.topics.length + 1);
    assert.equal(sheet.columnCount, 2);
    assert.equal(sheet.getCell('A1').value, 'Main topic');
    assert.equal(sheet.getCell('B1').value, 'Optional questions');
    assert.equal(sheet.getCell('A2').value, saved.topics[0].mainTopic);
    assert.equal(sheet.getCell('B2').value, saved.topics[0].questions.join('\n'));
    assert.equal(sheet.getCell('B2').alignment.wrapText, true);
  }
  assert.match(completedGuides[1].plan.topics[0].questions[0], /Tu y vas/);
  const longGuide = await post('spontaneous', { hours: 1, locales: ['en-US'] });
  assert.equal(longGuide.status, 200);
  const [longResult] = await longGuide.json();
  const longPlan = spontaneousPlanSchema.parse(longResult.plan);
  assert.equal(longPlan.topics.length, 60);
  assert.ok(retriedRecentTopic);
  const previousKeys = new Set(completedGuides[0].plan.topics.map(topic => topicKey(topic.mainTopic)));
  assert.ok(longPlan.topics.every(topic => !previousKeys.has(topicKey(topic.mainTopic))));
  const txtSettings = { directory: output, format: 'txt', fileName: 'Spontaneous_Recording', historyIds: [longResult.historyId] };
  const savedTxt = await post('spontaneous/save', txtSettings);
  assert.equal(savedTxt.status, 200);
  const [txtFile] = await savedTxt.json();
  assert.equal(txtFile.path, path.join(output, 'en-US_Spontaneous_Recording.txt'));
  assert.equal(await readFile(txtFile.path, 'utf8'), spontaneousPlanText(longPlan));
  const duplicateGuide = await post('spontaneous/save', txtSettings);
  assert.equal(duplicateGuide.status, 200);
  const [duplicateResult] = await duplicateGuide.json();
  assert.match(duplicateResult.error, /not overwritten/);
  assert.equal(await readFile(txtFile.path, 'utf8'), spontaneousPlanText(longPlan));
  assert.equal((await fetch(`${url}history/${longResult.historyId}/exports/0`)).status, 200);

  const localizedPrompt = 'Get someone’s attention quietly, then react with surprise.';
  const localized = await post('generate', { ...brief, locales: ['fr-CA', 'ja-JP'], speakers: 1, oneSpeaker: true,
    utteranceCount: 1, prompt: localizedPrompt, expressionTags: true, allowAdditionalTags: true });
  assert.equal(localized.status, 200);
  const localizedResults: ScriptGenerationResult = await localized.json();
  for (const [locale, text] of [
    ['fr-CA', '[whispering] Hé, viens voir deux secondes. [stammering] Voyons donc… c’est vrai, ça?!'],
    ['ja-JP', '[whispering] ねえ、ちょっと。こっち見て。 [stammering] え…うそ、これ本物？！'],
  ]) {
    const instructions = calls.find(call => call.contentBrief === localizedPrompt && call.locale.includes(locale))?.instructions ?? '';
    assert.ok(instructions.includes(`selected speech locale (${locale})`));
    assert.match(instructions, /“Shh” and “Psst” as examples of what the speaker is doing, not words to copy/);
    assert.match(instructions, /normal script and conversational register/);
    assert.match(instructions, /“OMG” and “天啊” illustrate a spontaneous reaction, not mandatory wording/);
    assert.match(instructions, /ellipsis \(\.\.\. or …\).*\?!.*!!!.*locally natural punctuation forms, placement, and spacing/);
    assert.match(instructions, /roughly one in four utterances.*mix of cues/);
    assert.deepEqual(localizedResults.find(result => 'script' in result && result.script.locale === locale),
      { script: { locale, utterances: [{ speaker: 1, text }] } });
  }

  const toneRequest = { ...brief, locales: ['en-US'], speakers: 1, oneSpeaker: true,
    utteranceCount: 1, prompt: 'Try alternate agent tones.', expressionTags: true, allowAdditionalTags: true,
    expressionTagLists: { styles: ['cheerful', 'confident', 'curious', 'amused'], sounds: ['sighing'] } };
  const [included]: ScriptGenerationResult = await (await post('generate', toneRequest)).json();
  assert.ok('script' in included);
  assert.match(included.script.utterances[0].text, /\[cheerful\].*\[confident\]/);
  const [excluded]: ScriptGenerationResult = await (await post('generate', { ...toneRequest, excludeCallcenterTones: true })).json();
  assert.ok('script' in excluded);
  assert.match(excluded.script.utterances[0].text, /\[curious\].*\[amused\]/);
  const toneCalls = calls.filter(call => call.contentBrief === toneRequest.prompt);
  assert.equal(toneCalls.length, 3);
  assert.doesNotMatch(toneCalls[0].instructions, /Exclude these Callcenter turns agent tones/);
  assert.match(toneCalls[1].instructions, /Exclude these Callcenter turns agent tones: Apologetic, Reassuring, Empathetic, Generous, Attentive, Confident, Patient, Grateful, Cheerful/);
  assert.match(toneCalls[1].instructions, /Suggested style names: curious, amused\./);
  assert.match(toneCalls[2].instructions, /Replace excluded Callcenter tone tags: \[cheerful\], \[confident\]/);
  const [stillExcluded]: ScriptGenerationResult = await (await post('generate', {
    ...toneRequest, excludeCallcenterTones: true, prompt: 'Always return a Callcenter tone.',
  })).json();
  assert.ok('error' in stillExcluded && stillExcluded.error.includes('Excluded Callcenter tone tags remained after one correction'));
  const [untaggedToneResult]: ScriptGenerationResult = await (await post('generate', {
    ...toneRequest, excludeCallcenterTones: true, expressionTags: false,
  })).json();
  assert.ok('script' in untaggedToneResult);
  assert.equal(untaggedToneResult.script.utterances[0].text, 'Wait, that was your bike?');
  assert.match(calls.at(-1)?.instructions ?? '', /Avoid these deliveries even without tags/);
  assert.equal((await post('generate', { ...toneRequest, excludeCallcenterTones: true,
    expressionTagLists: { styles: ['cheerful'], sounds: [] } })).status, 400);
  const customToneRequest = { ...toneRequest, prompt: 'Use a custom tone list.', excludeCallcenterTones: true,
    callcenterAgentTones: ['Warm Welcome'], expressionTagLists: { styles: ['warm_welcome', 'cheerful', 'curious'], sounds: [] } };
  const [customToneResult]: ScriptGenerationResult = await (await post('generate', customToneRequest)).json();
  assert.ok('script' in customToneResult);
  assert.match(customToneResult.script.utterances[0].text, /^\[cheerful\]/);
  const customToneCalls = calls.filter(call => call.contentBrief === customToneRequest.prompt);
  assert.equal(customToneCalls.length, 2);
  assert.match(customToneCalls[0].instructions, /Exclude these Callcenter turns agent tones: Warm Welcome\./);
  assert.match(customToneCalls[0].instructions, /Suggested style names: cheerful, curious\./);
  assert.equal((await post('generate', { ...customToneRequest, callcenterAgentTones: ['Warm Welcome', 'warm_welcome'] })).status, 400);

  const story = await post('generate', { ...brief, locales: ['en-US'], speakers: 1, oneSpeaker: true,
    utteranceCount: 1, prompt: 'Tell one funny story.', expressionTags: true, allowAdditionalTags: true });
  assert.equal(story.status, 200);
  const [storyResult]: ScriptGenerationResult = await story.json();
  assert.ok('script' in storyResult);
  assert.match(storyResult.script.utterances[0].text, /\[laughing_harder\] walking a pig on a leash\. In a hat\. The pig\. Not the man\. \[bursts_out_laughing\]/);
  assert.match(calls.at(-1)?.instructions ?? '', /Rhetorical questions.*inside an utterance/);
  const storyCalls = calls.filter(call => call.contentBrief === 'Tell one funny story.');
  assert.ok(storyCalls[0]?.creativeMix);
  assert.deepEqual(storyCalls[0].creativeMix, storyCalls[1]?.creativeMix);
  assert.equal(storyCalls.length, 2);
  assert.match(storyCalls[1].instructions, /Only 0 of 1 utterances contained distinct style changes/);
  const repeatedStyle = await post('generate', { ...brief, locales: ['en-US'], speakers: 1, oneSpeaker: true,
    utteranceCount: 1, prompt: 'Only repeat the same style.', expressionTags: true, allowAdditionalTags: true });
  const [repeatedStyleResult]: ScriptGenerationResult = await repeatedStyle.json();
  assert.ok('error' in repeatedStyleResult && /Not enough multi-tag utterances after one correction/.test(repeatedStyleResult.error));
  assert.equal(calls.filter(call => call.contentBrief === 'Only repeat the same style.').length, 2);
  const repeatingBatchPrompt = 'Always repeat the same batch styles.';
  const repeatingBatch = await post('generate', { ...toneRequest, prompt: repeatingBatchPrompt, utteranceCount: 6 });
  const [repeatingBatchResult]: ScriptGenerationResult = await repeatingBatch.json();
  assert.ok('error' in repeatingBatchResult);
  assert.match(repeatingBatchResult.error, /Style tags were too repetitive after one correction/);
  assert.equal(calls.filter(call => call.contentBrief === repeatingBatchPrompt).length, 2);

  assert.equal((await post('settings', { deployment: 'not/a/deployment' }, 'PUT')).status, 400);
  assert.deepEqual(await (await post('settings', { deployment: '  text-saved  ' }, 'PUT')).json(), {
    deployment: 'text-saved', source: 'saved', secureStorageAvailable,
  });
  const restarted = await createApp(options);
  restarted.app.use(restarted.errors);
  server.removeListener('request', app);
  server.on('request', restarted.app);
  assert.deepEqual(await (await fetch(`${url}settings`)).json(), { deployment: 'text-saved', source: 'saved', secureStorageAvailable });
  const savedHistory = await (await fetch(`${url}history`)).json() as { id: string; kind: string; status: string }[];
  assert.ok(savedHistory.some(item => item.kind === 'generation-control' && item.status === 'completed'));
  assert.ok(savedHistory.some(item => item.kind === 'script-save' && item.status === 'partial'));
  const generationHistory = savedHistory.find(item => item.kind === 'generate' && item.status === 'completed');
  assert.ok(generationHistory);
  const generationDetail = await (await fetch(`${url}history/${generationHistory.id}`)).json();
  assert.ok(generationDetail.input.settings.prompt);
  assert.ok(generationDetail.output.locale);
  assert.ok(generationDetail.output.utterances.length > 0);
  const completeHistory = savedHistory.find(item => item.kind === 'generate' && item.status === 'completed' &&
    'title' in item && item.title === 'Complete script · en-US');
  assert.ok(completeHistory);
  const completeExports = await (await fetch(`${url}history/${completeHistory.id}/exports`)).json();
  assert.deepEqual(completeExports.map((item: { label: string }) => item.label), [
    'Complete script (TXT)', 'Complete script (XLSX)', 'Complete script · Tag guide (TXT)',
  ]);
  const guideDownload = await fetch(`${url}history/${completeHistory.id}/exports/2`);
  assert.equal(guideDownload.status, 200);
  assert.match(await guideDownload.text(), /\[triumphant\] — Triumphant: Land firmly on the achievement\./);
  const completeDetail = await (await fetch(`${url}history/${completeHistory.id}`)).json();
  assert.equal(await (await fetch(`${url}history/${completeHistory.id}/exports/0`)).text(), scriptFileText(completeDetail.output, 1));
  const callsBeforeAll = calls.length;
  const all = await post('generate', { ...brief, locales: catalog.map(option => option.value) });
  assert.equal(all.status, 200);
  const allResults: ScriptGenerationResult = await all.json();
  assert.deepEqual(allResults.map(result => 'script' in result ? result.script.locale : result.locale), catalog.map(option => option.value));
  assert.equal(calls.length - callsBeforeAll, catalog.length);
  assert.ok(calls.slice(callsBeforeAll).every(call => call.model === 'text-saved'));

  const improvement = { prompt: '  Reschedule a delivery.  ', style: brief.style, speakers: 2, consent: true };
  for (const patch of [{ prompt: '   ' }, { prompt: 'a'.repeat(MAX_SCRIPT_BRIEF_LENGTH + 1) }, { consent: false }]) {
    assert.equal((await post('improve-brief', { ...improvement, ...patch })).status, 400);
  }
  assert.equal(improvementCalls.length, 0);
  delete process.env.AZURE_SPEECH_KEY;
  const improved = await post('improve-brief', improvement);
  assert.equal(improved.status, 200);
  assert.deepEqual(await improved.json(), { suggestion: suggestedBrief });
  assert.equal(improvementCalls.length, 1);
  const [call] = improvementCalls;
  assert.equal(call.model, 'text-saved');
  assert.equal(call.contentBrief, 'Reschedule a delivery.');
  assert.equal(call.style, brief.style.trim());
  assert.equal(call.speakers, 2);
  assert.match(call.instructions, /Keep the original purpose, scenario, required topics and constraints/);
  const invalidSuggestion = await post('improve-brief', { ...improvement, prompt: 'Return too much.' });
  assert.equal(invalidSuggestion.status, 400);
  assert.match((await invalidSuggestion.json()).error, /original brief was not changed/);
  assert.equal(calls.length, callsBeforeAll + catalog.length);
  const foundrySettings = { deployment: 'text-responses', foundry: { endpoint: foundryEndpoint } };
  assert.equal((await post('settings', foundrySettings, 'PUT')).status, 400);
  assert.equal((await post('settings', {
    ...foundrySettings, foundry: { endpoint: 'https://example.com/openai/v1/responses', apiKey: 'test-foundry-key' },
  }, 'PUT')).status, 400);
  if (secureStorageAvailable) {
    const savedFoundry = await post('settings', {
      ...foundrySettings, foundry: { endpoint: new URL(foundryEndpoint).origin, apiKey: 'test-foundry-key' },
    }, 'PUT');
    assert.equal(savedFoundry.status, 200);
    const shown = { ...foundrySettings, source: 'saved', secureStorageAvailable };
    assert.deepEqual(await savedFoundry.json(), shown);
    assert.deepEqual(await (await post('settings', foundrySettings, 'PUT')).json(), shown);
    const raw = await readFile(path.join(options.dataDir, 'script-generation-settings.json'), 'utf8');
    assert.doesNotMatch(raw, /test-foundry-key/);
    assert.equal((await post('settings', {
      ...foundrySettings, foundry: { endpoint: 'https://other-resource.services.ai.azure.com/openai/v1/responses' },
    }, 'PUT')).status, 400);
    const separate = await createApp({ ...options, endpoint: undefined, key: undefined });
    separate.app.use(separate.errors);
    server.removeListener('request', restarted.app);
    server.on('request', separate.app);
    assert.deepEqual(await (await fetch(`${url}settings`)).json(), shown);
    assert.deepEqual(await (await post('improve-brief', improvement)).json(), { suggestion: suggestedBrief });
    process.env.AZURE_SPEECH_KEY = 'test-speech-key';
    const generated = await post('generate', brief);
    assert.equal(generated.status, 200);
    assert.deepEqual(await generated.json(), [{ script: { locale: 'fr-CA', utterances: [
      { speaker: 1, text: 'Bonjour.' }, { speaker: 2, text: 'Merci.' },
    ] } }]);
    assert.deepEqual(foundryCalls, ['improve', 'generate']);
    const rejected = await post('improve-brief', { ...improvement, prompt: 'Mock rejected request' });
    assert.equal(rejected.status, 400);
    const diagnostic = await rejected.text();
    assert.match(diagnostic, /Foundry Responses returned HTTP 400. Azure rejected the JSON output format/);
    assert.match(diagnostic, /01234567-89ab-cdef-0123-456789abcdef/);
    assert.doesNotMatch(diagnostic, /Provider detail|test-foundry-key|Mock rejected request/);
    for (const [prompt, reason] of [
      ['Mock Responses content filter', 'content-filter'],
      ['Mock Responses refusal', 'model-refusal'],
    ]) {
      const response = await fetch(new URL('../recording-script/generate', url), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consent: true, locale: 'fr-CA', agentGender: 'male', recordedRole: 'Agent',
          domains: ['Travel'], totalCharacters: 600, prompt }),
      });
      assert.equal(response.status, 400);
      assert.match(await response.text(), reason === 'content-filter' ? /filtered both/ : /declined this request/);
      const log = await readFile(path.join(options.dataDir, 'recording-diagnostics.jsonl'), 'utf8');
      assert.doesNotMatch(log, /Private refusal text|Mock Responses|test-foundry-key/);
      const entry = JSON.parse(log.trim().split('\n').at(-1)!);
      assert.equal(entry.requestId, response.headers.get('X-Recording-Request-Id'));
      assert.equal(entry.reason, reason);
      assert.deepEqual(entry.provider, { api: 'responses', azureStatus: 200 });
      assert.equal(entry.attempt, reason === 'content-filter' ? 2 : 1);
    }
  }
});
