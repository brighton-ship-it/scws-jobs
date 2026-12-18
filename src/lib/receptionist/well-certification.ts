/**
 * Well certifications, escrow/lender well inspections, and standalone water
 * testing are not SCWS appointments. Mike (voice and SMS) refers them to Liam
 * at Oasis Utility Services and must not offer or book a visit.
 *
 * A pump, tank, pressure, or no-water repair stays bookable, including at a
 * house that is in escrow or for sale.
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
If they want a well certification, an escrow or lender well certification, a real-estate well inspection for certification or escrow, or a water test (including water quality testing): do not call checkSchedule or book_job. ${WELL_CERT_REFERRAL_SPOKEN}
A pump repair, pressure or tank problem, no-water or low-water call, or a real-estate pump or equipment repair is still a normal service call: book that, and still give Liam's contact if they also asked for a certification or a water test. Talking about water test results they already have, when the well or pump has a problem, is that service call. Performing the test or the certification is not.`;

const CERT_PATTERNS: RegExp[] = [
  /\bwell\s+cert(?:ification|ificate)s?\b/,
  /\bcertif(?:y|ication|icate|ied)\s+(?:the\s+|my\s+|our\s+|a\s+)?well\b/,
  /\b(?:escrow|lender|lending)\s+(?:well\s+)?(?:cert(?:ification|ificate)?s?|inspections?)\b/,
  /\bwell\s+inspections?\b[^.]{0,80}\b(?:escrow|lender|certif|real\s+estate|realtor|closing|sale)\b/,
  /\b(?:escrow|lender|real\s+estate|realtor)\b[^.]{0,80}\bwell\s+inspections?\b/,
  /\breal\s+estate\s+well\s+(?:cert|inspection)\b/,
  /\bwater\s+quality\s+test(?:ing)?\b/,
  /\bwater\s+test(?:ing)?\b/,
  /\btest(?:ing)?\s+(?:my|the|our)\s+(?:well\s+)?water\b/,
  /\bhave\s+(?:the\s+|my\s+|our\s+)?(?:well\s+)?water\s+tested\b/,
];

/** Failure symptoms that stay on the $200 service-call path. */
const REPAIR_RE =
  /\b(?:no water|without water|out of water|low(?:er)? pressure|no pressure|zero pressure|lost pressure|pressure tank|pressure switch|leak(?:ing)?|not working|won'?t (?:start|run|turn)|burn(?:t|ing)|short[- ]cycl\w*|cycl(?:e|ing)|dry well|pump (?:is )?(?:out|dead|failed|broken|bad)|replace(?:ment)?(?: the)? pump|pump (?:repair|replacement)|equipment repair|tank (?:is )?(?:bad|waterlogged|failed|broken)|repair)\b/;

function normalize(text: string): string {
  return String(text || '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** Drop "water test results" so discussing a test they already have is not a request to perform one. */
export function withoutWaterTestResults(text: string): string {
  return normalize(text)
    .replace(/\bwater\s+test\s+results?\b/g, ' ')
    .replace(/\bresults?\s+(?:of|from)\s+(?:the\s+|my\s+|a\s+|our\s+)?water\s+test\b/g, ' ');
}

export function isWellCertificationRequest(text: string): boolean {
  const value = withoutWaterTestResults(text);
  if (!value) return false;
  return CERT_PATTERNS.some((pattern) => pattern.test(value));
}

export function hasBookableRepair(text: string): boolean {
  return REPAIR_RE.test(normalize(text));
}

/**
 * Refuse a schedule offer or a booking when the text is a certification or
 * water test and does not also describe a pump, pressure, tank, or no-water repair.
 */
export function shouldRefuseWellCertification(text: string): boolean {
  return isWellCertificationRequest(text) && !hasBookableRepair(text);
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
