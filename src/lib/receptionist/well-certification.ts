/**
 * Well certifications, escrow/lender/bank/FHA/VA inspections, and standalone
 * water testing are not SCWS appointments. Mike (voice and SMS) refers them
 * to Liam at Oasis Utility Services and must not offer or book a visit.
 *
 * A pump, tank, pressure, flow-rate, or no-water repair stays bookable,
 * including at a house that is in escrow or for sale. A bank, lender, or
 * escrow "inspection" that does not say certification, cert, or certify is
 * the same: the repair is booked. An explicit certification, or a well
 * inspection for FHA, VA, escrow, a lender, or a sale, is still not booked
 * when the pump is also failing. Verb forms such as "inspect the well" or
 * "have the well inspected" count as that well inspection in the same
 * selling, escrow, lender, and real-estate contexts. Inspecting the well
 * pump, tank, or pressure is still a repair. Talking about water test
 * results they already have is not a request to perform a test.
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
If they want a well certification (a "well cert" counts), a certification for their well, an escrow, lender, bank, FHA, or VA certification, a well inspection for FHA, VA, escrow, a lender, a sale, or because they are selling (including asking to inspect the well, inspecting the well, or to have or get the well inspected), or a water test (including water quality testing, potability, a nitrate test, an arsenic test, a coliform test, a water analysis, a lab test of the water, a water sample, or a bacteria test): do not call checkSchedule or book_job. ${WELL_CERT_REFERRAL_SPOKEN}
A pump repair, pressure or tank problem, water-pressure or flow-rate check, no-water or low-water call, or a real-estate or escrow pump or equipment repair is still a normal service call: book that. Mentioning escrow, a lender, or real estate without asking for a certification or inspection is still that service call. A bank, lender, or escrow inspection that does not say certification, cert, or certify, when they also have a real repair (pump broken or not working, leaking, or no water), is still that service call. A standalone escrow, lender, or bank inspection with no repair is not. Talking about water test results they already have, when the well or pump has a problem, is that service call. If they explicitly ask for a well, escrow, or lender certification, or for a well inspection such as an FHA well inspection, do not book a visit, even when the pump is also not working. Performing the test or the certification is not.`;

/** Escrow, lender, bank, and loan-program words. "va" and "fha" are whole words only. */
const TRANSACTION = String.raw`escrow|lenders?|lending|banks?|fha|va|hud|loans?|mortgages?`;
/** Certification words that override a repair. Bare "inspection" does not. */
const CERT_WORD = String.raw`certifications?|certificates?`;
/** Sale words that make a well inspection a certification, including "selling". */
const SALE = String.raw`selling|sale|closing`;
/** Loan, sale, and real-estate words that turn a well inspection into a certification. */
const WELL_INSPECT_CONTEXT = String.raw`${TRANSACTION}|real\s+estate|realtors?|${SALE}`;
/**
 * The well itself. A following pump, tank, pressure, or switch is equipment
 * repair language, not a well inspection.
 */
const WELL_ITSELF = String.raw`(?:the\s+|my\s+|our\s+|a\s+|your\s+)?well\b(?!\s+(?:pumps?|tanks?|pressure|switch(?:es)?|motors?|equipment))`;
/**
 * Noun "well inspection" and verb forms: inspect/inspecting the well,
 * inspect our/my/a well, have/get the well inspected.
 */
const WELL_INSPECT_ASK = String.raw`(?:well\s+inspections?\b|inspect(?:s|ing|ed)?\s+${WELL_ITSELF}|${WELL_ITSELF}\s+(?:to\s+be\s+)?inspected\b)`;

function within(left: string, right: string, gap: number): RegExp {
  return new RegExp(String.raw`\b(?:${left})\b[^.]{0,${gap}}\b(?:${right})\b`);
}

function eitherOrder(a: string, b: string, gap: number): RegExp[] {
  return [within(a, b, gap), within(b, a, gap)];
}

/**
 * Explicit certification or well-inspection cert. A repair symptom does not
 * make these bookable. A bank, lender, or escrow "inspection" with no
 * certification, cert, or certify word, and no well inspection, is not explicit.
 * "Inspect the well" and "have the well inspected" are the same ask as
 * "well inspection" when the sale, escrow, lender, or real-estate context is present.
 */
