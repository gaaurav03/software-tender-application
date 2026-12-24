/**
 * EC-12: titles and buyers in Hindi or another regional language. The original is always kept; an
 * English rendering is stored beside it and matching uses both. This is the rule-based fallback used
 * without an AI key: longest glossary phrase first, connector words dropped, unknown words left as they
 * are and the result marked incomplete so nobody mistakes it for a full translation.
 */

/** Devanagari, Bengali, Gurmukhi, Gujarati, Oriya, Tamil, Telugu, Kannada and Malayalam blocks. */
const INDIC = /[\u0900-\u0D7F]/;
const INDIC_WORD = /[\u0900-\u0D7F]+/g;

export const hasIndicScript = (text: string) => INDIC.test(text);

export interface Translation {
  text: string;
  /** False when some regional-language words had no glossary entry and were left untranslated. */
  complete: boolean;
  untranslated: string[];
}

/**
 * Glossary keys are regional-language phrases; values are English (an empty value drops the word,
 * for connectors such as "का"). Returns null when the text has nothing to translate.
 */
export function glossaryTranslate(text: string, glossary: Record<string, string>): Translation | null {
  if (!hasIndicScript(text)) return null;
  // Text in brackets that is already English is the portal's own translation: prefer it.
  const bracketed = text.match(/\(([^()\u0900-\u0D7F]{8,})\)/);
  if (bracketed) return { text: bracketed[1]!.trim(), complete: true, untranslated: [] };

  let out = text.normalize('NFC');
  const keys = Object.keys(glossary).sort((a, b) => b.length - a.length);
  for (const k of keys) {
    const key = k.normalize('NFC');
    // Match whole words only: the phrase must not sit inside a longer regional-language word.
    const re = new RegExp(`(^|[^\\u0900-\\u0D7F])${escapeRegExp(key)}(?=$|[^\\u0900-\\u0D7F])`, 'g');
    out = out.replace(re, (_m, pre: string) => `${pre} ${glossary[k]} `);
  }
  const untranslated = [...new Set(out.match(INDIC_WORD) ?? [])];
  const cleaned = out.replace(/\s+/g, ' ').replace(/\s+([,.;:)])/g, '$1').replace(/\(\s+/g, '(').trim();
  return { text: cleaned, complete: untranslated.length === 0, untranslated };
}

function escapeRegExp(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
