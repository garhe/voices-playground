import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { foundryResponsesEndpointSchema, scriptSettingsSchema, type ScriptDeploymentSettings } from '../shared/scriptGeneration';
import { speechRegionGroup, speechRegionGroups } from '../shared/speechRegions';
import type { StudioSpeechStatus, StudioVoice } from '../shared/studio';
import { sortStudioVoices, studioLocaleLabel, studioVoiceMatches, studioVoiceModel } from '../shared/studioVoices';

export type AppRequest = <T>(url: string, body?: unknown, method?: string, signal?: AbortSignal) => Promise<T>;
export type AzureSettingsTarget = 'azure-openai' | 'azure-realtime' | 'azure-text' | 'azure-speech';
type Action = (label: string, fn: () => Promise<void>) => Promise<void>;
const errorText = (error: unknown) => error instanceof Error ? error.message : 'Unexpected settings error.';

export function azureSettingsStatus(configured: boolean, source: 'saved' | 'environment' | 'none', detail?: string) {
  if (!configured) return 'Setup required';
  const label = source === 'saved' ? 'Saved locally' : source === 'environment' ? 'From environment' : 'Configured';
  return detail ? `${label} · ${detail}` : label;
}

export function AzureSettingsHeading({ id, title, status }: { id: AzureSettingsTarget; title: string; status?: string }) {
  return <div className="section-with-action azure-settings-card-heading">
    <h2 id={id} tabIndex={-1}>{title}</h2>
    {status && <span className="pill">{status}</span>}
  </div>;
}

export function useAzureSetting<T>(request: AppRequest, url: string) {
  const [value, setValue] = useState<T>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void request<T>(url, undefined, 'GET', controller.signal).then(result => {
      if (!controller.signal.aborted) { setValue(result); setError(''); }
    }, problem => {
      if (!controller.signal.aborted) setError(errorText(problem));
    });
    return () => controller.abort();
  }, [request, url, revision]);
  return { value, setValue, error, retry: () => { setError(''); setRevision(previous => previous + 1); } };
}

