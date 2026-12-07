import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { CALLCENTER_TONE_STYLE_REQUIRED, callcenterAgentTonesSchema, DEFAULT_EXPRESSION_TAG_LISTS,
  expressionTagListsSchema, expressionTagRules, withoutCallcenterToneTags } from '../shared/scriptExpressionTags';
import {
  MAX_SCRIPT_AUDIO_HOURS, MAX_SCRIPT_BRIEF_LENGTH, MAX_SCRIPT_STYLE_LENGTH, MAX_SCRIPT_UTTERANCES, SCRIPT_EXPORT_BATCH_SIZE, SCRIPT_MS_PER_HOUR,
  DEFAULT_SCRIPT_ID_SETTINGS, scriptAudioMs, scriptIdSettingsSchema,
  scriptBriefFormat, scriptBriefImprovementSchema, scriptBriefSuggestionSchema, scriptRunExportSchema,
  scriptFileName, scriptFileText, scriptGenerationSchema, type ScriptExportResult,
  type ScriptExportFormat, type ScriptGenerationStatus, type ScriptLocaleOption,
} from '../shared/scriptGeneration';
import { studioLocaleLabel } from '../shared/studioVoices';
import type { AppRequest, AzureSettingsTarget } from './AzureSettings';
import { resultLocale } from './scriptGenerationProgress';
import { deleteBriefTemplate, loadBriefTemplates, loadDefaultBrief, saveBriefTemplate, saveDefaultBrief, updateBriefTemplate, MAX_TEMPLATE_NAME_LENGTH, type BriefTemplate } from './scriptBriefTemplates';
import { ScriptTags } from './ScriptTags';
import { RecordingScript } from './RecordingScript';
import { ScriptReview } from './ScriptReview';
import { SpontaneousRecording } from './SpontaneousRecording';
import { loadDefaultScriptLocales, saveDefaultScriptLocales } from './scriptLocaleDefaults';
import { defaultCallcenterTones, loadCallcenterToneDraft, MAX_CALLCENTER_TONE_DRAFT_LENGTH, parseTagNames,
  saveCallcenterToneDraft } from './callcenterToneDefaults';

const errorText = (error: unknown) => error instanceof Error ? error.message : 'Unexpected script generation error.';
const defaultStyleTags = DEFAULT_EXPRESSION_TAG_LISTS.styles.join(', ');
const defaultSoundTags = DEFAULT_EXPRESSION_TAG_LISTS.sounds.join(', ');
export const DEFAULT_SCRIPT_LOCALES = [
  'en-US', 'fr-FR', 'zh-HK', 'zh-CN', 'vi-VN', 'fil-PH', 'de-DE', 'id-ID', 'it-IT', 'ja-JP',
  'ko-KR', 'ms-MY', 'es-MX', 'th-TH', 'tr-TR',
] as const;
const CUSTOMER_SERVICE_SCENARIOS = `### Task
Write realistic agent-only calls in the target language.
Speakers: 1

### 4 Domains — 16 Utterances Total
Write 4 agent utterances per call, in this order:
* **Utterances 00001–00004 (Call 1 — Telecom):** Mobile roaming issue, eSIM activation, or home fiber outage. Verify **Customer Name** + **Billing/Service Address**.
* **Utterances 00005–00008 (Call 2 — Banking & Finance):** Blocked card abroad, unrecognized charge dispute, or wire transfer delay. Verify **Full Phone Number** + **Transaction Date**.
* **Utterances 00009–00012 (Call 3 — Delivery & Logistics):** Delayed/misdelivered parcel or delivery time-slot reschedule. Verify **Customer Name** + **Delivery Street Address** + **Delivery Date**.
* **Utterances 00013–00016 (Call 4 — Flight & Hotel Travel):** Rebook a flight or adjust a hotel booking after a flight change. Whenever reading back the route, give each endpoint's specific airport name as spoken locally, including the city when natural, then its matching uppercase 3-letter IATA code in parentheses: Hanoi Noi Bai (HAN) to Tokyo Narita (NRT). Do not use a city alone, such as Tokyo (NRT), or a bare code. Vary the route. Verify **Customer Name** + **Travel/Check-in Date** + **Phone Number**.
  In both scenarios, read back the revised itinerary in natural speech: the airline name, a plausible flight number with that airline's designator, and the departure and arrival dates and times in each airport's local time. Make the timing plausible for the route and say the arrival date explicitly, especially if it changes overnight. Keep the dates consistent with any hotel change. Present a proposed option before asking for approval and confirm the change only in a later utterance.

For each locale and run, vary the incident, cause, and resolution within each domain. Don't recycle a case by just swapping names, dates, or routes.

Cover the issue, verification, a concrete fix, and confirmation. Thank the caller and confirm the details match without reciting their full name, address, or phone number back. Read back only what needs checking. End any utterance at the question. Use at most 1 brief greeting across the calls; focus on solving the problem.
**Service Assurance:** Start EVERY agent reply by acknowledging the customer's request, details, or response before answering, verifying, proposing a fix, or confirming it. A few natural words are enough. Use each opener at most twice, never in a row. Don't promise unverified outcomes.

### Output Rules`;
const FORMAT = '1. **Format:** Return 16 utterances; no IDs, line numbers, headers, speaker labels, or stage directions. Write spoken words and punctuation without asterisks; parentheses only for airport codes.';
const DELIVERY_RULES = `2. **Spoken hesitations:** Use local fillers or pauses when the agent is checking something or thinking. Don't interrupt a clear explanation just to insert a filler.
   - Include **at least 2 hesitations per mini-call** (at least 8 total).
   - **Positional Distribution Rule:** Do NOT put them all at the start of lines—place at least half **in the middle of a sentence** or **between two sentences** inside the same utterance.
3. **Synthetic PII & Digit Formatting:** Use realistic localized dummy names, dates, street addresses, and full phone numbers; vary them across calls and never use \`Juniper\`, \`晴禾\`, or \`10/15/2026\`. Write ALL numbers, including dates, addresses, phone numbers, and durations, as **digits**.
4. **Colloquial Delivery:** Use short clauses and natural softeners. Keep the target language primary. In every locale, use what a local agent would actually say on the phone, not a formal translation. Mix in English words or acronyms where locals naturally do, e.g., email, booking, WhatsApp, invoice, meeting, package, ID, ATM, SMS, or QR. Prefer local equivalents when they sound more natural. No term is mandatory.`;

