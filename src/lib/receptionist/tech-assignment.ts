/**
 * Shop assignment for the $200 service call (AI receptionist and any slot lookup
 * that shares this roster).
 *
 * Primary pool (Brighton, Dec 31 2026), same order in every territory:
 *   1. David Tucker
 *   2. Marshall Car
 *   3. Cowin
 *   4. Jeremiah Biliunas
 *   5. Brian Eads
 * Earliest open slot still wins. When two primary techs are free at the same
 * start, the roster order above is the tie-break. Territory classification is
 * kept for fallback location gating and travel estimates.
 *
 * Techs are identified from roster emails, then the Jobber users query id.
 * Never guess Travis. Doug Pollack is deactivated in Jobber (Oct 2026) and is
 * blocked by name and user id.
 *
 * Fallback / overflow (Oct 10 2026, Brighton): Chris Glass, Haze Tarbell, Colton
 * Hagler, Sergio Valdovinos Mendez. They are offered only when their Jobber calendar is
 * empty for the window AND the slot is strictly earlier than the primary pool's first
 * slot (or the primary pool has none). They apply to every territory.
 *
 * Never assign Travis, Brighton, Doug Pollack, a drill crew, or anyone else outside
 * the primary pool and the fallback roster.
 */

import { getCountyByCity } from '../tax-rates.ts';

export const TECH_DAVID_TUCKER = 'David Tucker';
export const TECH_MARSHALL_CAR = 'Marshall Car';
export const TECH_COWIN = 'Cowin';
export const TECH_JEREMIAH_BILIUNAS = 'Jeremiah Biliunas';
export const TECH_BRIAN_EADS = 'Brian Eads';

export type ShopTerritory = 'ramona' | 'anza' | 'desert';

/** Exact identities — roster emails and known Jobber user ids. */
export const SERVICE_TECH_ROSTER = {
  david: {
    key: 'david' as const,
    name: TECH_DAVID_TUCKER,
    email: 'david@scwellservice.com',
    altNames: [] as string[],
    envIdKey: 'JOBBER_TECH_DAVID_TUCKER_ID' as const,
    jobberId: 'Z2lkOi8vSm9iYmVyL1VzZXIvNDQ1ODAxNQ==',
  },
  marshall: {
    key: 'marshall' as const,
    name: TECH_MARSHALL_CAR,
    email: 'marshall@scwellservice.com',
    altNames: [] as string[],
    envIdKey: 'JOBBER_TECH_MARSHALL_CAR_ID' as const,
    jobberId: 'Z2lkOi8vSm9iYmVyL1VzZXIvMjkxMTA4Mg==',
  },
  cowin: {
    key: 'cowin' as const,
    name: TECH_COWIN,
    email: 'cowin@scwellservice.com',
    altNames: [] as string[],
    envIdKey: 'JOBBER_TECH_COWIN_ID' as const,
    jobberId: 'Z2lkOi8vSm9iYmVyL1VzZXIvMjkwNDcxNQ==',
  },
  jeremiah: {
    key: 'jeremiah' as const,
    name: TECH_JEREMIAH_BILIUNAS,
    email: 'jeremiah@scwellservice.com',
    altNames: [] as string[],
    envIdKey: 'JOBBER_TECH_JEREMIAH_BILIUNAS_ID' as const,
    jobberId: 'Z2lkOi8vSm9iYmVyL1VzZXIvNDQzODgyOQ==',
  },
  brian: {
    key: 'brian' as const,
    name: TECH_BRIAN_EADS,
    email: 'brian@scwellservice.com',
    altNames: [] as string[],
    envIdKey: 'JOBBER_TECH_BRIAN_EADS_ID' as const,
    jobberId: 'Z2lkOi8vSm9iYmVyL1VzZXIvMzE0NTY5Mw==',
  },
};

/** Primary service-call pool, Brighton Dec 31 2026. Order is the same-slot tie-break. */
export const PRIMARY_SERVICE_TECH_ORDER = [
  SERVICE_TECH_ROSTER.david,
  SERVICE_TECH_ROSTER.marshall,
  SERVICE_TECH_ROSTER.cowin,
  SERVICE_TECH_ROSTER.jeremiah,
  SERVICE_TECH_ROSTER.brian,
] as const;

