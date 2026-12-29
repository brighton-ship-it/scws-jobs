/**
 * Big Bear / San Bernardino Mountain service-call price.
 *
 * Standard service calls stay $200. A well in this mountain zone is $400,
 * which covers travel and the first hour. Voice booking, SMS, checkSchedule,
 * and checkServiceArea all use this list.
 *
 * Town matching uses the explicit city when one is given, otherwise the
 * post-comma city segment. On a comma-less street address, only the text
 * after the street suffix is scanned for a town. The street name itself is
 * never scanned. ZIP matching uses an explicit ZIP, a ZIP in the city/state
 * portion, or a trailing ZIP. A leading street number such as "92315 Main St"
 * is not a ZIP.
 */

export const STANDARD_SERVICE_CALL_USD = 200;
export const MOUNTAIN_SERVICE_CALL_USD = 400;

/** Cities and communities in the Big Bear / San Bernardino Mountain zone. */
export const MOUNTAIN_SERVICE_CITIES = [
  'Big Bear',
  'Big Bear Lake',
  'Big Bear City',
  'Bigbear',
  'Bigbear Lake',
  'Bigbear City',
  'Sugarloaf',
  'Fawnskin',
  'Baldwin Lake',
  'Erwin Lake',
  'Moonridge',
  'Running Springs',
  'Arrowbear Lake',
  'Green Valley Lake',
  'Lake Arrowhead',
  'Crestline',
  'Crest Park',
  'Blue Jay',
  'Cedar Glen',
  'Cedar Pines Park',
  'Cedarpines Park',
  'Lake Gregory',
  'Rimforest',
  'Skyforest',
  'Twin Peaks',
  'Angelus Oaks',
  'Forest Falls',
] as const;

/** ZIP codes for those mountain communities. */
export const MOUNTAIN_SERVICE_ZIPS = [
  '92314',
  '92315',
  '92333',
  '92386',
  '92382',
  '92341',
  '92352',
  '92325',
  '92317',
  '92321',
  '92378',
  '92385',
  '92391',
  '92305',
  '92339',
] as const;

const MOUNTAIN_ZIP_SET = new Set<string>(MOUNTAIN_SERVICE_ZIPS);

const STREET_SUFFIX =
  /\b(?:st|street|ave|avenue|rd|road|dr|drive|ln|lane|ct|court|blvd|boulevard|pl|place|hwy|highway|cir|circle|trl|trail|way|pkwy|parkway)\b\.?/i;

export type ServiceCallPlaceInput = {
  location?: string | null;
  address?: string | null;
  city?: string | null;
  town?: string | null;
  zip?: string | null;
  postalCode?: string | null;
};

