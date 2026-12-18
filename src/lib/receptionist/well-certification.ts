/**
 * Well certifications, escrow/lender/bank/FHA/VA inspections, and standalone
 * water testing are not SCWS appointments. Mike (voice and SMS) refers them
 * to Liam at Oasis Utility Services and must not offer or book a visit.
 *
 * A pump, tank, pressure, flow-rate, or no-water repair stays bookable,
 * including at a house that is in escrow or for sale. An explicit
 * certification ask is still not booked when the pump is also failing.
 * Talking about water test results they already have is not a request
 * to perform a test.
 */

export const OASIS_REFERRAL_NAME = 'Liam';
export const OASIS_REFERRAL_COMPANY = 'Oasis Utility Services';
export const OASIS_REFERRAL_PHONE = '(760) 496-4882';
export const OASIS_REFERRAL_EMAIL = 'Oasisutilityservices@outlook.com';
export const OASIS_REFERRAL_WEB = 'OasisUtilityServices.com';

export const WELL_CERT_REFERRAL_SPOKEN =
  `Southern California Well Service refers well certifications and water testing to ${OASIS_REFERRAL_NAME} at ${OASIS_REFERRAL_COMPANY}. ` +
  `His number is ${OASIS_REFERRAL_PHONE} and his email is ${OASIS_REFERRAL_EMAIL} (${OASIS_REFERRAL_WEB}). ` +
  `Do not offer a time and do not book a visit for a well certification, an escrow or lender well inspection, or a water test.`;

export const WELL_CERT_RULE = `## Well certifications and water testing (HARD RULE)
If they want a well certification (a "well cert" counts), a certification for their well, an escrow, lender, bank, FHA, or VA certification or inspection, or a water test (including water quality testing, a water sample, or a bacteria test): do not call checkSchedule or book_job. ${WELL_CERT_REFERRAL_SPOKEN}
A pump repair, pressure or tank problem, water-pressure or flow-rate check, no-water or low-water call, or a real-estate or escrow pump or equipment repair is still a normal service call: book that. Mentioning escrow, a lender, or real estate without asking for a certification or inspection is still that service call. Talking about water test results they already have, when the well or pump has a problem, is that service call. If they explicitly ask for a well, escrow, or lender certification, do not book a visit, even when the pump is also not working. Performing the test or the certification is not.`;

/** Escrow, lender, bank, and loan-program words. "va" and "fha" are whole words only. */
const TRANSACTION = String.raw`escrow|lenders?|lending|banks?|fha|va|hud|loans?|mortgages?`;
/** Inspection or certification words, not the bare abbreviation "cert". */
const CERT_FULL = String.raw`inspections?|certifications?|certificates?`;

function within(left: string, right: string, gap: number): RegExp {
  return new RegExp(String.raw`\b(?:${left})\b[^.]{0,${gap}}\b(?:${right})\b`);
}

function eitherOrder(a: string, b: string, gap: number): RegExp[] {
  return [within(a, b, gap), within(b, a, gap)];
}

/**
 * Explicit certification / transaction inspection. A repair symptom does not
 * make these bookable.
 */
const EXPLICIT_CERT_PATTERNS: RegExp[] = [
  /\bwell[-\s]+(?:certs?|certifications?|certificates?)\b/,
  within(String.raw`certifications?|certificates?`, 'well', 60),
  /\bcerts?\s+(?:for|on|of)\s+(?:the\s+|my\s+|our\s+|a\s+)?well\b/,
  /\bcertify(?:ing)?\s+(?:the\s+|my\s+|our\s+|a\s+)?well\b/,
  ...eitherOrder(TRANSACTION, CERT_FULL, 80),
  ...eitherOrder(TRANSACTION, String.raw`certs?`, 40),
  within(TRANSACTION, String.raw`well\s+(?:inspections?|test(?:s|ing)?|certs?|certifications?|certificates?)`, 40),
  within(String.raw`well\s+test(?:s|ing)?`, TRANSACTION, 40),
  new RegExp(String.raw`\bwell\s+inspections?\b[^.]{0,80}\b(?:${TRANSACTION}|certif|real\s+estate|realtors?|closing|sale)\b`),
  new RegExp(String.raw`\b(?:${TRANSACTION}|real\s+estate|realtors?)\b[^.]{0,80}\bwell\s+inspections?\b`),
  /\breal\s+estate\s+well\s+(?:certs?|certifications?|certificates?|inspections?|test(?:s|ing)?)\b/,
];