/** Everyone else on the roster Sarah must never assign. */
export const BLOCKED_SERVICE_EMAILS = new Set([
  'brighton@scwellservice.com',
  'travis@scwellservice.com',
  'bschroeder@scwellservice.com',
  'lizbeth@scwellservice.com',
  'roger@scwellservice.com',
  'shanicey@scwellservice.com',
  'austin@scwellservice.com',
  'dakota@scwellservice.com',
  'damian@scwellservice.com',
  'dylan@scwellservice.com',
  'jeff@scwellservice.com',
]);

/** Deactivated / former Jobber users, blocked by id even if their name changes. */
export const BLOCKED_USER_IDS = new Set([
  'Z2lkOi8vSm9iYmVyL1VzZXIvMjg5NzE4Mg==', // Doug Pollack (deactivated Oct 2026)
]);

const BLOCKED_NAME_EXACT = new Set([
  'travis c sego',
  'travis sego',
  'travis',
  'brighton scala',
  'brighton',
  'haze',
  'chris',
  'colton',
  'sergio',
  'brian schroeder',
  'brian schroder',
  'doug pollack',
  'douglas pollack',
  'doug',
]);

/**
 * Fallback service techs. Jobber users (list_users, Oct 10 2026):
 *   Chris Glass (christopher@), Haze Tarbell (hazemtarbell@gmail.com),
 *   Colton Hagler (colton@), Sergio Valdovinos Mendez (sergio@).
 * Matched by exact email (or exact full name when Jobber returns no email).
 */
export const FALLBACK_TECH_ROSTER = {
  chris: {
    key: 'chris' as const,
    name: 'Chris Glass',
    email: 'christopher@scwellservice.com',
    altNames: ['Christopher Glass'] as string[],
    envIdKey: 'JOBBER_TECH_CHRIS_GLASS_ID' as const,
  },
  haze: {
    key: 'haze' as const,
    name: 'Haze Tarbell',
    email: 'hazemtarbell@gmail.com',
    altNames: [] as string[],
    envIdKey: 'JOBBER_TECH_HAZE_TARBELL_ID' as const,
  },
  colton: {
    key: 'colton' as const,
    name: 'Colton Hagler',
    email: 'colton@scwellservice.com',
    altNames: [] as string[],
    envIdKey: 'JOBBER_TECH_COLTON_HAGLER_ID' as const,
  },
  sergio: {
    key: 'sergio' as const,
    name: 'Sergio Valdovinos Mendez',
    email: 'sergio@scwellservice.com',
    altNames: ['Sergio Valdovinos'] as string[],
    envIdKey: 'JOBBER_TECH_SERGIO_VALDOVINOS_ID' as const,
  },
};

/**
 * Jeremiah is now in the primary pool. Kept so older imports still resolve his
 * identity; weekdayPool is unused for assignment (he is bookable Mon–Fri like
 * the rest of the primary pool). Weekend days still require RECEPTIONIST_WEEKEND_TECHS.
 */
export const WEEKEND_EXTRA_TECH_ROSTER = {
  jeremiah: {
    ...SERVICE_TECH_ROSTER.jeremiah,
    weekdayPool: [1, 2, 3, 4, 5] as const,
  },
};

export type ShopTech = {
  key: 'david' | 'marshall' | 'cowin' | 'jeremiah' | 'brian' | 'chris' | 'haze' | 'colton' | 'sergio';
  name: string;
  email: string;
  altNames: string[];
  envIdKey: string;
  jobberId?: string;
};

export type WeekendExtraTech = ShopTech & {
  weekdayPool: readonly number[];
};

const COWIN_CITIES = [
  'anza',
  'aguanga',
  'idyllwild',
  'idyllwild-pine cove',
  'mountain center',
  'sage',
  'hemet',
  'east hemet',
  'san jacinto',
  'winchester',
  'homeland',
  'valle vista',
  'garner valley',
  'pinyon',
  'pinyon pines',
  'anahza',
];

const COWIN_ZIPS = new Set([
  '92539', // Anza
  '92536', // Aguanga
  '92549', // Idyllwild
  '92561', // Mountain Center
  '92544',
  '92545',
  '92543',
  '92583',
]);