const EXPLICIT_CERT_PATTERNS: RegExp[] = [
  /\bwell[-\s]+(?:certs?|certifications?|certificates?)\b/,
  within(String.raw`certifications?|certificates?`, 'well', 60),
  /\bcerts?\s+(?:for|on|of)\s+(?:the\s+|my\s+|our\s+|a\s+)?well\b/,
  /\bcertify(?:ing)?\s+(?:the\s+|my\s+|our\s+|a\s+)?well\b/,
  ...eitherOrder(TRANSACTION, CERT_WORD, 80),
  ...eitherOrder(TRANSACTION, String.raw`certs?`, 40),
  within(TRANSACTION, String.raw`well\s+(?:inspections?|test(?:s|ing)?|certs?|certifications?|certificates?)`, 40),
  within(TRANSACTION, WELL_INSPECT_ASK, 40),
  within(String.raw`well\s+test(?:s|ing)?`, TRANSACTION, 40),
  new RegExp(String.raw`\b(?:${WELL_INSPECT_ASK})[^.]{0,80}\b(?:(?:${WELL_INSPECT_CONTEXT})\b|certif\w*)`),
  new RegExp(String.raw`\b(?:${WELL_INSPECT_CONTEXT})\b[^.]{0,80}(?:${WELL_INSPECT_ASK})`),
  /\breal\s+estate\s+well\s+(?:certs?|certifications?|certificates?|inspections?|test(?:s|ing)?)\b/,
];

/**
 * Bank, lender, escrow, or loan "inspection" with no certification word.
 * shouldRefuseWellCertification allows these when the same text has a bookable repair.
 */
const TRANSACTION_INSPECTION_PATTERNS: RegExp[] = eitherOrder(TRANSACTION, String.raw`inspections?`, 80);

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
  /\bpotability(?:\s+test(?:s|ing)?)?\b/,
  /\b(?:nitrate|arsenic|coliform)\s+test(?:s|ing)?\b/,
  /\bwater\s+analysis\b/,
  /\blab\s+test(?:s|ing)?\s+of\s+(?:the\s+|my\s+|our\s+|your\s+|a\s+)?(?:well\s+)?water\b(?![\s-]*(?:pressure|flow)\b)/,
  /\bwater\s+lab\s+test(?:s|ing)?\b/,
  /\b(?:need|needs|want|wants)\s+(?:my|the|our|your)\s+(?:well\s+)?water\s+tested\b/,
  /\b(?:my\s+|the\s+|our\s+|your\s+|well\s+)?water\s+needs\s+testing\b/,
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
    .replace(/\b(?:potability|nitrate|arsenic|coliform)(?:\s+test(?:s|ing)?)?\s+results?\b/g, ' ')
    .replace(/\bwater\s+analysis\s+results?\b/g, ' ')
    .replace(/\bwater\s+lab\s+test(?:s|ing)?\s+results?\b/g, ' ')
    .replace(/\blab\s+test(?:s|ing)?\s+of\s+(?:the\s+|my\s+|our\s+|your\s+)?(?:well\s+)?water\s+results?\b/g, ' ')
    .replace(/\bresults?\s+(?:of|from)\s+(?:the\s+|my\s+|a\s+|our\s+)?(?:water|bacteria(?:l)?|potability|nitrate|arsenic|coliform)\s+tests?\b/g, ' ');
}

export function isExplicitWellCertification(text: string): boolean {
  const value = withoutWaterTestResults(text);
  if (!value) return false;
  return matchesAny(value, EXPLICIT_CERT_PATTERNS);
}

export function isWellCertificationRequest(text: string): boolean {
  const value = withoutWaterTestResults(text);
  if (!value) return false;
  return matchesAny(value, EXPLICIT_CERT_PATTERNS)
    || matchesAny(value, TRANSACTION_INSPECTION_PATTERNS)
    || matchesAny(value, WATER_QUALITY_PATTERNS);
}

export function hasBookableRepair(text: string): boolean {
  return REPAIR_RE.test(normalize(text));
}

/**
 * Refuse a schedule offer or a booking for a certification or a water test.
 * An explicit certification (certification, cert, certify, or a well inspection
 * or a request to inspect the well for a loan program, escrow, lender, or sale)
 * is refused even when the text also describes a pump, pressure, tank, or
 * no-water repair. A bank, lender, or
 * escrow inspection that does not say certification or cert, and a water-quality
 * phrase, are refused only when there is no bookable repair. Escrow or
 * real-estate mentions without a certification or inspection ask stay bookable.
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