export const CUSTOMER_SERVICE_SCRIPT_BRIEF = `Script style: Customer_Services\n\n${CUSTOMER_SERVICE_SCENARIOS}\n${FORMAT}\n${DELIVERY_RULES}`;
export const EMOTION_STYLE_SCRIPT_BRIEF = `Script style: Emotion_Style
Speakers: 1

Write an Emotion/Style script for one expressive speaker in the target language.
Create relatable conversations someone in the target locale might actually have with a friend, relative, coworker, or neighbor. Draw on ordinary situations such as changing dinner plans, running late, forgetting something at home, clearing up a misunderstanding, or sharing good news. Vary the topics across lines rather than within a line. Each utterance should make sense on its own: give just enough context to tell what happened or what the speaker wants, and keep every follow-up connected to that same situation. This is not limited to customer-service calls.

Let emotion come from what just happened, not from an exaggerated premise or a tag pasted onto generic wording. Strong reactions should feel earned, and smaller moments can still be clearly expressive. Use specific, spoken wording, idiomatic interjections, rhythm and punctuation. If the delivery shifts, the next beat should be a believable reaction, clarification, or next step in the same moment.

Use the enabled expression-tag rules to produce [tag] spoken content. Treat the editable style and optional sound lists as suggestions, not a closed vocabulary. For similar expressions, choose one familiar label and reuse it consistently; for example, use either [determined] or [firm], not both for the same tone. Make at least half the utterances short passages with two or more distinct style tags. Keep the setup and reaction together on one line. Let a tag carry across short fragments until delivery genuinely shifts, then add a new tag at that beat. For example, a funny story can build from [chuckling] to [laughing_harder] to [bursts_out_laughing] as the punchline lands. Use underscores in multiword tags. Use optional sounds only where they fit naturally. Keep the delivery believable rather than constantly shouting or adding exclamation marks.

Vary situations, sentence lengths, emotional intensity and vocabulary. Write spoken dialogue from everyday life or a novel, using natural local conversational phrasing rather than literary narration or formal written prose. Use idiomatic contractions or particles where appropriate, without forcing slang or fillers. Use locally natural speech, not literal translations. All lines must be performable by the same single speaker. Do not write another speaker's replies.

Give the speaker a range of vocal deliveries, not just emotions. Build some moments around a mutter, stammer, brief shout, drawl, or other delivery that fits what is happening. Keep audible interjections in the spoken text. Use locally natural ways to hush someone, get their attention, or react with surprise, rather than copying “Shh”, “Psst”, “OMG”, or “天啊” across languages. Use punctuation as a delivery cue: “...” or “…” for a pause, “?!” for disbelief, and “!!!” for an occasional strong burst. Use the forms and spacing that feel natural in the target locale; don't force them into every line.

Follow the form's utterance count, or batch size when an audio-hours target is set. Return only spoken content and enabled tags: no IDs, numbering, headers, speaker labels, markdown or stage directions. The app supplies IDs. Use fictional details only.`;
export const DEFAULT_SCRIPT_BRIEF = EMOTION_STYLE_SCRIPT_BRIEF;
export const BUILT_IN_BRIEF_TEMPLATES = [
  { name: 'Emotion/Style script', prompt: DEFAULT_SCRIPT_BRIEF },
  { name: 'customer_services', prompt: CUSTOMER_SERVICE_SCRIPT_BRIEF },
] as const satisfies readonly BriefTemplate[];