/**
 * Anza-side desert towns (Oct 10 2026): far from every shop, so the earliest slot
 * across Brian AND the Anza techs wins instead of Brian's calendar alone.
 */
const DESERT_CITIES = [
  'borrego springs',
  'borrego',
  'anza borrego',
  'anza-borrego',
  'ocotillo wells',
  'shelter valley',
  'salton city',
];

const DESERT_ZIPS = new Set([
  '92004', // Borrego Springs
  '92259', // Ocotillo Wells
  '92275', // Salton City
]);

/**
 * Southwest Riverside County (Oct 12 2026): Murrieta / Temecula area is closer to the
 * Anza shop than to Ramona, so it goes to the Anza pool (Cowin), not Brian.
 * Before this, Murrieta matched no list and silently defaulted to Ramona.
 */
const RIVERSIDE_WEST_CITIES = [
  'murrieta',
  'temecula',
  'french valley',
  'menifee',
  'sun city',
  'wildomar',
  'lake elsinore',
  'canyon lake',
  'perris',
  'nuevo',
  'quail valley',
  'la cresta',
  'de luz',
];

const RIVERSIDE_WEST_ZIPS = new Set([
  '92562', '92563', '92564', // Murrieta
  '92590', '92591', '92592', '92593', // Temecula
  '92596', // French Valley / Winchester
  '92584', '92585', '92586', '92587', // Menifee / Sun City / Canyon Lake
  '92595', // Wildomar
  '92530', '92532', // Lake Elsinore
  '92570', '92571', // Perris
]);

const BRIAN_CITIES = [
  'ramona',
  'escondido',
  'poway',
  'valley center',
  'san diego',
  'julian',
  'fallbrook',
  'bonsall',
  'alpine',
  'lakeside',
  'el cajon',
  'santee',
  'jamul',
  'san marcos',
  'vista',
  'oceanside',
  'rancho bernardo',
  'santa ysabel',
  'pauma valley',
  'descanso',
  'pine valley',
  'campo',
  'lakeside',
  'scripps ranch',
  'mira mesa',
  'rancho penasquitos',
];

const BRIAN_ZIPS = new Set([
  '92065', // Ramona
  '92025',
  '92026',
  '92027',
  '92029',
  '92064', // Poway
  '92082', // Valley Center
  '92036', // Julian
  '92028',
  '92003',
  '91901',
  '92040',
  '92021',
  '92020',
  '92071',
]);

export function normalizePlace(value: string | null | undefined): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[,.]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractZip(value: string | null | undefined): string | null {
  const match = String(value || '').match(/\b(\d{5})\b/);
  return match ? match[1] : null;
}

function cityMatches(haystack: string, cities: string[]): boolean {
  return cities.some((city) => haystack.includes(city));
}

export function assignShopTerritory(input: {
  city?: string | null;
  address?: string | null;
  zip?: string | null;
}): ShopTerritory {
  const zip = extractZip(input.zip) || extractZip(input.address) || extractZip(input.city);
  if (zip && DESERT_ZIPS.has(zip)) return 'desert';
  const desertPlace = normalizePlace([input.city, input.address].filter(Boolean).join(' '));
  if (cityMatches(desertPlace, DESERT_CITIES)) return 'desert';
  if (zip && COWIN_ZIPS.has(zip)) return 'anza';
  if (zip && BRIAN_ZIPS.has(zip)) return 'ramona';

  const place = normalizePlace([input.city, input.address].filter(Boolean).join(' '));
  if (cityMatches(place, COWIN_CITIES)) return 'anza';
  if (cityMatches(place, BRIAN_CITIES)) return 'ramona';
  if (zip && RIVERSIDE_WEST_ZIPS.has(zip)) return 'anza';
  if (cityMatches(place, RIVERSIDE_WEST_CITIES)) return 'anza';
  if (getCountyByCity(input.city || '') === 'Riverside') return 'anza';

  // Default to the Ramona / west-central shop, not Anza.
  return 'ramona';
}

/**
 * Coarse dispatch zone for a site, used to keep fallback techs from being sent across
 * territory (e.g. a tech working Ramona today being offered for Murrieta).
 */
export type DispatchZone = 'sd' | 'riverside' | 'desert';

