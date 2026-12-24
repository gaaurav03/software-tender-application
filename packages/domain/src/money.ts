/**
 * Money is integer paise. JS numbers are exact for integers up to 2^53 (about ₹90 lakh crore),
 * so we use number in TypeScript and BIGINT in PostgreSQL, and never do float arithmetic:
 * decimals such as "1.52 crore" are parsed digit by digit with BigInt.
 */

export type AmountParse =
  | { ok: true; paise: number; unit: Unit; text: string }
  | { ok: false; reason: string; text: string };

type Unit = 'rupee' | 'thousand' | 'lakh' | 'crore';
const UNIT_RUPEES: Record<Unit, bigint> = { rupee: 1n, thousand: 1_000n, lakh: 100_000n, crore: 10_000_000n };

const UNIT_PATTERNS: [Unit, RegExp][] = [
  ['crore', /\b(crores?|cr\.?|crs\.?)(?![a-z])/i],
  ['lakh', /\b(lakhs?|lacs?|lac|lakh)(?![a-z])/i],
  ['thousand', /\b(thousands?|k)(?![a-z])/i],
];

function detectUnit(s: string): Unit | null {
  for (const [unit, re] of UNIT_PATTERNS) if (re.test(s)) return unit;
  return null;
}

/** Phrases that mean "zero, explicitly". Unknown is never zero (PRD §6), so these need evidence. */
const EXPLICIT_ZERO = /\b(nil|not required|no emd|exempted?|no deposit|0\s*\/-?)\b/i;

/**
 * Parse an Indian amount such as "₹38,00,000", "Rs. 1.52 Crore", "38 lakh", "INR 1,90,000/-".
 * `unitHint` carries a unit stated elsewhere, for example a column heading "Value (₹ in lakh)" (EC-33).
 * A bare number below 1,000 with no unit anywhere is rejected: the unit is unclear.
 */
export function parseIndianAmount(text: string, opts: { unitHint?: string | null } = {}): AmountParse {
  const raw = text.trim();
  if (!raw) return { ok: false, reason: 'empty', text };
  if (/refer|as per|see (the )?document|hidden|not disclosed/i.test(raw)) {
    return { ok: false, reason: 'value not given in text', text }; // EC-32
  }
  const m = raw.replace(/₹|rs\.?|inr/gi, ' ').match(/(\d[\d,]*)(?:\.(\d+))?/);
  if (!m) {
    if (EXPLICIT_ZERO.test(raw)) return { ok: true, paise: 0, unit: 'rupee', text };
    return { ok: false, reason: 'no number found', text };
  }
  const intPart = m[1]!.replace(/,/g, '');
  const fracPart = m[2] ?? '';
  const unit = detectUnit(raw) ?? (opts.unitHint ? detectUnit(opts.unitHint) : null);
  const hasGrouping = m[1]!.includes(',');

  if (!unit) {
    if (fracPart.length > 2) return { ok: false, reason: 'unit unclear', text };
    if (!hasGrouping && BigInt(intPart) < 1000n && BigInt(intPart) !== 0n) {
      return { ok: false, reason: 'unit unclear', text };
    }
  }
  const u = unit ?? 'rupee';
  // paise = (int + frac) * unitRupees * 100, computed exactly.
  const scale = 10n ** BigInt(fracPart.length);
  const numerator = (BigInt(intPart) * scale + BigInt(fracPart || '0')) * UNIT_RUPEES[u] * 100n;
  if (numerator % scale !== 0n) return { ok: false, reason: 'more precision than a paisa', text };
  const paise = numerator / scale;
  if (paise > BigInt(Number.MAX_SAFE_INTEGER)) return { ok: false, reason: 'amount too large', text };
  return { ok: true, paise: Number(paise), unit: u, text };
}

export function assertPaise(n: number): number {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`Invalid paise amount: ${n}`);
  return n;
}

/** Indian digit grouping: 3800000 → "38,00,000". */
export function groupIndian(digits: string): string {
  if (digits.length <= 3) return digits;
  const last3 = digits.slice(-3);
  let rest = digits.slice(0, -3);
  const groups: string[] = [];
  while (rest.length > 2) {
    groups.unshift(rest.slice(-2));
    rest = rest.slice(0, -2);
  }
  if (rest) groups.unshift(rest);
  return `${groups.join(',')},${last3}`;
}

/** "₹38,00,000" (paise shown only when non-zero). */
export function formatINR(paise: number | null | undefined): string {
  if (paise === null || paise === undefined) return 'Not stated';
  assertPaise(paise);
  const rupees = Math.trunc(paise / 100);
  const p = paise % 100;
  return `₹${groupIndian(String(rupees))}${p ? `.${String(p).padStart(2, '0')}` : ''}`;
}

/** Compact form for tight UI: "₹38 lakh", "₹1.52 crore", "₹45,000". Display only. */
export function formatINRCompact(paise: number | null | undefined): string {
  if (paise === null || paise === undefined) return 'Not stated';
  const rupees = BigInt(Math.trunc(paise / 100));
  const fmt = (unit: bigint, name: string) => {
    const hundredths = (rupees * 100n) / unit; // truncated to 2 decimals
    const whole = hundredths / 100n;
    const frac = hundredths % 100n;
    const fracStr = frac === 0n ? '' : `.${frac.toString().padStart(2, '0').replace(/0$/, '')}`;
    return `₹${groupIndian(whole.toString())}${fracStr} ${name}`;
  };
  if (rupees >= 10_000_000n) return fmt(10_000_000n, 'crore');
  if (rupees >= 100_000n) return fmt(100_000n, 'lakh');
  return `₹${groupIndian(rupees.toString())}`;
}

export const lakh = (n: number) => n * 100_000 * 100;
export const crore = (n: number) => n * 10_000_000 * 100;