export function extractScriptStyle(brief: string): string {
  const explicit = brief.match(/^[ \t]*(?:#{1,6}[ \t]+)?(?:\*\*)?(?:script style|style|tone)(?:\*\*)?:[ \t]*(?:\*\*)?([^\r\n]+)/im)?.[1];
  const description = brief.split(/\r?\n/).map(line => line.trim())
    .find(line => line && !line.startsWith('#'));
  const candidate = (explicit ?? description ?? '').replace(/[*`]/g, '').trim();
  const style = explicit ? candidate : candidate.replace(/^(?:write|generate|create|draft)\s+(?:(?:a|an)\s+)?/i, '')
    .split(/[.!?。！？](?:\s|$)|[。！？]/u, 1)[0];
  return style.slice(0, MAX_SCRIPT_STYLE_LENGTH).replace(/[\uD800-\uDBFF]$/, '').trim();
}
const runPath = '/api/script-generation/run';

export function ScriptGeneration({ request, active, connected, speechConfigured, deployment, onConfigure, onShowDetails }: {
  request: AppRequest;
  active: boolean;
  connected?: boolean;
  speechConfigured?: boolean;
  deployment?: string;
  onConfigure: (target: AzureSettingsTarget) => void;
  onShowDetails: (id: string) => void;
}) {
  const [selection, setSelection] = useState<string[]>();
  const defaultLocales = useRef<string[] | undefined>(undefined);
  const [localeDefaultMessage, setLocaleDefaultMessage] = useState<{ text: string; error?: true }>();
  const [catalog, setCatalog] = useState<ScriptLocaleOption[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const catalogRequest = useRef<AbortController>(undefined);
  const [localeSearch, setLocaleSearch] = useState('');
  const [localeError, setLocaleError] = useState('');
  const [styleOverride, setStyleOverride] = useState<string>();
  const [utteranceCount, setUtteranceCount] = useState('');
  const [totalAudioHours, setTotalAudioHours] = useState('');
  const [expressionTags, setExpressionTags] = useState(true);
  const [excludeCallcenterTones, setExcludeCallcenterTones] = useState(false);
  const [callcenterToneDraft, setCallcenterToneDraft] = useState(defaultCallcenterTones);
  const [savedCallcenterToneDraft, setSavedCallcenterToneDraft] = useState(defaultCallcenterTones);
  const [callcenterToneNotice, setCallcenterToneNotice] = useState<{ text: string; error?: true }>();
  useEffect(() => {
    try {
      const saved = loadCallcenterToneDraft(window.localStorage);
      if (saved !== undefined) {
        setCallcenterToneDraft(saved);
        setSavedCallcenterToneDraft(saved);
      }
    } catch {
      setCallcenterToneNotice({ text: 'Saved tones could not be loaded. The built-in list is shown instead.', error: true });
    }
  }, []);
  const callcenterTones = callcenterAgentTonesSchema.safeParse(parseTagNames(callcenterToneDraft));
  const callcenterToneFieldId = useId();
  const [styleTags, setStyleTags] = useState(defaultStyleTags);
  const [soundTags, setSoundTags] = useState(defaultSoundTags);
  const tagLists = expressionTagListsSchema.safeParse({ styles: parseTagNames(styleTags), sounds: parseTagNames(soundTags) });
  const generationTagLists = tagLists.success
    ? (excludeCallcenterTones && callcenterTones.success ? withoutCallcenterToneTags(tagLists.data, callcenterTones.data) : tagLists.data)
    : undefined;
  const [prompt, setPrompt] = useState(DEFAULT_SCRIPT_BRIEF);
  const briefFormat = scriptBriefFormat(prompt, true);
  const effectiveUtteranceCount = briefFormat.utteranceCount ?? utteranceCount;
  const hasAudioTarget = totalAudioHours.trim().length > 0;
  const [workspace, setWorkspace] = useState<'generate' | 'tags' | 'recording' | 'review' | 'spontaneous'>('generate');
  const [reviewBusy, setReviewBusy] = useState(false);
  const [defaultBrief, setDefaultBrief] = useState<string | null>(null);
  const [selectedTemplate, setSelectedTemplate] = useState<string>(BUILT_IN_BRIEF_TEMPLATES[0].name);
  const [customTemplates, setCustomTemplates] = useState<BriefTemplate[]>([]);
  const [templateName, setTemplateName] = useState('');
  const templateSaveHintId = useId();
  const localesHeadingId = useId();
  const [templateStatus, setTemplateStatus] = useState('');
  const [templateError, setTemplateError] = useState('');
  useEffect(() => {
    const errors: string[] = [];
    try { defaultLocales.current = loadDefaultScriptLocales(window.localStorage); }
    catch { setLocaleDefaultMessage({ text: 'Saved locale defaults could not be loaded. Built-in defaults will be used.', error: true }); }
    try { setCustomTemplates(loadBriefTemplates(window.localStorage)); }
    catch { errors.push('Saved templates could not be loaded. Built-in templates are still available.'); }
    try {
      const savedBrief = loadDefaultBrief(window.localStorage);
      if (savedBrief !== null) {
        setDefaultBrief(savedBrief);
        setSelectedTemplate('');
        setPrompt(savedBrief);
      }
    } catch { errors.push('Your default brief could not be loaded. The built-in brief is shown instead.'); }
    if (errors.length) setTemplateError(errors.join(' '));
  }, []);
  const templates = [...BUILT_IN_BRIEF_TEMPLATES, ...customTemplates];
  const selectedBrief = selectedTemplate === '' ? defaultBrief : templates.find(template => template.name === selectedTemplate)?.prompt;
  const selectedCustomTemplate = customTemplates.find(template => template.name === selectedTemplate);
  const briefEdited = selectedBrief !== prompt;
  const extractedStyle = extractScriptStyle(prompt);
  const style = styleOverride?.trim() || extractedStyle;
  const [suggestion, setSuggestion] = useState('');
  const [improvementError, setImprovementError] = useState('');
  const [directory, setDirectory] = useState('');
  const [fileName, setFileName] = useState('Emotion_Style');
  const [idPattern, setIdPattern] = useState(DEFAULT_SCRIPT_ID_SETTINGS.idPattern);
  const [idStart, setIdStart] = useState(DEFAULT_SCRIPT_ID_SETTINGS.idStart);
  const ids = scriptIdSettingsSchema.safeParse({ idPattern, idStart });
  const [runStatus, setRunStatus] = useState<ScriptGenerationStatus>();
  const [statusError, setStatusError] = useState('');
  const [commandPending, setCommandPending] = useState(false);
  const command = useRef({ pending: false, revision: 0 });
  const preview = runStatus?.run;
  const [saved, setSaved] = useState<ScriptExportResult>();
  const [exportFormat, setExportFormat] = useState<ScriptExportFormat>('txt');
  const [generationError, setGenerationError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [busy, setBusy] = useState<'improve' | 'save'>();
  const regeneration = preview?.regeneration;
  const isRegenerating = regeneration?.state === 'running';
  const previewResults = preview ? preview.input.locales.flatMap(locale => {
    const result = preview.results.find(result => resultLocale(result) === locale);
    const partial = preview.progress?.[locale]?.script;
    return result ? [result] : partial ? [{ script: partial }] : [];
  }) : [];
  const scripts = previewResults.flatMap(result => 'script' in result ? [result.script] :
    preview?.progress?.[result.locale]?.script ? [preview.progress[result.locale].script] : []);
  const previewIsGenerating = preview?.state === 'running' || preview?.state === 'pausing' ||
    preview?.state === 'stopping' || preview?.state === 'cancelling';
  const runStateLabel = preview
    ? isRegenerating && regeneration
      ? `Regenerating ${studioLocaleLabel(regeneration.locale)}`
      : ({
        running: preview.retryAt ? 'Waiting to retry' : 'Generating scripts',
        pausing: 'Pausing after the current requests finish',
        stopping: 'Stopping active requests',
        cancelling: 'Cancelling the run',
        paused: 'Paused',
        cancelled: 'Run cancelled',
        completed: 'Run finished',
        failed: 'Run interrupted',
      }[preview.state])
    : undefined;
  const textRequest = runStatus?.textRequest;
  const failedLocales = preview?.results.filter(result => 'error' in result && result.retryAfterMs === undefined).length ?? 0;
  const options = catalog.filter(option => option.label.toLowerCase().includes(localeSearch.trim().toLowerCase()));
  const locales = selection ?? [];
  const readyToImprove = !!connected && !!deployment && !!prompt.trim();
  const readyToGenerate = !!connected && !!deployment && !!speechConfigured && !catalogLoading && !localeError;
  const unavailable = !runStatus || !!statusError || runStatus.textBusy || !!busy || commandPending || reviewBusy;
  const canRegenerate = !unavailable && readyToGenerate && !isRegenerating && (!previewIsGenerating || preview?.state === 'running');
  const controlsDisabled = unavailable || previewIsGenerating || isRegenerating;

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (!command.current.pending) {
        const revision = command.current.revision;
        try {
          const status = await request<ScriptGenerationStatus>(runPath, undefined, 'GET', controller.signal);
          if (!controller.signal.aborted && revision === command.current.revision) {
            setRunStatus(status);
            setStatusError('');
          }
        } catch (error) {
          if (!controller.signal.aborted && revision === command.current.revision) setStatusError(errorText(error));
        }
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 1500);
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [active, request]);

  useEffect(() => {
    setSaved(undefined); setSaveError('');
  }, [preview?.id, regeneration?.state]);

  const loadLocales = useCallback(async (refresh: boolean) => {
    catalogRequest.current?.abort();
    const controller = new AbortController();
    catalogRequest.current = controller;
    const { signal } = controller;
    setCatalogLoading(true); setLocaleError('');
    try {
      const options = await request<ScriptLocaleOption[]>(`/api/script-generation/locales${refresh ? '?refresh=1' : ''}`, undefined, 'GET', signal);
      if (signal.aborted) return;
      const available = new Set(options.map(option => option.value));
      setCatalog(options);
      const saved = defaultLocales.current?.filter(code => available.has(code));
      setSelection(previous => (previous ?? (saved?.length ? saved : DEFAULT_SCRIPT_LOCALES)).filter(code => available.has(code)));
    } catch (error) {
      if (!signal.aborted) { setCatalog([]); setLocaleError(errorText(error)); }
    } finally { if (!signal.aborted) setCatalogLoading(false); }
  }, [request]);

  useEffect(() => {
    if (!active) return;
    if (!speechConfigured) { setCatalog([]); setCatalogLoading(false); setLocaleError(''); return; }
    void loadLocales(false);
    return () => catalogRequest.current?.abort();
  }, [active, loadLocales, speechConfigured]);

  function clearImprovement() {
    setSuggestion(''); setImprovementError('');
  }

  function chooseTemplate(name: string) {
    const brief = name === '' ? defaultBrief : templates.find(item => item.name === name)?.prompt;
    if (brief == null) return;
    if (briefEdited && !window.confirm('Switch templates and discard the unsaved changes to this brief?')) return;
    setSelectedTemplate(name); setPrompt(brief);
    setTemplateStatus(''); setTemplateError('');
    clearImprovement();
  }

  function updateTemplate() {
    setTemplateStatus(''); setTemplateError('');
    try {
      setCustomTemplates(updateBriefTemplate(window.localStorage, selectedTemplate, prompt));
      setTemplateStatus(`Updated template "${selectedTemplate}" in this browser.`);
    } catch (error) { setTemplateError(errorText(error)); }
  }

  function deleteTemplate() {
    if (!selectedCustomTemplate) return;
    const unsaved = briefEdited ? ' Unsaved changes to this brief will be discarded.' : '';
    if (!window.confirm(`Delete template "${selectedCustomTemplate.name}" from this browser?${unsaved}`)) return;
    setTemplateStatus(''); setTemplateError('');
    try {
      setCustomTemplates(deleteBriefTemplate(window.localStorage, selectedCustomTemplate.name));
      setSelectedTemplate(BUILT_IN_BRIEF_TEMPLATES[0].name);
      setPrompt(BUILT_IN_BRIEF_TEMPLATES[0].prompt);
      setTemplateStatus(`Deleted template "${selectedCustomTemplate.name}" from this browser.`);
      clearImprovement();
    } catch (error) { setTemplateError(errorText(error)); }
  }

  function saveTemplate() {
    setTemplateStatus(''); setTemplateError('');
    try {
      const { template, templates: savedTemplates } = saveBriefTemplate(
        window.localStorage, { name: templateName, prompt }, BUILT_IN_BRIEF_TEMPLATES,
      );
      setCustomTemplates(savedTemplates);
      setSelectedTemplate(template.name);
      setTemplateName('');
      setTemplateStatus(`Saved template "${template.name}" in this browser.`);
    } catch (error) { setTemplateError(errorText(error)); }
  }

  function saveCurrentDefaultBrief() {
    setTemplateStatus(''); setTemplateError('');
    try {
      saveDefaultBrief(window.localStorage, prompt);
      setDefaultBrief(prompt);
      setSelectedTemplate('');
      setTemplateStatus('Current brief saved as the default in this browser.');
    } catch (error) { setTemplateError(errorText(error)); }
  }

  async function improveBrief() {
    if (!readyToImprove || controlsDisabled) return;
    clearImprovement();
    if (briefFormat.error) { setImprovementError(briefFormat.error); return; }
    const input = scriptBriefImprovementSchema.safeParse({ prompt, style, speakers: 1, consent: true });
    if (!input.success) { setImprovementError(input.error.issues[0].message); return; }
    setBusy('improve');
    try {
      const response = await request<unknown>('/api/script-generation/improve-brief', input.data);
      const result = scriptBriefSuggestionSchema.safeParse(response);
      if (!result.success) throw new Error('The server did not return a usable brief suggestion.');
      setSuggestion(result.data.suggestion);
    } catch (error) { setImprovementError(errorText(error)); }
    finally { setBusy(undefined); }
  }

  async function runCommand(url: string, payload: unknown, onError: (message: string) => void = setGenerationError) {
    if (command.current.pending) return;
    command.current.pending = true;
    command.current.revision++;
    setCommandPending(true);
    setGenerationError('');
    try { setRunStatus(await request<ScriptGenerationStatus>(url, payload)); }
    catch (error) { onError(errorText(error)); }
    finally {
      command.current.pending = false;
      setCommandPending(false);
    }
  }

  async function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!readyToGenerate || controlsDisabled) return;
    setGenerationError('');
    if (!callcenterTones.success) {
      setGenerationError(callcenterTones.error.issues[0].message);
      return;
    }
    if (expressionTags && !tagLists.success) {
      setGenerationError('Fix the tag lists before generating.');
      return;
    }
    const countText = String(effectiveUtteranceCount).trim();
    const input = scriptGenerationSchema.safeParse({
      locales, style, speakers: 1, oneSpeaker: true,
      prompt, expressionTags, allowAdditionalTags: true, consent: true,
      ...(excludeCallcenterTones ? { excludeCallcenterTones } : {}),
      callcenterAgentTones: callcenterTones.data,
      ...(countText ? { utteranceCount: Number(countText) } : {}),
      ...(hasAudioTarget ? { totalAudioHours: Number(totalAudioHours) } : {}),
      ...(expressionTags && tagLists.success ? { expressionTagLists: tagLists.data } : {}),
    });
    if (!input.success) { setGenerationError(input.error.issues[0].message); return; }
    if (preview?.state === 'paused' && !window.confirm('Replace the paused run and its previews with a new run using the current settings?')) return;
    await runCommand(runPath, input.data);
  }

  function runAction(action: 'pause' | 'stop' | 'cancel' | 'resume' | 'restart' | 'regenerate' | 'stop-regeneration', locale?: string) {
    if (!preview || unavailable) return;
    if (action === 'cancel' && !window.confirm('Cancel this run? Completed previews will be kept.')) return;
    if (action === 'restart' && !window.confirm('Restart with the same settings? This replaces the current previews and makes new Azure requests.')) return;
    void runCommand(`${runPath}/action`, { id: preview.id, action, ...(locale === undefined ? {} : { locale }) });
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!preview || controlsDisabled) return;
    setSaveError(''); setSaved(undefined);
    setBusy('save');
    const results: ScriptExportResult = [];
    try {
      for (let index = 0; index < scripts.length; index += SCRIPT_EXPORT_BATCH_SIZE) {
        const input = scriptRunExportSchema.parse({
          directory: directory.trim().replace(/^"(.*)"$/, '$1'), style: preview.input.style, speakers: preview.input.speakers,
          runId: preview.id, locales: scripts.slice(index, index + SCRIPT_EXPORT_BATCH_SIZE).map(script => script.locale),
          fileName, ids: { idPattern, idStart },
          ...(exportFormat === 'xlsx' ? { format: exportFormat } : {}),
        });
        results.push(...await request<ScriptExportResult>('/api/script-generation/save', input));
        setSaved([...results]);
      }
    } catch (error) { setSaveError(errorText(error)); }
    finally { setBusy(undefined); }
  }

  return <section className="script-generation" aria-label="Script Generation">
    <div className="page-title"><h1>Script Generation</h1></div>
    <div className="button-row" role="group" aria-label="Script Generation workspace">
      <button type="button" className={workspace === 'generate' ? 'primary' : 'secondary'} aria-pressed={workspace === 'generate'}
        onClick={() => setWorkspace('generate')}>One speaker script</button>
      <button type="button" className={workspace === 'tags' ? 'primary' : 'secondary'} aria-pressed={workspace === 'tags'}
        onClick={() => setWorkspace('tags')}>Script tags</button>
      <button type="button" className={workspace === 'recording' ? 'primary' : 'secondary'} aria-pressed={workspace === 'recording'}
        onClick={() => setWorkspace('recording')}>Callcenter turns script</button>
      <button type="button" className={workspace === 'spontaneous' ? 'primary' : 'secondary'} aria-pressed={workspace === 'spontaneous'}
        onClick={() => setWorkspace('spontaneous')}>Spontaneous recording</button>
      <button type="button" className={workspace === 'review' ? 'primary' : 'secondary'} aria-pressed={workspace === 'review'}
        onClick={() => setWorkspace('review')}>Script review</button>
    </div>
    <p className="hint script-history-notice">Request details, including script text, are saved locally. Open Request history in the sidebar to review or delete them.</p>
    <div className="script-tag-workspace" hidden={workspace !== 'tags'}>
      <ScriptTags request={request} tagLists={tagLists.success ? tagLists.data : undefined}
        styleTags={styleTags} soundTags={soundTags}
        tagListsError={tagLists.success ? undefined : tagLists.error.issues[0]?.message}
        onStyleTagsChange={setStyleTags} onSoundTagsChange={setSoundTags}
        onResetTagLists={() => { setStyleTags(defaultStyleTags); setSoundTags(defaultSoundTags); }}
        canAdd={!!connected && !!deployment} azureBusy={previewIsGenerating || isRegenerating || !!textRequest || busy === 'improve' || reviewBusy}
        onConfigure={() => onConfigure(connected ? 'azure-text' : 'azure-openai')} />
    </div>
    <div className="script-generation" hidden={workspace !== 'generate'}>
    {(!connected || !deployment || !speechConfigured) && <div className="callout azure-settings-prompt">
      <span>Complete these Azure settings to generate scripts.</span>
      <div className="settings-shortcuts">
        {!connected && <button type="button" className="secondary" onClick={() => onConfigure('azure-openai')}>Configure Azure OpenAI</button>}
        {!deployment && <button type="button" className="secondary" onClick={() => onConfigure('azure-text')}>Configure text deployment</button>}
        {!speechConfigured && <button type="button" className="secondary" onClick={() => onConfigure('azure-speech')}>Configure Azure Speech</button>}
      </div>
    </div>}
    <form onSubmit={generate}>
      <section className="card script-generation-card">
        <h2>01 · Script brief</h2>
        <p className="muted">Generate an original script for each selected language and accent. The app adds utterance IDs such as <code>en-US_00001</code> in the preview and export; don't request IDs in the brief.</p>
        <fieldset disabled={!!busy || previewIsGenerating || isRegenerating}>
          <div className="filter-bar script-brief-controls one-speaker-controls">
            <label>Content brief template<select value={selectedTemplate} onChange={event => chooseTemplate(event.target.value)}>
              {defaultBrief !== null && <option value="">My default brief</option>}
              <optgroup label="Built-in templates">
                {BUILT_IN_BRIEF_TEMPLATES.map(({ name }) => <option key={name} value={name}>{name}</option>)}
              </optgroup>
              {!!customTemplates.length && <optgroup label="Saved templates">
                {customTemplates.map(({ name }) => <option key={name} value={name}>{name}</option>)}
              </optgroup>}
            </select></label>
            <label className="script-brief-style">Script style<input value={styleOverride ?? extractedStyle}
              onChange={event => { setStyleOverride(event.target.value); clearImprovement(); }}
              onBlur={event => { if (!event.target.value.trim()) setStyleOverride(undefined); }}
              maxLength={MAX_SCRIPT_STYLE_LENGTH} placeholder="e.g. Warm documentary narration" /></label>
            <label className="script-utterance-count">{hasAudioTarget ? 'Utterances per batch' : 'Utterances per locale'}<input required={!hasAudioTarget} type="number" min={1} max={MAX_SCRIPT_UTTERANCES}
              value={effectiveUtteranceCount} readOnly={briefFormat.utteranceCount !== undefined}
              placeholder={hasAudioTarget ? 'Auto' : 'Enter a count'}
              onChange={event => setUtteranceCount(event.target.value)} />
              {briefFormat.utteranceCount !== undefined && <small>From content brief</small>}</label>
            <label className="script-audio-target">Recording audio hours per language (optional)<input type="number" min={0.01} max={MAX_SCRIPT_AUDIO_HOURS} step="any"
              value={totalAudioHours} onChange={event => setTotalAudioHours(event.target.value)} placeholder="e.g. 0.1" /></label>
            <label className="script-expression-tags">Expression tags<select value={expressionTags ? 'on' : 'off'} onChange={event => setExpressionTags(event.target.value === 'on')}>
              <option value="on">On</option><option value="off">Off</option>
            </select></label>
            <label className="script-callcenter-tone-mode">Callcenter agent tones filter<select
              value={excludeCallcenterTones ? 'exclude' : 'include'} onChange={event => setExcludeCallcenterTones(event.target.value === 'exclude')}>
              <option value="include">Include</option><option value="exclude">Exclude</option>
            </select></label>
          </div>
          {briefFormat.error && <p className="error-text" role="alert">{briefFormat.error}</p>}
          {briefEdited && <small>Unsaved brief edits. {selectedCustomTemplate ? 'Update the selected template or save a new template to reuse them later.' : 'Save a new template to reuse them later.'}</small>}
          <label>Content brief<textarea required rows={4} maxLength={MAX_SCRIPT_BRIEF_LENGTH} value={prompt}
            onChange={event => { setPrompt(event.target.value); setTemplateStatus(''); clearImprovement(); }}
            placeholder="Describe the scenario, tone and topics. For example: A customer calls to reschedule a delivery. Confirm the new date and explain the next steps." /></label>
          <details className="script-preview">
            <summary>{expressionTags ? 'Expression tags applied: add tags where delivery changes' : 'Expression tags off: edit Callcenter agent tones'}</summary>
            <div className="script-tag-editor">
              <div className="script-callcenter-tones">
                <div className="script-callcenter-tones-header">
                  <label htmlFor={callcenterToneFieldId}>Callcenter agent tones</label>
                  <div className="script-callcenter-tone-actions">
                    {callcenterToneNotice && <small role={callcenterToneNotice.error ? 'alert' : 'status'}
                      className={callcenterToneNotice.error ? 'error-text' : 'muted'}>{callcenterToneNotice.text}</small>}
                    <button className="secondary" type="button" disabled={callcenterToneDraft === defaultCallcenterTones}
                      aria-label="Reset Callcenter agent tones" onClick={() => {
                        setCallcenterToneDraft(defaultCallcenterTones);
                        setCallcenterToneNotice(undefined);
                      }}>Reset</button>
                    <button className="secondary" type="button"
                      disabled={!callcenterTones.success || callcenterToneDraft === savedCallcenterToneDraft && !callcenterToneNotice?.error}
                      aria-label="Save Callcenter agent tones" onClick={() => {
                        try {
                          saveCallcenterToneDraft(window.localStorage, callcenterToneDraft);
                          setSavedCallcenterToneDraft(callcenterToneDraft);
                          setCallcenterToneNotice({ text: 'Saved in this browser.' });
                        } catch {
                          setCallcenterToneNotice({ text: 'Could not save tones in this browser.', error: true });
                        }
                      }}>Save</button>
                  </div>
                </div>
                <textarea id={callcenterToneFieldId} rows={2} maxLength={MAX_CALLCENTER_TONE_DRAFT_LENGTH} value={callcenterToneDraft}
                  aria-invalid={!callcenterTones.success} aria-describedby={callcenterTones.success ? undefined : `${callcenterToneFieldId}-error`}
                  onChange={event => { setCallcenterToneDraft(event.target.value); setCallcenterToneNotice(undefined); }} />
                {!callcenterTones.success && <small id={`${callcenterToneFieldId}-error`} className="error-text">
                  {callcenterTones.error.issues[0].message}
                </small>}
              </div>
              {expressionTags && <>
                <label>Suggested style tags<textarea rows={3} maxLength={4200} value={styleTags} onChange={event => setStyleTags(event.target.value)} /></label>
                <label>Optional sound tags<textarea rows={2} maxLength={4200} value={soundTags} onChange={event => setSoundTags(event.target.value)} /></label>
                <button className="text-button" type="button" disabled={styleTags === defaultStyleTags && soundTags === defaultSoundTags}
                  onClick={() => { setStyleTags(defaultStyleTags); setSoundTags(defaultSoundTags); }}>Reset tag lists</button>
                {generationTagLists ? (generationTagLists.styles.length
                  ? <ul className="script-tag-rules">{expressionTagRules(generationTagLists, true, true).map(rule => <li key={rule}>{rule}</li>)}</ul>
                  : <p className="error-text" role="alert">{CALLCENTER_TONE_STYLE_REQUIRED}</p>)
                  : !tagLists.success && <p className="error-text" role="alert">{tagLists.error.issues[0].message}</p>}
              </>}
            </div>
          </details>
          <div className="button-row">
            <button className="secondary" type="button" disabled={!readyToImprove || controlsDisabled} onClick={() => void improveBrief()}>Improve with AI</button>
            <small>Sends the brief, style and speaker count to Azure OpenAI in one request. Charges may apply.</small>
          </div>
          {busy === 'improve' && <p role="status">Improving your brief…</p>}
          {improvementError && <p className="error-text" role="alert">{improvementError}</p>}
          {suggestion && <div className="script-preview script-brief-suggestion">
            <p role="status">Suggestion ready. Your original brief is unchanged.</p>
            <label>Suggested brief<textarea readOnly rows={5} value={suggestion} /></label>
            <div className="button-row">
              <button type="button" className="secondary" onClick={() => { setPrompt(suggestion); setTemplateStatus(''); clearImprovement(); }}>Use suggestion</button>
              <button type="button" className="text-button" onClick={clearImprovement}>Keep original</button>
            </div>
          </div>}
          <div className="script-template-save-group">
            <div className="button-row script-template-save">
              <label>New template name<input value={templateName} maxLength={MAX_TEMPLATE_NAME_LENGTH} aria-describedby={templateSaveHintId}
                onChange={event => setTemplateName(event.target.value)}
                onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); if (!event.nativeEvent.isComposing) saveTemplate(); } }} /></label>
              <button className="secondary" type="button" disabled={!templateName.trim() || !prompt.trim()} onClick={saveTemplate}>Save as template</button>
              <button className="secondary" type="button" disabled={!prompt.trim()} onClick={saveCurrentDefaultBrief}>Save brief as default</button>
              {selectedCustomTemplate && <>
                <button className="secondary" type="button" disabled={!briefEdited || !prompt.trim()} onClick={updateTemplate}>Update template</button>
                <button className="secondary danger" type="button" onClick={deleteTemplate}>Delete template</button>
              </>}
            </div>
            <small id={templateSaveHintId} className="muted">Templates are saved in this browser. Built-in templates cannot be changed or deleted.</small>
            {templateStatus && <p role="status">{templateStatus}</p>}
            {templateError && <p className="error-text" role="alert">{templateError}</p>}
          </div>
        </fieldset>
      </section>
      <section className="card script-generation-card" aria-labelledby={localesHeadingId}>
        <h2 id={localesHeadingId}>02 · Languages / Accents</h2>
        <fieldset disabled={!!busy || previewIsGenerating || isRegenerating} aria-labelledby={localesHeadingId}>
          <p className="muted">Locales come from the Azure TTS voice catalog for your configured Azure Speech resource.</p>
          <div className="button-row">
            <button className="secondary" type="button" disabled={catalogLoading || !catalog.length || locales.length === catalog.length}
              onClick={() => setSelection(catalog.map(option => option.value))}>Select all</button>
            <button className="secondary" type="button" disabled={catalogLoading || !catalog.length || !locales.length} onClick={() => setSelection([])}>Clear all</button>
            <button className="secondary" type="button" disabled={catalogLoading || !speechConfigured} onClick={() => void loadLocales(true)}>Refresh locales</button>
            <button className="secondary" type="button" disabled={catalogLoading || !catalog.length || !locales.length} onClick={() => {
              try {
                saveDefaultScriptLocales(window.localStorage, locales);
                defaultLocales.current = [...locales];
                setLocaleDefaultMessage({ text: `Saved ${locales.length} ${locales.length === 1 ? 'locale' : 'locales'} as the default in this browser.` });
              } catch { setLocaleDefaultMessage({ text: 'Could not save your default locales in this browser.', error: true }); }
            }}>Save locales as default</button>
            {!!catalog.length && <span role="status">{locales.length} of {catalog.length} selected</span>}
          </div>
          {localeDefaultMessage && <p className={localeDefaultMessage.error ? 'error-text' : 'muted'} role={localeDefaultMessage.error ? 'alert' : 'status'}>{localeDefaultMessage.text}</p>}
          {catalogLoading && <p role="status">Loading Azure TTS locales…</p>}
          {localeError && <p className="error-text" role="alert">{localeError}</p>}
          {!!catalog.length && <><div className="filter-bar filter-bar--single"><label>Search Azure TTS locales<input value={localeSearch} onChange={event => setLocaleSearch(event.target.value)} placeholder="e.g. English, French, en-GB" /></label></div>
            <div className="script-locale-options" role="group" aria-label="Azure TTS locales">
              {options.length ? <div className="script-locale-columns">
                {options.map(({ value, label }) => <label key={value}><input type="checkbox" checked={locales.includes(value)} disabled={catalogLoading}
                  onChange={event => setSelection(event.target.checked ? [...locales, value] : locales.filter(locale => locale !== value))} />{label}</label>)}
              </div> : <p className="muted">No matching Azure TTS locales.</p>}
            </div></>}
        </fieldset>
        {deployment && <p className="muted">Text deployment: <strong>{deployment}</strong></p>}
        <div className="button-row">
          <button className="primary" disabled={controlsDisabled || !readyToGenerate || !locales.length} type="submit">Generate preview</button>
          {preview?.state === 'running' && <button className="secondary" type="button" disabled={unavailable} onClick={() => runAction('pause')}>Pause</button>}
          {(preview?.state === 'running' || preview?.state === 'pausing') &&
            <button className="secondary" type="button" disabled={unavailable} onClick={() => runAction('stop')}>Stop</button>}
          {(preview?.state === 'running' || preview?.state === 'pausing' || preview?.state === 'stopping' || preview?.state === 'paused') &&
            <button className="secondary danger" type="button" disabled={unavailable} onClick={() => runAction('cancel')}>Cancel</button>}
          {(preview?.state === 'paused' || preview?.state === 'failed') &&
            <button className="secondary" type="button" disabled={controlsDisabled} onClick={() => runAction('resume')}>Resume</button>}
          {preview && !previewIsGenerating &&
            <button className="secondary" type="button" disabled={controlsDisabled} onClick={() => runAction('restart')}>Restart</button>}
          {isRegenerating &&
            <button className="secondary" type="button" disabled={unavailable} onClick={() => runAction('stop-regeneration')}>Stop regeneration</button>}
          {textRequest && <button className="secondary" type="button" disabled={commandPending || textRequest.cancelling}
            onClick={() => void runCommand(`${runPath}/cancel-text`, { id: textRequest.id })}>Cancel text request</button>}
        </div>
        <small>Generation continues across browser refreshes. Each Azure OpenAI attempt may incur charges.</small>
        {!runStatus && !statusError && <p role="status">Checking generation status…</p>}
        {runStatus?.textBusy && <p role="status">{textRequest?.cancelling ? 'Cancelling Azure text request…' :
          textRequest?.kind === 'improve-brief' ? 'Improving the brief with Azure…' : 'Another Azure text request is running.'}</p>}
        {preview && <p role="status">{runStateLabel} · {preview.results.filter(result => 'script' in result).length}/{preview.input.locales.length} generated
          {failedLocales > 0 && ` · ${failedLocales} failed`}
          {preview.activeLocales.length > 0 && ` · ${preview.activeLocales.map(locale => studioLocaleLabel(locale)).join(', ')}`}
        </p>}
        {preview?.input.totalAudioHours !== undefined && Object.entries(preview.progress ?? {}).map(([locale, progress]) =>
          <p key={locale} role="status">{studioLocaleLabel(locale)} · {(progress.estimatedAudioMs / SCRIPT_MS_PER_HOUR).toFixed(3)} / {preview.input.totalAudioHours} estimated audio hours · {progress.batches} batches · {progress.script.utterances.length} utterances</p>)}
        {statusError && <p className="error-text" role="alert">Could not check generation status: {statusError}</p>}
        {preview?.error && <p className="error-text" role="alert">{preview.error}</p>}
        {generationError && <p className="error-text" role="alert">{generationError}</p>}
      </section>
    </form>

    <form className="card script-generation-card" onSubmit={save}>
      <h2>03 · Preview and save</h2>
      {!preview && <p className="muted">Generate a successful preview before saving. The destination folder only controls where the files are written.</p>}
      {preview && <p role="status">{preview.results.filter(result => 'script' in result).length} of {preview.input.locales.length} scripts completed.
        {Object.keys(preview.progress ?? {}).some(locale => !preview.results.some(result => 'script' in result && result.script.locale === locale)) && ' Partial batches are also available below.'}
        {failedLocales > 0 && ` ${failedLocales} failed.`}
        {scripts.length + failedLocales < preview.input.locales.length && ` ${preview.input.locales.length - scripts.length - failedLocales} ${previewIsGenerating ? 'pending' : 'unfinished'}.`}</p>}
      {preview && <small>Expression tags: {preview.input.expressionTags ? 'On' : 'Off'}. Callcenter agent tones: {preview.input.excludeCallcenterTones ? 'Excluded' : 'Included'}. Regenerate retries recoverable errors until it succeeds or you stop it. It uses the original brief and settings and replaces only that locale on success. Azure OpenAI charges may apply to each attempt.</small>}
      {preview && previewResults.map(result => {
        const locale = resultLocale(result);
        const label = studioLocaleLabel(locale);
        const needsRetry = 'error' in result && result.retryAfterMs !== undefined;
        const isRetrying = previewIsGenerating && needsRetry;
        const feedback = regeneration?.locale === locale ? regeneration : undefined;
        const actions = !isRetrying && <div className="script-locale-actions">
          <div className="button-row">
            {feedback?.state !== 'running' && <button className="secondary" type="button" disabled={!canRegenerate || preview.activeLocales.includes(locale)}
                aria-label={`Regenerate ${label}`} onClick={() => runAction('regenerate', locale)}>Regenerate</button>}
          </div>
          {feedback && <p className={feedback.state === 'error' ? 'error-text' : 'muted'}
            role={feedback.state === 'error' ? 'alert' : 'status'}>{feedback.message}</p>}
        </div>;
        const key = `${preview.id}:${locale}`;
        const script = 'script' in result ? result.script : preview?.progress?.[locale]?.script;
        const complete = preview?.results.some(result => 'script' in result && result.script.locale === locale);
        return script
          ? <details className="script-preview" key={key} open={locale === preview.firstLocale}>
            <summary>{scriptFileName(locale, fileName, exportFormat)} · {script.utterances.length} utterances · {(scriptAudioMs(script) / SCRIPT_MS_PER_HOUR).toFixed(3)} estimated audio hours{complete ? '' : ' · Partial'}</summary>
            {'error' in result && <p className="error-text" role="alert">{result.error}</p>}
            <pre>{ids.success ? scriptFileText(script, preview.input.speakers, ids.data) : 'Fix the ID settings below to preview IDs.'}</pre>
            {actions}
          </details>
          : <div className="script-preview script-locale-issue" key={key}>
            <p><strong>{label}</strong> · <span role={isRetrying ? 'status' : undefined}>{isRetrying ? 'Retrying' : needsRetry ? 'Retry pending' : 'Not generated'}</span></p>
            <p className={isRetrying ? 'muted' : 'error-text'}>{'error' in result ? result.error : ''}</p>
            {actions}
          </div>;
      })}
      <label className="script-export-field">File name<input value={fileName} disabled={controlsDisabled} maxLength={MAX_SCRIPT_STYLE_LENGTH} required
        onChange={event => { setFileName(event.target.value); setSaved(undefined); }} placeholder="e.g. Emotion_Style" />
        <small>Each file uses the locale prefix, for example {scriptFileName('en-US', fileName, exportFormat)}. Unsupported filename characters become underscores.</small></label>
      <label className="script-export-field">ID format<input value={idPattern} disabled={controlsDisabled} maxLength={100} required
        onChange={event => { setIdPattern(event.target.value); setSaved(undefined); }} />
        <small>Use {'{id}'} once for the sequential number and optionally {'{locale}'} for the language. For example: {'{locale}_{id}'} or {'emotion_{id}'}.</small></label>
      <label className="script-export-field">First ID<input value={idStart} disabled={controlsDisabled} inputMode="numeric" maxLength={18} required
        onChange={event => { setIdStart(event.target.value); setSaved(undefined); }} />
        <small>Digits only; leading zeros set the minimum width. Numbering restarts in each language file.</small></label>
      {!ids.success && <p className="error-text" role="alert">{ids.error.issues[0].message}</p>}
      <label>Destination folder<input value={directory} disabled={controlsDisabled} maxLength={2048}
        onChange={event => { setDirectory(event.target.value); setSaved(undefined); setSaveError(''); }}
        placeholder="C:\Users\You\Documents\Scripts" required /></label>
      <label>File type<select value={exportFormat} disabled={controlsDisabled}
        onChange={event => { setExportFormat(event.target.value === 'xlsx' ? 'xlsx' : 'txt'); setSaved(undefined); setSaveError(''); }}>
        <option value="txt">TXT (.txt)</option><option value="xlsx">Excel (.xlsx)</option>
      </select></label>
      <p className="muted">Paste an existing local folder path. {exportFormat === 'txt'
        ? 'TXT uses Studio-ready tab-separated IDs and spoken text.'
        : 'Excel contains ID and Content columns.'} Tagged scripts also save a separate localized Tag guide (TXT). Existing files are not overwritten.</p>
      <button className="primary" disabled={controlsDisabled || !scripts.length || !directory.trim() || !fileName.trim() || !ids.success} type="submit">
        {scripts.length === 1 ? 'Save 1 script' : scripts.length ? `Save ${scripts.length} scripts` : 'Save scripts'}
      </button>
      {busy === 'save' && <p role="status">Saving scripts…</p>}
      {saveError && <p className="error-text" role="alert">{saveError}</p>}
      {saved && <ul className="script-save-results" aria-live="polite">{saved.map(result => <li key={result.file}>
        {result.path && <span>Saved: {result.path}</span>}
        {result.error && <span className="error-text"> {result.file}: {result.error}</span>}
      </li>)}</ul>}
    </form>
    </div>
    <div className="recording-script-workspace" hidden={workspace !== 'recording'}>
      <RecordingScript request={request} active={active && workspace === 'recording'} connected={connected} speechConfigured={speechConfigured}
        deployment={deployment} onConfigure={onConfigure}
        azureBusy={previewIsGenerating || isRegenerating || busy === 'improve' || reviewBusy || (!!textRequest && textRequest.kind !== 'recording-script')} />
    </div>
    <div className="script-review-workspace" hidden={workspace !== 'review'}>
      <ScriptReview request={request} canReview={!!connected && !!deployment}
        azureBusy={!runStatus || !!statusError || previewIsGenerating || isRegenerating || !!textRequest || !!busy || commandPending}
        statusError={statusError} onConfigure={() => onConfigure(connected ? 'azure-text' : 'azure-openai')}
        onShowDetails={onShowDetails}
        onBusyChange={setReviewBusy} />
    </div>
    <div hidden={workspace !== 'spontaneous'}>
      <SpontaneousRecording request={request} catalog={catalog} initialLocales={locales} catalogLoading={catalogLoading}
        localeError={localeError} ready={readyToGenerate} blocked={controlsDisabled}
        progress={runStatus?.spontaneousProgress} cancelling={textRequest?.kind === 'spontaneous-recording' && textRequest.cancelling}
        commandPending={commandPending} onControl={(action, onError) => {
          if (textRequest?.kind === 'spontaneous-recording') {
            void runCommand('/api/script-generation/spontaneous/control', { id: textRequest.id, action }, onError);
          }
        }}
        refresh={() => {
          if (speechConfigured) void loadLocales(true);
          else onConfigure('azure-speech');
        }} onShowDetails={onShowDetails} />
    </div>
  </section>;
}