export function SpeechConnectionSettings({ request, status, busy, onAction, onSaved }: {
  request: AppRequest; status: StudioSpeechStatus; busy: boolean; onAction: Action;
  onSaved: (status: StudioSpeechStatus) => void;
}) {
  const [region, setRegion] = useState(status.region);
  const [customRegion, setCustomRegion] = useState(!!status.region && !speechRegionGroup(status.region));
  const [endpoint, setEndpoint] = useState(status.endpoint);
  const [key, setKey] = useState('');
  const [message, setMessage] = useState('');
  const [catalog, setCatalog] = useState<StudioVoice[]>();
  const [confirmRemove, setConfirmRemove] = useState(false);
  const draft = { region: region.trim(), endpoint: endpoint.trim(), apiKey: key.trim() };
  const canConnect = !!draft.region && (!!draft.apiKey ||
    (status.configured && draft.region === status.region && draft.endpoint === status.endpoint));
  const resourceDomain = (speechRegionGroup(draft.region) ?? speechRegionGroups[0]).resourceDomain;

  function clearResult() {
    setMessage(''); setCatalog(undefined);
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canConnect) return;
    void onAction('Saving Azure Speech connection', async () => {
      setMessage('');
      const value = await request<StudioSpeechStatus>('/api/studio/connection', draft, 'PUT');
      setRegion(value.region); setEndpoint(value.endpoint); setKey(''); setConfirmRemove(false);
      onSaved(value); setMessage('Azure Speech connection saved.');
    });
  }

  return <form onSubmit={save}>
    <p className="hint">Azure Voices Studio uses Speech for synthesis. Script Generation uses the same Speech connection for its locale list. Speech and Azure OpenAI use different credentials; saved keys are encrypted for your Windows account.</p>
    <div className="field-row">
      <label>Speech region<select value={customRegion ? 'other' : region} required disabled={busy} onChange={event => {
        const selected = event.target.value;
        const useCustom = selected === 'other';
        const next = useCustom ? '' : selected;
        setCustomRegion(useCustom);
        setRegion(next);
        setEndpoint(next === status.region ? status.endpoint : '');
        setKey('');
        clearResult();
      }}>
        <option value="" disabled>Select a region</option>
        {speechRegionGroups.map(group => <optgroup key={group.cloud} label={group.cloud}>
          {group.regions.map(([id, name]) => <option key={id} value={id}>{name} ({id})</option>)}
        </optgroup>)}
        <option value="other">Other (enter region code)</option>
      </select></label>
      {customRegion && <label>Speech region code<input value={region} required disabled={busy} placeholder="eastus" onChange={event => { setRegion(event.target.value); clearResult(); }} /></label>}
      <label>Custom resource endpoint (optional)<input type="url" value={endpoint} disabled={busy} placeholder={`https://your-resource.${resourceDomain}`} onChange={event => { setEndpoint(event.target.value); clearResult(); }} /></label>
      <label>Speech key<input type="password" value={key} disabled={busy} autoComplete="new-password"
        placeholder={status.configured && draft.region === status.region && draft.endpoint === status.endpoint ? 'Leave blank to keep current key' : 'Key 1 or 2'}
        onChange={event => { setKey(event.target.value); clearResult(); }} /></label>
    </div>
    <p className="hint">Use a Speech key for the selected region and resource. Testing shows the voices Azure returns without saving the connection or synthesizing audio.</p>
    <div className="button-row">
      <button className="secondary" type="submit" disabled={busy || !canConnect}>Save Speech connection</button>
      <button className="secondary" type="button" disabled={busy || !canConnect} onClick={event => {
        if (!event.currentTarget.form?.reportValidity()) return;
        clearResult();
        void onAction('Testing Azure Speech connection', async () => {
          const voices = await request<StudioVoice[]>('/api/studio/voices/preview', draft, 'POST');
          setCatalog(voices);
          setMessage(`Azure Speech connected. ${voices.length.toLocaleString()} voices returned for ${draft.region}; no audio was synthesized.`);
        });
      }}>Test Speech connection</button>
      {status.source === 'saved' && !confirmRemove && <button className="text-button danger" type="button" disabled={busy} onClick={() => setConfirmRemove(true)}>Remove saved Speech connection</button>}
    </div>
    {confirmRemove && <div className="connection-remove">
      <p className="hint">Remove the encrypted Speech key and saved settings? Environment settings will be used if present.</p>
      <div className="button-row">
        <button className="secondary danger" type="button" disabled={busy} onClick={() => {
          clearResult();
          void onAction('Removing Azure Speech connection', async () => {
            const value = await request<StudioSpeechStatus>('/api/studio/connection', undefined, 'DELETE');
            setCustomRegion(!!value.region && !speechRegionGroup(value.region));
            setRegion(value.region); setEndpoint(value.endpoint); setKey(''); setConfirmRemove(false);
            onSaved(value); setMessage('Saved Azure Speech connection removed.');
          });
        }}>Confirm Speech removal</button>
        <button className="text-button" type="button" disabled={busy} onClick={() => setConfirmRemove(false)}>Keep Speech connection</button>
      </div>
    </div>}
    {message && <p className="connection-success" role="status">{message}</p>}
    {catalog && <SpeechVoiceCatalog region={draft.region} voices={catalog} />}
  </form>;
}

function SpeechVoiceCatalog({ region, voices }: { region: string; voices: StudioVoice[] }) {
  const [search, setSearch] = useState('');
  const sorted = useMemo(() => sortStudioVoices(voices, { key: 'voice', direction: 'ascending' }), [voices]);
  const visible = useMemo(() => sorted.filter(voice => studioVoiceMatches(voice, {
    search, locales: [], gender: '', model: '', styles: 'any',
  })), [sorted, search]);

  return <section className="speech-voice-catalog">
    <h3>Text-to-speech voices for {region}</h3>
    {!voices.length ? <p className="hint">Azure returned no voices for this resource.</p> : <>
      <label>Search voices<input type="search" value={search} placeholder="Name, locale, gender or model"
        onChange={event => setSearch(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }} /></label>
      <p className="hint" role="status">Showing {visible.length.toLocaleString()} of {voices.length.toLocaleString()} voices.</p>
      {visible.length > 0 && <div className="table-scroll" tabIndex={0} role="region" aria-label="Regional voice catalog">
        <table><thead><tr><th scope="col">Voice</th><th scope="col">Primary language</th><th scope="col">Gender</th><th scope="col">Model</th></tr></thead>
          <tbody>{visible.map(voice => <tr key={voice.ShortName}>
            <th scope="row">{voice.DisplayName}<small>{voice.ShortName}</small></th>
            <td>{studioLocaleLabel(voice.Locale, voice.LocaleName)}</td><td>{voice.Gender}</td><td>{studioVoiceModel(voice)}</td>
          </tr>)}</tbody>
        </table>
      </div>}
    </>}
  </section>;
}

