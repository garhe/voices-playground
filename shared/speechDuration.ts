export function speechEstimator(locale: string): (text: string) => number {
  let words: Intl.Segmenter;
  try { words = new Intl.Segmenter(locale, { granularity: 'word' }); }
  catch { words = new Intl.Segmenter(locale.split('-')[0], { granularity: 'word' }); }
  const language = locale.toLowerCase().split('-')[0];
  const defaultWordMs = language === 'th' ? 340 : 400;
  const hanMs = language === 'ja' ? 280 : 240;
  return text => {
    let ms = 0;
    for (const { segment, isWordLike } of words.segment(text.normalize('NFC'))) {
      if (!isWordLike) {
        if (/[.!?。！？…]/u.test(segment)) ms += 180;
        else if (/[,;:，、；：]/u.test(segment)) ms += 100;
        continue;
      }
      let wordPart = '';
      const addWordPart = () => {
        if (/^\p{Nd}+$/u.test(wordPart)) ms += Array.from(wordPart).length * 250;
        else if (/^[A-Z]{2,5}$/.test(wordPart)) ms += wordPart.length * 280;
        else if (wordPart) ms += defaultWordMs;
        wordPart = '';
      };
      for (const char of segment) {
        const unitMs = /\p{Script=Han}/u.test(char) ? hanMs
          : /[\p{Script=Hiragana}\p{Script=Katakana}ー]/u.test(char) ? 150
          : /\p{Script=Hangul}/u.test(char) ? 210 : 0;
        if (unitMs) { addWordPart(); ms += unitMs; }
        else wordPart += char;
      }
      addWordPart();
    }
    return ms;
  };
}
