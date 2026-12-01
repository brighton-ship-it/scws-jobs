/**
 * A service address Mike may book: a house number plus a street name.
 * "Vienna Vienna Ortata" and "Out In" are not enough. "42253 Via Nortada" is.
 */

const SUFFIX = new Set([
  'st', 'street', 'ave', 'avenue', 'rd', 'road', 'dr', 'drive', 'ln', 'lane',
  'ct', 'court', 'blvd', 'boulevard', 'pl', 'place', 'way', 'cir', 'circle',
  'trl', 'trail', 'hwy', 'highway', 'pkwy', 'parkway', 'ter', 'terrace',
  'via', 'calle', 'route', 'rte',
]);

const DIRECTION = new Set([
  'n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw',
  'north', 'south', 'east', 'west',
]);

const CLIP = new Set([
  'in', 'at', 'on', 'the', 'and', 'for', 'to', 'a', 'an', 'is', 'was', 'please',
  'its', 'that', 'thats', 'during', 'with', 'near', 'by', 'but', 'from', 'of',
  'my', 'our', 'your', 'well', 'city', 'zip', 'california', 'ca',
]);

export type ServiceStreet = {
  houseNumber: string;
  streetName: string;
  /** House number, fraction, and street words. The unit is not dropped. */
  streetLine: string;
  /** Apt / unit clause, also kept so a correction does not lose it. */
  street2: string | null;
  /** House number plus the distinctive street words. Hwy and Highway match. */
  streetKey: string;
};

function cleanToken(token: string): string {
  return token.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9/-]+$/g, '');
}