export function TextDeploymentSettings({ request, settings, busy, onAction, onSaved }: {
  request: AppRequest; settings: ScriptDeploymentSettings; busy: boolean; onAction: Action;
  onSaved: (settings: ScriptDeploymentSettings) => void;
}) {
  const [deployment, setDeployment] = useState(settings.deployment);
  const [endpoint, setEndpoint] = useState(settings.foundry?.endpoint ?? '');
  const [apiKey, setApiKey] = useState('');
  const [savedNow, setSavedNow] = useState(false);
  const useFoundry = !!endpoint.trim();
  const parsedEndpoint = useFoundry ? foundryResponsesEndpointSchema.safeParse(endpoint) : undefined;
  const keepKey = !!settings.foundry && !!parsedEndpoint?.success && parsedEndpoint.data === settings.foundry.endpoint;
  const unchanged = deployment.trim() === settings.deployment && (useFoundry === !!settings.foundry) && (!useFoundry || (keepKey && !apiKey.trim()));
  return <form onSubmit={event => {
    event.preventDefault();
    setSavedNow(false);
    void onAction('Saving text deployment', async () => {
      const input = scriptSettingsSchema.safeParse({ deployment, ...(useFoundry && { foundry: { endpoint, apiKey } }) });
      if (!input.success) throw new Error(input.error.issues[0].message);
      const value = await request<ScriptDeploymentSettings>('/api/script-generation/settings', input.data, 'PUT');
      setDeployment(value.deployment); setEndpoint(value.foundry?.endpoint ?? ''); setApiKey(''); onSaved(value); setSavedNow(true);
    });
  }}>
    <p className="hint">These settings apply only to Script Generation. Use a deployment that supports JSON mode.</p>
    <label>Deployment name<input disabled={busy} value={deployment} onChange={event => { setDeployment(event.target.value); setSavedNow(false); }} required
      maxLength={120} placeholder="Enter the deployment name only" autoComplete="off" spellCheck={false} /></label>
    <label>Foundry endpoint (optional)<input type="url" disabled={busy} value={endpoint} onChange={event => {
      setEndpoint(event.target.value); setApiKey(''); setSavedNow(false);
    }} maxLength={300} placeholder="https://your-resource.services.ai.azure.com/openai/v1/responses" spellCheck={false}
      aria-describedby="script-endpoint-hint" aria-invalid={useFoundry && !parsedEndpoint?.success} /></label>
    <p className="hint" id="script-endpoint-hint">{useFoundry
      ? parsedEndpoint?.success ? 'Scripts will use this Foundry resource after you save.' : 'Enter an Azure Foundry HTTPS resource URL or its /openai/v1/responses endpoint.'
      : settings.foundry ? 'Saving with the endpoint blank switches to the shared Azure OpenAI connection and removes the saved Foundry key.'
        : 'Leave this blank to use the shared Azure OpenAI connection.'}</p>
    {parsedEndpoint?.success && <>
      <label>Foundry API key<input type="password" disabled={busy || !settings.secureStorageAvailable} value={apiKey} onChange={event => {
        setApiKey(event.target.value); setSavedNow(false);
      }}
        required={!keepKey} maxLength={512} autoComplete="new-password" placeholder={keepKey ? 'Leave blank to keep the saved key' : 'Enter the key for this Foundry resource'} /></label>
      <p className="hint">{settings.secureStorageAvailable ? 'Use the key for this Foundry resource. It is encrypted for your Windows account.'
        : 'Saving a separate Foundry key requires Windows user encryption.'}</p>
    </>}
    <div className="button-row">
      <button className="secondary" type="submit" disabled={busy || !deployment.trim() || (settings.source === 'saved' && unchanged)
        || (useFoundry && (!parsedEndpoint?.success || (!keepKey && !apiKey.trim()) || !settings.secureStorageAvailable))}>Save deployment</button>
      {savedNow && unchanged && <small role="status">Deployment saved on this computer.</small>}
    </div>
  </form>;
}
