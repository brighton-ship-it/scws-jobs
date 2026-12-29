/**
 * Big Bear / San Bernardino Mountain service-call price.
 *
 * Standard service calls stay $200. A well in this mountain zone is $400,
 * which covers travel and the first hour. Voice booking, SMS, checkSchedule,
 * and checkServiceArea all use this list.
 */

export const STANDARD_SERVICE_CALL_USD = 200;
export const MOUNTAIN_SERVICE_CALL_USD = 400;

/** Cities and communities in the Big Bear / San Bernardino Mountain zone. */
export const MOUNTAIN_SERVICE_CITIES = [
  'Big Bear',
  'Big Bear Lake',
  'Big Bear City',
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
  'Blue Jay',
  'Cedar Glen',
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

export function extractMountainZip(value: string | null | undefined): string | null {
  const match = String(value || '').match(/\b(\d{5})(?:-\d{4})?\b/);
  return match ? match[1] : null;
}

export function isMountainServiceZip(value: string | null | undefined): boolean {
  const zip = extractMountainZip(value);
  return Boolean(zip && MOUNTAIN_ZIP_SET.has(zip));
}

/** Longest mountain city contained in the text, or null. */
export function matchedMountainCity(value: string | null | undefined): string | null {
  const loc = normalizeMountainPlace(value);
  if (!loc) return null;
  const exact = NORMALIZED_CITIES.find((entry) => entry.key === loc);
  if (exact) return exact.city;
  const contained = NORMALIZED_CITIES.find((entry) => placeContains(loc, entry.key));
  return contained?.city ?? null;
}

function placeFields(input: ServiceCallPlaceInput | string | null | undefined): string[] {
  if (input == null) return [];
  if (typeof input === 'string') return [input];
  return [input.location, input.address, input.city, input.town, input.zip, input.postalCode]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
}

export function isMountainServiceZone(input: ServiceCallPlaceInput | string | null | undefined): boolean {
  const fields = placeFields(input);
  if (!fields.length) return false;
  if (fields.some((field) => isMountainServiceZip(field))) return true;
  const combined = fields.join(', ');
  if (isMountainServiceZip(combined)) return true;
  return Boolean(matchedMountainCity(combined) || fields.some((field) => matchedMountainCity(field)));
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
