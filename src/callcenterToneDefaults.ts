import { CALLCENTER_AGENT_TONES, callcenterAgentTonesSchema } from '../shared/scriptExpressionTags';

const storageKey = 'voices-playground.callcenter-agent-tones.v1';
export const MAX_CALLCENTER_TONE_DRAFT_LENGTH = 2500;
export const defaultCallcenterTones = CALLCENTER_AGENT_TONES.map(tone => tone.toLowerCase()).join(', ');
export const parseTagNames = (draft: string) => draft.split(/[,\n]/).map(name => name.trim()).filter(Boolean)
  .map(name => name.replace(/^\[([^\[\]]+)\]$/, '$1'));

function validateDraft(draft: string): void {
  if (draft.length > MAX_CALLCENTER_TONE_DRAFT_LENGTH)
    throw new Error('The Callcenter agent tone list is too long.');
  callcenterAgentTonesSchema.parse(parseTagNames(draft));
}

export function loadCallcenterToneDraft(storage: Pick<Storage, 'getItem'>): string | undefined {
  const saved = storage.getItem(storageKey);
  if (saved === null) return undefined;
  validateDraft(saved);
  return saved;
}

export function saveCallcenterToneDraft(storage: Pick<Storage, 'setItem'>, draft: string): void {
  validateDraft(draft);
  storage.setItem(storageKey, draft);
}
