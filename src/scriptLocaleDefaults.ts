import { z } from 'zod';
import { studioLocaleCodeSchema } from '../shared/studio';

const storageKey = 'voices-playground.default-script-locales.v1';
const localeList = z.array(studioLocaleCodeSchema).min(1)
  .refine(locales => new Set(locales.map(locale => locale.toLowerCase())).size === locales.length);

export function loadDefaultScriptLocales(storage: Pick<Storage, 'getItem'>): string[] | undefined {
  const saved = storage.getItem(storageKey);
  return saved === null ? undefined : localeList.parse(JSON.parse(saved));
}

export function saveDefaultScriptLocales(storage: Pick<Storage, 'setItem'>, locales: string[]): void {
  storage.setItem(storageKey, JSON.stringify(localeList.parse(locales)));
}
