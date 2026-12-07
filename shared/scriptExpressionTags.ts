const EXPRESSION_TAGS = 'amazed, amused, angry, annoyed, anxious, appreciative, calm, cautious, concerned, confident, confused, curious, defeated, defensive, defiant, determined, disappointed, disgusted, doubtful, ecstatic, encouraging, excited, fast, fearful, frustrated, happy, hesitant, hurt, impatient, impressed, intrigued, joking, laughing, optimistic, painful, panicked, panting, pleading, proud, quiet, reassuring, reflective, relieved, remorseful, resigned, sad, sarcastic, secretive, serious, shocked, shouting, shy, skeptical, slow, struggling, surprised, suspicious, sympathetic, terrified, upset, urgent, whispering';
export const EXPRESSION_TAG_NAMES = EXPRESSION_TAGS.split(', ');
export const SOUND_TAG_NAMES = ['laughter', 'coughing', 'throat_clearing', 'breathing', 'sighing', 'yawning'];
export const CALM_TAG_LIMIT = 4;
export const minimumMultiBeatUtterances = (utteranceCount: number) => Math.ceil(utteranceCount / 2);
export const LOCAL_SPOKEN_INTERJECTIONS = 'When someone naturally hushes another person, quietly gets their attention, hesitates, or reacts aloud, write the actual spoken interjection outside brackets. Treat English “Shh” and “Psst” as examples of what the speaker is doing, not words to copy. Likewise, “OMG” and “天啊” illustrate a spontaneous reaction, not mandatory wording. Use an idiomatic equivalent in the selected locale’s normal script and conversational register; it may be a sound, particle, or short phrase. Use borrowed expressions or abbreviations only when a local speaker would actually say them. Omit the interjection if none fits; do not force one into every line.';
export const LOCAL_EXPRESSIVE_PUNCTUATION = 'Use expressive punctuation to cue a natural reading in the selected locale. For example, an ellipsis (... or …) can mark a hesitation or trailing thought, ?! can mark an incredulous question, and !!! can mark an exceptional burst of excitement or urgency. Use locally natural punctuation forms, placement, and spacing rather than copying these marks literally into every language. Use strong marks selectively, and let the wording and rhythm carry the feeling too.';

const VOICED_DELIVERY_TAGS = ['whispering', 'muttering', 'shrieking', 'groaning', 'stammering', 'drawling', 'shouting', 'purring'];

const tagNameSchema = z.string().trim().toLowerCase().max(40).regex(
  /^\p{L}[\p{L}\p{N}_-]*$/u, 'Tag names must start with a letter and contain only letters, numbers, underscores, or hyphens.',
);
export const expressionTagListsSchema = z.object({
  styles: z.array(tagNameSchema).min(1, 'Add at least one style tag.').max(100),
  sounds: z.array(tagNameSchema).max(100),
}).strict().refine(({ styles, sounds }) =>
  new Set([...styles, ...sounds]).size === styles.length + sounds.length, 'Tag names must be unique across both lists.');
export type ExpressionTagLists = z.infer<typeof expressionTagListsSchema>;

export const DEFAULT_EXPRESSION_TAG_LISTS: ExpressionTagLists = {
  styles: EXPRESSION_TAG_NAMES,
  sounds: SOUND_TAG_NAMES,
};

export const CALLCENTER_AGENT_TONES = [
  'Apologetic', 'Reassuring', 'Empathetic', 'Generous', 'Attentive', 'Confident', 'Patient', 'Grateful', 'Cheerful',
] as const;
export const MAX_CALLCENTER_AGENT_TONES = 50;
export const callcenterToneTagKey = (name: string) => name.trim().toLowerCase().replace(/[\s_-]+/gu, '_');
export const callcenterAgentTonesSchema = z.array(z.string().trim().max(40, 'Tone names must be at most 40 characters.')
  .regex(/^\p{L}[\p{L}\p{M}\p{N}]*(?:[ _-]+[\p{L}\p{M}\p{N}]+)*$/u, 'Use letters, numbers, spaces, underscores, or hyphens in tone names.'))
  .min(1, 'Enter at least one Callcenter agent tone.')
  .max(MAX_CALLCENTER_AGENT_TONES, `Enter no more than ${MAX_CALLCENTER_AGENT_TONES} Callcenter agent tones.`)
  .refine(tones => new Set(tones.map(callcenterToneTagKey)).size === tones.length, 'Callcenter agent tones must be unique.');