/**
 * Standalone water-quality testing. A bookable repair in the same text keeps
 * the visit on the service-call path. Pressure, flow, pump, and tank checks
 * are not water-quality testing.
 */
const WATER_QUALITY_PATTERNS: RegExp[] = [
  /\bwater\s+quality\s+test(?:ing)?\b/,
  /\bwater\s+samples?\b/,
  /\bbacteria(?:l)?\s+test(?:s|ing)?\b/,
  /\btest(?:ing)?\s+for\s+bacteria\b/,
  /\bwater\s+test(?:ing)?\b/,
  /\btest(?:ing)?\s+(?:my|the|our|your)\s+(?:well\s+)?water\b(?![\s-]*(?:'s)?[\s-]*(?:pressure|flow|pumps?|tanks?|switch(?:es)?|levels?)\b)/,
  /\bhave\s+(?:the\s+|my\s+|our\s+|your\s+)?(?:well\s+)?water\s+tested\b/,
];

/** Failure symptoms and hydraulic checks that stay on the $200 service-call path. */
const REPAIR_RE =
  /\b(?:no water|low water|without water|out of water|low(?:er)? pressure|no pressure|zero pressure|lost pressure|pressure tank|pressure switch|leak(?:ing)?|not working|won'?t (?:start|run|turn)|burn(?:t|ing)|short[- ]cycl\w*|cycl(?:e|ing)|dry well|pump (?:is )?(?:out|dead|failed|broken|bad)|replace(?:ment)?(?: the)? pump|pump (?:repair|replacement)|equipment repair|tank (?:is )?(?:bad|waterlogged|failed|broken)|repair)\b/;

function normalize(text: string): string {
  return String(text || '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function matchesAny(text: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

/** Drop "water test results" so discussing a test they already have is not a request to perform one. */
export function withoutWaterTestResults(text: string): string {
  return normalize(text)
    .replace(/\bwater\s+test(?:ing)?\s+results?\b/g, ' ')
    .replace(/\bbacteria(?:l)?\s+test(?:s|ing)?\s+results?\b/g, ' ')
    .replace(/\bresults?\s+(?:of|from)\s+(?:the\s+|my\s+|a\s+|our\s+)?(?:water|bacteria(?:l)?)\s+tests?\b/g, ' ');
}

export function isExplicitWellCertification(text: string): boolean {
  const value = withoutWaterTestResults(text);
  if (!value) return false;
  return matchesAny(value, EXPLICIT_CERT_PATTERNS);
}

export function isWellCertificationRequest(text: string): boolean {
  const value = withoutWaterTestResults(text);
  if (!value) return false;
  return matchesAny(value, EXPLICIT_CERT_PATTERNS) || matchesAny(value, WATER_QUALITY_PATTERNS);
}

export function hasBookableRepair(text: string): boolean {
  return REPAIR_RE.test(normalize(text));
}

/**
 * Refuse a schedule offer or a booking for a certification or a water test.
 * An explicit well, escrow, or lender certification is refused even when the
 * text also describes a pump, pressure, tank, or no-water repair. A water-quality
 * phrase is refused only when there is no bookable repair. Escrow or real-estate
 * mentions without a certification ask stay bookable.
 */
export function shouldRefuseWellCertification(text: string): boolean {
  if (!isWellCertificationRequest(text)) return false;
  if (isExplicitWellCertification(text)) return true;
  return !hasBookableRepair(text);
}

export function wellCertificationBookingText(input: {
  notes?: string | null;
  title?: string | null;
  serviceType?: string | null;
}): string {
  return [input.title, input.serviceType, input.notes].filter(Boolean).join('\n');
}

/** A certification title or service type is refused even if the notes also mention a repair. */
export function shouldRefuseWellCertificationBooking(input: {
  notes?: string | null;
  title?: string | null;
  serviceType?: string | null;
}): boolean {
  const titled = [input.title, input.serviceType].filter(Boolean).join('\n');
  if (titled && isWellCertificationRequest(titled)) return true;
  return shouldRefuseWellCertification(input.notes || '');
}
