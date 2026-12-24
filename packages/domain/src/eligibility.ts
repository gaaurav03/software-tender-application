import { completedFinancialYears, DAY, formatISTDate } from './dates';
import { formatINR, formatINRCompact } from './money';

export type CheckResult = 'pass' | 'pass_relaxation' | 'fail' | 'unknown' | 'info';
export type Relaxation = 'yes' | 'no' | 'unknown';

/** What a tender asks for. Every field is optional: absent means not found, never "not required". */
export interface TenderRequirements {
  /** Minimum average annual turnover, and over how many years. `0` with evidence means not required. */
  turnover?: { minAvgPaise: number; years: number } | null;
  experienceYears?: number | null;
  similarProjects?: { count: number; minValuePaise: number | null } | null;
  certificates?: string[] | null;
  mseRelaxation?: { turnover: Relaxation; experience: Relaxation } | null;
  startupRelaxation?: { turnover: Relaxation; experience: Relaxation } | null;
  emd?: { amountPaise: number | null; mseExempt: Relaxation } | null;
  consortium?: 'allowed' | 'not_allowed' | 'not_stated';
  subcontracting?: 'allowed' | 'not_allowed' | 'not_stated';
  location?: { onsiteRequired: boolean | null; place: string | null } | null;
  declarations?: string[] | null;
}

export interface Registration {
  type: string; // "GST", "Udyam", "DPIIT", "ISO 9001", "CMMI Level 3", "CERT-In" ...
  number?: string | null;
  validUntil?: string | null; // ISO date
}

export interface CompanyProfileData {
  name: string;
  /** Turnover per financial year, "2025-26" → paise. Missing years are unknown. */
  turnoverByFy: Record<string, number>;
  incorporatedOn: string | null; // ISO date
  projects: { title: string; client: string; clientType: 'government' | 'psu' | 'private'; valuePaise: number; completedOn: string | null }[];
  registrations: Registration[];
  mainSkills: string[];
  relatedSkills: string[];
  preferredValue: { minPaise: number; maxPaise: number };
  preferredStates: string[]; // empty = all India
  remotePreferred: boolean;
  onsiteStates: string[]; // states where we can staff on-site
  /** Standing documents for the checklist. */
  standingDocuments: { title: string; expiresOn: string | null }[];
}

export interface EligibilityCheck {
  key: string;
  label: string;
  result: CheckResult;
  requirement: string;
  ours: string;
  note?: string;
  /** Fact field the requirement came from, so the UI can show its evidence. */
  factField?: string;
}

export interface EligibilityResult {
  overall: 'pass' | 'pass_relaxation' | 'fail' | 'unknown';
  label: 'Appears eligible' | 'Appears eligible through relaxation' | 'Appears not eligible' | 'Needs checking';
  checks: EligibilityCheck[];
  missingProfile: string[];
}

const hasReg = (p: CompanyProfileData, re: RegExp) => p.registrations.find((r) => re.test(r.type));
const validAt = (r: Registration | undefined, at: Date) => !!r && (!r.validUntil || new Date(r.validUntil).getTime() >= at.getTime());

function relaxationApplies(
  which: 'turnover' | 'experience',
  req: TenderRequirements,
  profile: CompanyProfileData,
  at: Date,
): { applies: boolean; via: string | null; unknown: boolean } {
  const mse = req.mseRelaxation?.[which] ?? 'unknown';
  const startup = req.startupRelaxation?.[which] ?? 'unknown';
  const udyam = hasReg(profile, /udyam|mse|msme/i);
  const dpiit = hasReg(profile, /dpiit|startup/i);
  // Apply a relaxation only when this tender says yes (PRD §7).
  if (mse === 'yes' && validAt(udyam, at)) return { applies: true, via: 'MSE (Udyam) relaxation', unknown: false };
  if (startup === 'yes' && validAt(dpiit, at)) return { applies: true, via: 'Startup (DPIIT) relaxation', unknown: false };
  const unknown = (mse === 'unknown' && !!udyam) || (startup === 'unknown' && !!dpiit);
  return { applies: false, via: null, unknown };
}