export function normalizeMountainPlace(value: string | null | undefined): string {
  return String(value || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function placeContains(haystack: string, needle: string): boolean {
  if (!needle) return false;
  const pattern = new RegExp(`(?:^|\\s)${escapeRegExp(needle)}(?:\\s|$)`);
  return pattern.test(haystack);
}

const NORMALIZED_CITIES = MOUNTAIN_SERVICE_CITIES.map((city) => ({
  city,
  key: normalizeMountainPlace(city),
})).sort((a, b) => b.key.length - a.key.length);

function trimmed(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function commaParts(value: string): string[] {
  return value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

/** A house number or street suffix. A bare 5-digit ZIP is not a street. */
export function looksLikeStreetLine(value: string | null | undefined): boolean {
  const text = trimmed(value);
  if (!text) return false;
  if (/^\d{5}(?:-\d{4})?$/.test(text)) return false;
  if (/^\d+[a-z]?\b/i.test(text)) return true;
  return STREET_SUFFIX.test(text);
}

/**
 * City text from a combined address. Any street segment is dropped, including
 * a street that comes after the city ("Ramona, 456 Big Bear Blvd").
 */
export function citySegmentFromAddress(value: string | null | undefined): string {
  const text = trimmed(value);
  if (!text) return '';
  const parts = commaParts(text);
  if (!parts.length) return '';
  if (parts.length === 1) {
    if (!looksLikeStreetLine(parts[0])) return parts[0];
    return textAfterStreetSuffix(parts[0]);
  }
  if (!parts.some((part) => looksLikeStreetLine(part))) return parts.join(', ');
  return parts.filter((part) => !looksLikeStreetLine(part)).join(', ');
}

/** Text after the last street suffix, or '' when the line has no suffix. */
export function textAfterStreetSuffix(value: string | null | undefined): string {
  const text = trimmed(value);
  if (!text) return '';
  const pattern = new RegExp(STREET_SUFFIX.source, 'gi');
  let end = -1;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) end = match.index + match[0].length;
  if (end < 0) return '';
  return text.slice(end).replace(/^[\s,]+/, '').trim();
}

/** Trailing 5-digit ZIP. A leading street number is not a ZIP. */
export function trailingMountainZip(value: string | null | undefined): string | null {
  const text = trimmed(value);
  const match = text.match(/(?:^|[\s,])(\d{5})(?:-\d{4})?\s*$/);
  if (!match || match.index == null) return null;
  const zip = match[1];
  const leading = text.match(/^(\d{5})\b/);
  if (leading && match.index === 0) return null;
  if (leading && leading[1] === zip && !/(?:^|[\s,])\d{5}(?:-\d{4})?\s*$/.test(text.slice(leading[0].length))) {
    return null;
  }
  return zip;
}

/** ZIP from an explicit field, including ZIP+4. */
export function extractMountainZip(value: string | null | undefined): string | null {
  const match = String(value || '').match(/\b(\d{5})(?:-\d{4})?\b/);
  return match ? match[1] : null;
}

/**
 * ZIP from a combined address. Reads only the city/state/ZIP portion when the
 * first segment is a street, so "92315 Main St, Ramona" is not ZIP 92315.
 */
export function extractZipFromPlacePortion(value: string | null | undefined): string | null {
  const text = trimmed(value);
  if (!text) return null;
  const parts = commaParts(text);
  if (!parts.length) return null;
  if (parts.length === 1) {
    if (/^\d{5}(?:-\d{4})?$/.test(parts[0])) return parts[0].slice(0, 5);
    if (looksLikeStreetLine(parts[0])) return trailingMountainZip(parts[0]);
    return extractMountainZip(parts[0]);
  }
  const placePortion = parts.filter((part) => !looksLikeStreetLine(part)).join(', ');
  return extractMountainZip(placePortion);
}

export function isMountainServiceZip(value: string | null | undefined): boolean {
  const zip = extractMountainZip(value);
  return Boolean(zip && MOUNTAIN_ZIP_SET.has(zip));
}

function isMountainZipCode(zip: string | null | undefined): boolean {
  return Boolean(zip && MOUNTAIN_ZIP_SET.has(zip));
}

/** Longest mountain city contained in city text, or null. */
export function matchedMountainCity(value: string | null | undefined): string | null {
  const loc = normalizeMountainPlace(value);
  if (!loc) return null;
  const exact = NORMALIZED_CITIES.find((entry) => entry.key === loc);
  if (exact) return exact.city;
  const contained = NORMALIZED_CITIES.find((entry) => placeContains(loc, entry.key));
  return contained?.city ?? null;
}

function explicitCity(input: ServiceCallPlaceInput): string {
  return trimmed(input.city) || trimmed(input.town);
}

function parsedCity(input: ServiceCallPlaceInput): string {
  return citySegmentFromAddress(input.location) || citySegmentFromAddress(input.address);
}

function explicitZip(input: ServiceCallPlaceInput): string | null {
  const raw = trimmed(input.zip) || trimmed(input.postalCode);
  if (!raw) return null;
  return extractMountainZip(raw);
}

function parsedZip(input: ServiceCallPlaceInput): string | null {
  return (
    extractZipFromPlacePortion(input.city) ||
    extractZipFromPlacePortion(input.town) ||
    extractZipFromPlacePortion(input.location) ||
    extractZipFromPlacePortion(input.address)
  );
}

function asPlaceInput(input: ServiceCallPlaceInput | string | null | undefined): ServiceCallPlaceInput {
  if (input == null) return {};
  if (typeof input === 'string') return { location: input };
  return input;
}

export function isMountainServiceZone(input: ServiceCallPlaceInput | string | null | undefined): boolean {
  const fields = asPlaceInput(input);
  const city = explicitCity(fields);
  if (city) {
    if (matchedMountainCity(citySegmentFromAddress(city) || city)) return true;
    // An explicit non-mountain city wins over a mountain ZIP.
    return false;
  }

  const cityFromAddress = parsedCity(fields);
  if (cityFromAddress && matchedMountainCity(cityFromAddress)) return true;
  if (hasNamedNonMountainCity(cityFromAddress)) return false;

  const zip = explicitZip(fields) || parsedZip(fields);
  return isMountainZipCode(zip);
}

/** True when the parsed place names a real city that is not in the mountain zone. */
function hasNamedNonMountainCity(cityText: string): boolean {
  for (const part of commaParts(cityText)) {
    const cleaned = part
      .replace(/\b\d{5}(?:-\d{4})?\b/g, ' ')
      .replace(/\b(?:ca|california)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) continue;
    if (matchedMountainCity(cleaned)) return false;
    return true;
  }
  return false;
}

export function serviceCallPriceUsd(input: ServiceCallPlaceInput | string | null | undefined): number {
  return isMountainServiceZone(input) ? MOUNTAIN_SERVICE_CALL_USD : STANDARD_SERVICE_CALL_USD;
}

export function serviceCallPriceSpoken(priceUsd: number): string {
  if (priceUsd === MOUNTAIN_SERVICE_CALL_USD) {
    return "It's a four hundred dollar service call, and that covers travel and the first hour.";
  }
  return "It's a two hundred dollar service call, and that covers the first hour.";
}

export function serviceCallCoversPhrase(priceUsd: number): string {
  return priceUsd === MOUNTAIN_SERVICE_CALL_USD
    ? 'covers travel and the first hour'
    : 'covers the first hour';
}
