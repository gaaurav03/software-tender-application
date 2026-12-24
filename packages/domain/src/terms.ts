/**
 * Whole-word, case-insensitive term matching (PRD §15).
 * Short terms such as ERP, MIS and GIS never match inside longer words ("ERPNext", "dismiss").
 * Spelling variants are folded before matching: licence/license, web site/website, e-office/eoffice.
 */

const VARIANTS: [RegExp, string][] = [
  [/\blicen[cs]e(s|d)?\b/g, 'license$1'],
  [/\bweb site(s)?\b/g, 'website$1'],
  [/\bdigiti[sz]ation\b/g, 'digitization'],
  [/\bdigiti[sz]e(d)?\b/g, 'digitize$1'],
  [/\borgani[sz]ation(s)?\b/g, 'organization$1'],
  [/\bcataloguing\b/g, 'cataloging'],
  [/\be (office|governance|procurement|learning|tender|portal|filing|services?)\b/g, 'e$1'],
  [/\bmobile apps?\b/g, 'mobile app'],
];

/** Lower-case, keep letters (any script, with their combining marks) and digits, collapse the rest to one space. */
export function normalizeText(s: string): string {
  let t = ` ${s.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim()} `;
  for (const [re, rep] of VARIANTS) t = t.replace(re, rep);
  return t;
}

export function containsTerm(normalized: string, term: string): boolean {
  const n = normalizeText(term).trim();
  if (!n) return false;
  return normalized.includes(` ${n} `) || normalized.includes(` ${n}s `) || normalized.includes(` ${n}es `);
}

/** Returns every term found in the text, in list order. */
export function findTerms(text: string, terms: readonly string[]): string[] {
  const n = normalizeText(text);
  return terms.filter((t) => containsTerm(n, t));
}

export function countTerms(text: string, terms: readonly string[]): number {
  const n = normalizeText(text);
  let count = 0;
  for (const t of terms) {
    const nt = normalizeText(t).trim();
    if (!nt) continue;
    let from = 0;
    const needle = ` ${nt} `;
    for (;;) {
      const i = n.indexOf(needle, from);
      if (i < 0) break;
      count++;
      from = i + needle.length - 1;
    }
  }
  return count;
}