export function checkEligibility(req: TenderRequirements, profile: CompanyProfileData, closingAt: Date | null, now: Date): EligibilityResult {
  const at = closingAt ?? now;
  const checks: EligibilityCheck[] = [];
  const missingProfile: string[] = [];

  // Turnover: average over the exact years the tender asks for.
  if (req.turnover === undefined || req.turnover === null) {
    checks.push({ key: 'turnover', label: 'Turnover', result: 'unknown', requirement: 'Not found in documents', ours: '—', factField: 'turnover_requirement' });
  } else if (req.turnover.minAvgPaise === 0) {
    checks.push({ key: 'turnover', label: 'Turnover', result: 'pass', requirement: 'Not required', ours: '—', factField: 'turnover_requirement' });
  } else {
    const years = completedFinancialYears(at, req.turnover.years);
    const missing = years.filter((y) => profile.turnoverByFy[y] === undefined);
    const requirement = `Average ${formatINRCompact(req.turnover.minAvgPaise)} over ${req.turnover.years} years (${years[years.length - 1]} to ${years[0]})`;
    if (missing.length) {
      missingProfile.push(...missing.map((y) => `Turnover for FY ${y}`));
      checks.push({ key: 'turnover', label: 'Turnover', result: 'unknown', requirement, ours: `Missing FY ${missing.join(', ')}`, note: 'Add these years to the company profile', factField: 'turnover_requirement' });
    } else {
      const sum = years.reduce((s, y) => s + (profile.turnoverByFy[y] ?? 0), 0);
      const avg = Math.floor(sum / years.length);
      const ours = `Average ${formatINRCompact(avg)}`;
      if (avg >= req.turnover.minAvgPaise) {
        checks.push({ key: 'turnover', label: 'Turnover', result: 'pass', requirement, ours, factField: 'turnover_requirement' });
      } else {
        const r = relaxationApplies('turnover', req, profile, at);
        checks.push(
          r.applies
            ? { key: 'turnover', label: 'Turnover', result: 'pass_relaxation', requirement, ours, note: `Passes through ${r.via}`, factField: 'turnover_requirement' }
            : r.unknown
              ? { key: 'turnover', label: 'Turnover', result: 'unknown', requirement, ours, note: 'Below requirement; relaxation not stated', factField: 'turnover_requirement' }
              : { key: 'turnover', label: 'Turnover', result: 'fail', requirement, ours, note: req.consortium === 'allowed' ? 'Consortium allowed' : undefined, factField: 'turnover_requirement' },
        );
      }
    }
  }

  // Experience in years.
  if (req.experienceYears === undefined || req.experienceYears === null) {
    checks.push({ key: 'experience', label: 'Experience', result: 'unknown', requirement: 'Not found in documents', ours: '—', factField: 'experience_years' });
  } else if (req.experienceYears === 0) {
    checks.push({ key: 'experience', label: 'Experience', result: 'pass', requirement: 'Not required', ours: '—', factField: 'experience_years' });
  } else if (!profile.incorporatedOn) {
    missingProfile.push('Date of incorporation');
    checks.push({ key: 'experience', label: 'Experience', result: 'unknown', requirement: `${req.experienceYears} years`, ours: 'Incorporation date missing', factField: 'experience_years' });
  } else {
    const years = Math.floor((at.getTime() - new Date(profile.incorporatedOn).getTime()) / (365.25 * DAY));
    const requirement = `${req.experienceYears} years`;
    const ours = `${years} years`;
    if (years >= req.experienceYears) checks.push({ key: 'experience', label: 'Experience', result: 'pass', requirement, ours, factField: 'experience_years' });
    else {
      const r = relaxationApplies('experience', req, profile, at);
      checks.push(
        r.applies
          ? { key: 'experience', label: 'Experience', result: 'pass_relaxation', requirement, ours, note: `Passes through ${r.via}`, factField: 'experience_years' }
          : { key: 'experience', label: 'Experience', result: r.unknown ? 'unknown' : 'fail', requirement, ours, note: req.consortium === 'allowed' ? 'Consortium allowed' : undefined, factField: 'experience_years' },
      );
    }
  }

  // Similar completed projects.
  if (req.similarProjects) {
    const { count, minValuePaise } = req.similarProjects;
    const qualifying = profile.projects.filter((p) => p.completedOn && (minValuePaise === null || p.valuePaise >= minValuePaise));
    const requirement = `${count} similar project${count === 1 ? '' : 's'}${minValuePaise ? ` of at least ${formatINRCompact(minValuePaise)}` : ''}`;
    if (profile.projects.length === 0) {
      missingProfile.push('Completed projects');
      checks.push({ key: 'similar_projects', label: 'Similar projects', result: 'unknown', requirement, ours: 'No projects in profile', factField: 'similar_projects' });
    } else {
      checks.push({
        key: 'similar_projects', label: 'Similar projects', result: qualifying.length >= count ? 'pass' : 'fail',
        requirement, ours: `${qualifying.length} qualifying`, note: qualifying.length >= count ? 'A person should confirm they count as similar' : undefined, factField: 'similar_projects',
      });
    }
  }

  // Registrations and certificates, valid on the closing date (EC-42).
  for (const cert of req.certificates ?? []) {
    const pattern = new RegExp(cert.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s*'), 'i');
    const reg = profile.registrations.find((r) => pattern.test(r.type));
    const key = `cert:${cert}`;
    if (!reg) {
      if (profile.registrations.length === 0) {
        missingProfile.push('Registrations and certificates');
        checks.push({ key, label: cert, result: 'unknown', requirement: 'Required', ours: 'Registrations not in profile', factField: 'certificates' });
      } else checks.push({ key, label: cert, result: 'fail', requirement: 'Required', ours: 'Not held', factField: 'certificates' });
    } else if (!validAt(reg, at)) {
      checks.push({ key, label: cert, result: 'fail', requirement: 'Valid on closing date', ours: `Expires ${formatISTDate(reg.validUntil!)}`, note: 'Expires before closing', factField: 'certificates' });
    } else {
      checks.push({ key, label: cert, result: 'pass', requirement: 'Required', ours: reg.validUntil ? `Valid until ${formatISTDate(reg.validUntil)}` : 'Held', factField: 'certificates' });
    }
  }

  // Deposit exemption is reported separately; it does not imply turnover or experience relaxation.
  if (req.emd) {
    const udyam = hasReg(profile, /udyam|mse|msme/i);
    const exempt = req.emd.mseExempt === 'yes' && validAt(udyam, at);
    checks.push({
      key: 'emd', label: 'Deposit (EMD)', result: 'info',
      requirement: req.emd.amountPaise === null ? 'Amount not stated' : req.emd.amountPaise === 0 ? 'Not required' : formatINR(req.emd.amountPaise),
      ours: exempt ? 'Exempt as MSE' : req.emd.mseExempt === 'unknown' ? 'Exemption not stated' : 'Deposit payable',
      factField: 'emd',
    });
  }
  if (req.consortium && req.consortium !== 'not_stated') {
    checks.push({ key: 'consortium', label: 'Consortium', result: 'info', requirement: req.consortium === 'allowed' ? 'Allowed' : 'Not allowed', ours: '—', factField: 'consortium' });
  }
  if (req.location?.onsiteRequired) {
    const place = req.location.place ?? 'buyer premises';
    const can = profile.onsiteStates.some((s) => place.toLowerCase().includes(s.toLowerCase()));
    checks.push({ key: 'location', label: 'On-site presence', result: can ? 'pass' : 'unknown', requirement: `On-site at ${place}`, ours: can ? 'Can staff on-site' : 'Not confirmed', factField: 'onsite' });
  }
  for (const d of req.declarations ?? []) {
    // The system never confirms declarations itself.
    checks.push({ key: `decl:${d}`, label: 'Declaration', result: 'info', requirement: d, ours: 'A person must confirm' });
  }

  const gating = checks.filter((c) => c.result !== 'info');
  const overall: EligibilityResult['overall'] = gating.some((c) => c.result === 'fail')
    ? 'fail'
    : gating.some((c) => c.result === 'unknown')
      ? 'unknown'
      : gating.some((c) => c.result === 'pass_relaxation')
        ? 'pass_relaxation'
        : 'pass';
  const label = ({ pass: 'Appears eligible', pass_relaxation: 'Appears eligible through relaxation', fail: 'Appears not eligible', unknown: 'Needs checking' } as const)[overall];
  return { overall, label, checks, missingProfile: [...new Set(missingProfile)] };
}