function tokens(raw: string): string[] {
  return raw
    .replace(/[#.,]/g, ' ')
    .split(/\s+/)
    .map(cleanToken)
    .filter(Boolean);
}

function isHouseNumber(token: string): boolean {
  return /^\d{1,6}(?:-?[a-z])?$/i.test(token);
}

function isFraction(token: string): boolean {
  return /^\d{1,2}\/\d{1,2}$/.test(token);
}

/** CA-371, CR12. A unit word like "days" or "feet" is not a route. */
function isRouteToken(token: string): boolean {
  return /^(?:[a-z]{1,4}-?\d{1,5}|\d{1,5}[a-z])$/i.test(token);
}

const UNIT = /^(?:apt|apartment|unit|ste|suite|#|bldg|building|fl|floor)$/i;

function isStreetType(token: string): boolean {
  return SUFFIX.has(low(token));
}

function low(token: string): string {
  return token.toLowerCase().replace(/\./g, '');
}

function nameTokens(rest: string[]): string[] {
  return rest.filter((token) => {
    const word = low(token);
    return !SUFFIX.has(word) && !DIRECTION.has(word);
  });
}

function streetKey(houseNumber: string, rest: string[]): string {
  const names = nameTokens(rest).map(low);
  return [houseNumber.toLowerCase(), ...names].join(' ');
}

const NOT_A_STREET = /\b(?:p\.?\s*o\.?\s*box|po box|star route)\b/i;

/** Measure and chatter words. A street name is not one of these. */
const JUNK_NAME = new Set([
  'day', 'days', 'week', 'weeks', 'foot', 'feet', 'ft', 'dog', 'dogs', 'kid', 'kids',
  'hp', 'gallon', 'gallons', 'year', 'years', 'hour', 'hours', 'mile', 'miles', 'marker',
  'ago', 'deep', 'quit',
]);

/**
 * House number plus at least one real street-name word. A suffix (St, Rd, Loop)
 * is not required. "2 days" and "Vienna Vienna" are not streets. The unit stays
 * on street2 and the fraction stays on the street line.
 */
export function parseServiceStreet(raw: string | null | undefined): ServiceStreet | null {
  const source = String(raw || '');
  if (NOT_A_STREET.test(source)) return null;
  const parts = tokens(source);
  if (parts.length < 2) return null;
  let index = 0;
  if (DIRECTION.has(low(parts[0])) && parts[1] && isHouseNumber(parts[1])) index = 1;
  const house = parts[index];
  if (!house || !isHouseNumber(house)) return null;
  const rest = parts.slice(index + 1);
  if (!rest.length) return null;
  const fraction = rest[0] && isFraction(rest[0]) ? rest[0] : null;
  const afterNumber = fraction ? rest.slice(1) : rest;
  const unitAt = afterNumber.findIndex((token) => UNIT.test(token));
  const streetWords = unitAt >= 0 ? afterNumber.slice(0, unitAt) : afterNumber;
  const unitWords = unitAt >= 0 ? afterNumber.slice(unitAt) : [];
  if (!streetWords.length) return null;
  const kept = streetWords.filter((token) => !DIRECTION.has(low(token)) && !JUNK_NAME.has(low(token)));
  const nameWords = kept.filter((token) => !isStreetType(token));
  const plausible = nameWords.some((token) => (
    ( /[a-z]/i.test(token) && token.length >= 2) || isRouteToken(token) || /^\d{2,}$/.test(token)
  ));
  const suffixAndMore = kept.some((token) => isStreetType(token)) && nameWords.length > 0;
  if (!plausible && !suffixAndMore) return null;
  if (nameWords.length >= 2 && nameWords.every((token) => low(token) === low(nameWords[0]))) return null;
  const streetName = (nameWords.length ? nameWords : streetWords).join(' ');
  if (!streetName) return null;
  const streetLine = [house, fraction, ...streetWords].filter(Boolean).join(' ');
  const street2 = unitWords.length ? unitWords.join(' ') : null;
  return {
    houseNumber: house,
    streetName,
    streetLine,
    street2,
    streetKey: streetKey(house, [...streetWords, ...unitWords]),
  };
}

export function sameServiceStreet(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = parseServiceStreet(a);
  const right = parseServiceStreet(b);
  if (!left || !right) return false;
  return left.streetKey === right.streetKey;
}

/** Street addresses mentioned in a sentence. The house number has to come first. */
export function streetsInText(text: string | null | undefined): ServiceStreet[] {
  const parts = tokens(String(text || ''));
  const found: ServiceStreet[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < parts.length; i++) {
    if (!isHouseNumber(parts[i])) continue;
    const kept = [parts[i]];
    let parsed: ServiceStreet | null = null;
    for (let j = i + 1; j < parts.length && kept.length < 7; j++) {
      if (CLIP.has(low(parts[j]))) break;
      if (/^\d{5}(?:-\d{4})?$/.test(parts[j]) && parts[j] !== parts[i]) break;
      kept.push(parts[j]);
      const next = parseServiceStreet(kept.join(' '));
      if (next) {
        parsed = next;
        break;
      }
    }
    if (!parsed || seen.has(parsed.streetKey)) continue;
    seen.add(parsed.streetKey);
    found.push(parsed);
  }
  return found;
}

/** "42253 Via Nortada in Temecula" → Temecula. Null when no city was said. */
export function cityNearStreet(text: string | null | undefined, street: ServiceStreet): string | null {
  const source = String(text || '');
  const at = source.toLowerCase().indexOf(street.houseNumber.toLowerCase());
  if (at < 0) return null;
  const match = source.slice(at).match(/\bin\s+([A-Za-z][A-Za-z]+(?:\s+[A-Za-z][A-Za-z]+)?)/);
  if (!match) return null;
  const city = match[1].trim();
  if (CLIP.has(city.toLowerCase())) return null;
  if (SUFFIX.has(city.toLowerCase())) return null;
  return city;
}

/** A 5-digit ZIP that is not the house number. */
export function postalNear(text: string | null | undefined, houseNumber: string): string | null {
  const house = houseNumber.replace(/\D/g, '');
  const matches = String(text || '').match(/\b\d{5}(?:-\d{4})?\b/g) || [];
  for (const match of matches) {
    const zip = match.slice(0, 5);
    if (zip !== house) return zip;
  }
  return null;
}