export function dispatchZoneForPlace(input: {
  city?: string | null;
  address?: string | null;
  zip?: string | null;
}): DispatchZone | null {
  const raw = [input.city, input.address, input.zip].filter(Boolean).join(' ');
  if (!normalizePlace(raw)) return null;
  const territory = assignShopTerritory(input);
  if (territory === 'desert') return 'desert';
  if (territory === 'anza') return 'riverside';
  const zip = extractZip(input.zip) || extractZip(input.address) || extractZip(input.city);
  const place = normalizePlace([input.city, input.address].filter(Boolean).join(' '));
  if ((zip && BRIAN_ZIPS.has(zip)) || cityMatches(place, BRIAN_CITIES)) return 'sd';
  if (getCountyByCity(input.city || '') === 'San Diego') return 'sd';
  return null; // unknown place: do not guess
}

const ZONE_NAMES: Record<string, DispatchZone> = { sd: 'sd', ramona: 'sd', riverside: 'riverside', anza: 'riverside', murrieta: 'riverside', desert: 'desert' };

/**
 * Optional fallback home bases from env, e.g.
 * RECEPTIONIST_FALLBACK_HOME_ZONES="chris:riverside,sergio:riverside,haze:sd".
 * A fallback tech with a known home base and an empty day is only offered in that zone.
 */
export function fallbackHomeZones(env: NodeJS.ProcessEnv = process.env): Map<string, DispatchZone> {
  const out = new Map<string, DispatchZone>();
  for (const part of String(env.RECEPTIONIST_FALLBACK_HOME_ZONES || '').split(',')) {
    const [key, zone] = part.split(':').map((v) => v?.trim().toLowerCase());
    const z = zone ? ZONE_NAMES[zone] : undefined;
    if (key && z) out.set(key, z);
  }
  return out;
}

/** Primary service-call pool. Same five techs in every territory. */
export function primaryServiceTechs(): ShopTech[] {
  return PRIMARY_SERVICE_TECH_ORDER.map((tech) => ({ ...tech, altNames: [...tech.altNames] }));
}

/**
 * Allowed service-call assignees for this job location.
 * Location still classifies territory for fallback gating; the primary pool is
 * the same five techs everywhere (Dec 31 2026).
 */
export function allowedTechsForLocation(_input: {
  city?: string | null;
  address?: string | null;
  zip?: string | null;
}): ShopTech[] {
  return primaryServiceTechs();
}

/** Fallback techs: same for every territory. Order is the tie-break order. */
export function fallbackTechs(): ShopTech[] {
  return [
    { ...FALLBACK_TECH_ROSTER.chris },
    { ...FALLBACK_TECH_ROSTER.haze },
    { ...FALLBACK_TECH_ROSTER.colton },
    { ...FALLBACK_TECH_ROSTER.sergio },
  ];
}

export function assignShopTech(input: {
  city?: string | null;
  address?: string | null;
  zip?: string | null;
}): ShopTech {
  return allowedTechsForLocation(input)[0];
}

export type JobberUser = {
  id: string;
  name?: string | { full?: string | null; first?: string | null; last?: string | null } | null;
  email?: string | { raw?: string | null } | null;
};

export function userDisplayName(user: JobberUser): string {
  if (typeof user.name === 'string') return user.name.trim();
  const full = user.name?.full?.trim();
  if (full) return full;
  const first = user.name?.first?.trim() || '';
  const last = user.name?.last?.trim() || '';
  return `${first} ${last}`.trim();
}

export function userEmail(user: JobberUser): string {
  const raw = typeof user.email === 'string' ? user.email : user.email?.raw || '';
  return raw.trim().toLowerCase();
}

export function isBlockedAssignee(user: JobberUser): boolean {
  if (user?.id && BLOCKED_USER_IDS.has(user.id)) return true;
  const email = userEmail(user);
  if (email && BLOCKED_SERVICE_EMAILS.has(email)) return true;
  const name = userDisplayName(user).toLowerCase();
  if (BLOCKED_NAME_EXACT.has(name)) return true;
  return false;
}

/**
 * Identity check against this repo's roster, then the Jobber user id.
 * Exact email wins. Exact full name is allowed only when Jobber has no email.
 * Fuzzy "Brian" / "Chris" / first-name-only matches are rejected.
 */