export function withoutCallcenterToneTags({ styles, sounds }: ExpressionTagLists, tones: readonly string[]): ExpressionTagLists {
  const excluded = new Set(tones.map(callcenterToneTagKey));
  return {
    styles: styles.filter(name => !excluded.has(callcenterToneTagKey(name))),
    sounds: sounds.filter(name => !excluded.has(callcenterToneTagKey(name))),
  };
}

export const callcenterToneExclusion = (tones: readonly string[]) =>
  `Exclude these Callcenter turns agent tones: ${tones.join(', ')}. Avoid these deliveries even without tags; do not reintroduce them through synonymous tags. Follow this setting even if the brief or other cues suggest these tones. Choose distinct deliveries while keeping the situations and spoken content natural.`;
export const CALLCENTER_TONE_STYLE_REQUIRED = 'Keep at least one suggested style tag outside the excluded Callcenter agent tones.';

export function expressionTagRules({ styles, sounds }: ExpressionTagLists, allowAdditional = false, spokenBeats = false): string[] {
  const first = styles.includes('concerned') ? 'concerned' : styles[0];
  const second = styles.includes('curious') ? 'curious' : styles.find(name => name !== first) ?? first;
  return [
    'Expression tags are ON. Apply these tag rules even if the content brief gives conflicting tag instructions.',
    spokenBeats
      ? 'Start every utterance with a style tag in square brackets. Add another style tag only where the delivery genuinely changes, even mid-sentence. A style can carry across several sentences or short fragments. For example: [chuckling] And then the door opens, right? [laughing_harder] It was the dog. In a raincoat. [bursts_out_laughing] I couldn’t even look at him!'
      : `Prefix every spoken sentence with exactly 1 emotion/style tag in square brackets: [${first}] I can help. [${second}] Is the eSIM inactive?`,
    ...(spokenBeats ? [
      'Make at least half the utterances short, self-contained spoken passages with two or more distinct style tags. Keep the setup, reaction, or punchline together in the same utterance, not separate rows. Write a new spoken beat after each tag. Repeating the same tag or adding a sound tag does not count as a style change. Keep the other utterances short where it feels natural.',
      'Plan several moments in each locale batch around how the voice sounds, not just how the speaker feels. Aim for roughly one in four utterances to include a distinctive vocal delivery or an enabled sound, with a mix of cues across the batch rather than defaulting to whispering. Vary quiet and abrupt deliveries, rhythm, and intensity where the scene supports them; do not force every cue into every batch.',
      `Suggested vocal delivery tags for spoken words: ${VOICED_DELIVERY_TAGS.filter(tag => !sounds.includes(tag)).map(tag => `[${tag}]`).join(', ') || 'use the suggested style names'}.${sounds.includes('shouting') ? '' : ' Use [shouting] for a loud outburst.'} For a sharp line that is not loud, choose a fitting tone such as urgent instead. Do not use [barking] for spoken words. Purring means a soft, smooth human delivery. Put words after each delivery tag; a standalone sigh or groan is a sound, not a style shift.`,
    ] : []),
    allowAdditional
      ? `Suggested style names: ${styles.join(', ')}. You may add suitable expressive style tags beyond this list. Use lowercase tag names starting with a letter, with only letters, numbers, underscores or hyphens, at most 40 characters. Vary styles naturally; do not overuse neutral delivery.`
      : `Use only these style names: ${styles.join(', ')}.${styles.includes('calm') ? ` Use [calm] at most ${CALM_TAG_LIMIT} times per locale.` : ''}${styles.length > 1 ? ' Vary styles naturally.' : ''}`,
    sounds.length ? `Optional sound tags: ${sounds.map(name => `[${name}]`).join(', ')}. Use sparingly where the sound occurs, separate from the style tag.`
      : 'Do not include sound tags.',
    'Tags are non-spoken. Apart from tags, use spoken words and punctuation without asterisks.',
    ...(allowAdditional ? [
      'Use one familiar style tag for substantially similar emotions or delivery styles; for example, choose either [determined] or [firm], not both for the same tone. Prefer a fitting suggested name, reuse it consistently throughout the script, and add new tags only for meaningfully different expressions or intensity.',
      'Make the spoken wording itself naturally and intensely embody each expression: vivid specific stakes, idiomatic interjections, rhythm and punctuation, not neutral text with a tag attached. Strong expression must remain believable, varied and speakable; do not merely name the emotion or rely on shouting, capitals or repeated exclamation marks.',
    ] : []),
  ];
}
import { z } from 'zod';