export function userMatchesTech(user: JobberUser, tech: ShopTech): boolean {
  if (!user?.id || isBlockedAssignee(user)) return false;

  const email = userEmail(user);
  const name = userDisplayName(user).toLowerCase();
  const expectedEmail = tech.email.toLowerCase();
  const names = [tech.name, ...(tech.altNames || [])].map((value) => value.toLowerCase());

  if (expectedEmail && email && email === expectedEmail) return true;
  if (tech.jobberId && user.id === tech.jobberId) return true;
  if (names.includes(name)) return true;
  return false;
}

export function resolveTechUserId(
  tech: ShopTech,
  users: JobberUser[],
  env: NodeJS.ProcessEnv = process.env
): { id: string; name: string } | null {
  const matches = users.filter((user) => userMatchesTech(user, tech));
  if (matches.length !== 1 || !matches[0].id) return null;

  const resolved = matches[0];
  if (isBlockedAssignee(resolved)) return null;

  const fromEnv = env[tech.envIdKey]?.trim();
  // Env may pin the known Jobber id, but it must be THIS person — never Travis.
  if (fromEnv && fromEnv !== resolved.id) return null;

  return { id: resolved.id, name: userDisplayName(resolved) || tech.name };
}

export function isAllowlistedTechId(
  technicianId: string | null | undefined,
  allowlistedIds: string | string[] | null | undefined
): boolean {
  if (!technicianId) return false;
  const ids = Array.isArray(allowlistedIds)
    ? allowlistedIds
    : allowlistedIds
      ? [allowlistedIds]
      : [];
  return ids.includes(technicianId);
}

export function resolveTechsForLocation(
  location: { city?: string | null; address?: string | null; zip?: string | null },
  users: JobberUser[],
  env: NodeJS.ProcessEnv = process.env
): { id: string; name: string }[] {
  const resolved: { id: string; name: string }[] = [];
  const seen = new Set<string>();
  for (const tech of allowedTechsForLocation(location)) {
    const match = resolveTechUserId(tech, users, env);
    if (!match || seen.has(match.id)) continue;
    seen.add(match.id);
    resolved.push(match);
  }
  return resolved;
}

export function resolveFallbackTechs(
  users: JobberUser[],
  env: NodeJS.ProcessEnv = process.env
): { id: string; name: string; key: ShopTech['key'] }[] {
  const resolved: { id: string; name: string; key: ShopTech['key'] }[] = [];
  const seen = new Set<string>();
  for (const tech of fallbackTechs()) {
    const match = resolveTechUserId(tech, users, env);
    if (!match || seen.has(match.id)) continue;
    seen.add(match.id);
    resolved.push({ ...match, key: tech.key });
  }
  return resolved;
}

/**
 * Extra weekday roster. Empty after Dec 31 2026: Jeremiah is in the primary pool.
 * Kept so lookupOpenSlots can still merge a future extra without a second code path.
 */
export function weekendExtraTechs(): WeekendExtraTech[] {
  return [];
}

export function resolveWeekendExtraTechs(
  users: JobberUser[],
  env: NodeJS.ProcessEnv = process.env
): { id: string; name: string; key: ShopTech['key']; weekdayPool: readonly number[] }[] {
  const resolved: { id: string; name: string; key: ShopTech['key']; weekdayPool: readonly number[] }[] = [];
  const seen = new Set<string>();
  for (const tech of weekendExtraTechs()) {
    const match = resolveTechUserId(tech, users, env);
    if (!match || seen.has(match.id)) continue;
    seen.add(match.id);
    resolved.push({ ...match, key: tech.key, weekdayPool: tech.weekdayPool });
  }
  return resolved;
}

/** Spoken list: "David Tucker" or "Cowin or Brian Eads". */
export function formatTechNames(names: string[]): string {
  const unique = names.map((name) => name.trim()).filter(Boolean);
  if (unique.length === 0) return '';
  if (unique.length === 1) return unique[0];
  if (unique.length === 2) return `${unique[0]} or ${unique[1]}`;
  return `${unique.slice(0, -1).join(', ')}, or ${unique[unique.length - 1]}`;
}

export function allowedTechSpokenName(input: {
  city?: string | null;
  address?: string | null;
  zip?: string | null;
}): string {
  return formatTechNames(allowedTechsForLocation(input).map((tech) => tech.name));
}
