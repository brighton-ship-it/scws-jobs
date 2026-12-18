/**
 * Open service-call slots from the live Jobber calendar.
 *
 * Candidate windows are shop service-call hours, any day of the week (Oct 18 2026:
 * SCWS is open 7 days). Saturday/Sunday windows are offered ONLY for techs listed in
 * RECEPTIONIST_WEEKEND_TECHS (comma-separated names, or "all"); Jobber has no
 * working-days data and the service techs historically have no weekend visits, so an
 * empty board on a weekend must not be read as "available". A slot is returned
 * only when it does not overlap a Jobber visit for an allowlisted tech
 * (Ramona: Brian Eads; Anza: Cowin; desert: both). Jeremiah Biliunas is bookable
 * in every territory on Wednesday–Friday, and on Saturday/Sunday only when his
 * name is in RECEPTIONIST_WEEKEND_TECHS. Monday/Tuesday stay with the territory
 * primary. Fallback techs Chris/Haze/Colton/Sergio are offered only when strictly
 * earlier and fully open. After-hours callers (including Friday night) are offered
 * the next open window. If no allowed tech has a window, return no slots. If
 * Jobber is down, return no slots — never invent times or assign Travis or Doug.
 *
 * Availability is computed from the CONTENTS of each tech's board, not from "any
 * visit on the day": a short service call leaves the other windows open, an all-day
 * drill/install (or any all-day visit we cannot identify as a short stop) closes the
 * day, travel time between sites is added, and a tech is capped at N service stops
 * per day (default 4, RECEPTIONIST_MAX_STOPS_PER_DAY).
 */

import {
  DEFAULT_JOBBER_GRAPHQL_VERSION,
  JOBBER_GRAPHQL_URL,
  PACIFIC_TZ,
  formatPtDate,
  formatVisitTime,
  ptCalendarDate,
  resolveReceptionistJobberToken,
} from './check-schedule.ts';
import {
  JobberQueryOverCostError,
  isJobberThrottled,
  throttleBackoffMs,
  type JobberGraphqlPayload,
} from './jobber-throttle.ts';
import {
  allowedTechSpokenName,
  assignShopTech,
  dispatchZoneForPlace,
  fallbackHomeZones,
  type DispatchZone,
  formatTechNames,
  isAllowlistedTechId,
  resolveFallbackTechs,
  resolveTechsForLocation,
  resolveWeekendExtraTechs,
  normalizePlace,
  type JobberUser,
  type ShopTech,
  userDisplayName,
} from './tech-assignment.ts';

/**
 * Bookable window starts in America/Los_Angeles. Each lasts SLOT_DURATION_MINUTES
 * (120): 8–10 AM, 10 AM–12 PM, and 1–3 PM. Nothing starts at or after 4:00 PM,
 * and nothing runs past 4:00 PM (no 4–6 PM window). A window may end at 4:00 PM.
 * A start at or before "now" is skipped, so a call after 1 PM has no same-day window.
 */
export const SLOT_HOURS_PT = [8, 10, 13] as const;
/** 4:00 PM Pacific. A window may end at this minute. It may not start then or end later. */
export const BOOKING_CUTOFF_MINUTES_PT = 16 * 60;
export const AFTER_4PM_SPOKEN =
  "We don't book appointments after 4:00 PM Pacific. I can offer a window that ends by 4:00 PM, or the next morning. I won't offer a 4:00 to 6:00 PM window.";
export const SLOT_DURATION_MINUTES = 120;
export const MAX_OPEN_SLOTS = 6;
export const SLOT_LOOKAHEAD_DAYS = 14;
const MAX_VISIT_PAGES = 10;
/** Expected on-site time for the $200 service call we are placing. */
export const SERVICE_WORK_MINUTES = 90;
/** The tech may arrive up to this long after the window opens. */
export const ARRIVAL_SLACK_MINUTES = 30;
/** Default cap of scheduled stops per tech per day (override with RECEPTIONIST_MAX_STOPS_PER_DAY). */
export const DEFAULT_MAX_STOPS_PER_DAY = 4;
/** Visits seen this far before "now" are loaded so multi-day jobs already under way still block. */
const LOOKBACK_DAYS = 3;

export type OccupiedVisit = {
  startAt: string;
  endAt?: string | null;
  allDay?: boolean;
  technicianIds?: string[];
  technicianNames?: string[];
  /** Visit title, e.g. "Service Call". */
  title?: string | null;
  jobTitle?: string | null;
  jobType?: string | null;
  /** Property city, used for travel-time estimates. */
  city?: string | null;
};

export type VisitKind = 'drill_install' | 'service' | 'assessment' | 'other';

const DRILL_INSTALL_RE =
  /\b(drill\w*|new well|well install\w*|install\w*|rig|casing|hydro-?\s?frac\w*|frac\w*|abandon\w*|trench\w*|tank install\w*|pull(?:ing)?|fish(?:ing)?|tie-?\s?in|booster|upgrade|replace\w*|rehab\w*|well (?:cap|head|development)|pump (?:&|and) motor|conversion)\b/i;
const ASSESSMENT_RE = /\b(assess\w*|inspect\w*|estimate|quote|walk-?through|site visit|water test|consult\w*)\b/i;
const SERVICE_RE =
  /\b(service call|service|repair\w*|troubleshoot\w*|diagnos\w*|no water|low pressure|pressure|leak\w*|maintenance|check)\b/i;

export function classifyVisit(visit: Pick<OccupiedVisit, 'title' | 'jobTitle' | 'jobType'>): VisitKind {
  const text = [visit.title, visit.jobTitle].filter(Boolean).join(' | ');
  if (text && DRILL_INSTALL_RE.test(text)) return 'drill_install';
  if (text && ASSESSMENT_RE.test(text)) return 'assessment';
  if (text && SERVICE_RE.test(text)) return 'service';
  return 'other';
}

const DESERT_CITIES = new Set([
  'anza', 'aguanga', 'borrego springs', 'borrego', 'ocotillo wells', 'salton city', 'thermal',
  'indio', 'palm desert', 'coachella', 'mountain center', 'idyllwild', 'warner springs',
  'julian', 'santa ysabel',
]);

/** Rough drive-time estimate (minutes) between two sites by city / zone. */
export function estimateTravelMinutes(a?: string | null, b?: string | null): number {
  const ca = normalizePlace(a || '');
  const cb = normalizePlace(b || '');
  if (!ca || !cb) return 30;
  if (ca === cb) return 20;
  const za = DESERT_CITIES.has(ca) ? 'desert' : 'west';
  const zb = DESERT_CITIES.has(cb) ? 'desert' : 'west';
  return za === zb ? 40 : 60;
}

export function maxStopsPerDay(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.RECEPTIONIST_MAX_STOPS_PER_DAY);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : DEFAULT_MAX_STOPS_PER_DAY;
}

export type OpenSlot = {
  startAt: string;
  endAt: string;
  date: string;
  time: string;
  technician: string;
  technicianId: string;
};

/** Calendar reads can wait longer than the 2s client-lookup cap so a short throttle still returns slots. */
const SLOTS_THROTTLE_MAX_WAIT_MS = 6_000;
const SLOTS_THROTTLE_MAX_ATTEMPTS = 4;

export type OpenSlotsDeps = {
  fetchFn?: typeof fetch;
  now?: Date;
  accessToken?: string | null;
  graphqlVersion?: string;
  env?: NodeJS.ProcessEnv;
  sleep?: (ms: number) => Promise<void>;
  /**
   * book_job only: read the board up to this instant instead of the full 14-day lookahead.
   * The board read is the expensive part (~1,900 Jobber points per 50-visit page, up to 10 pages),
   * so a booking that re-reads the whole board right after checkSchedule drains Jobber's bucket.
   */
  windowEndAt?: string | null;
  /** Skip the short-lived board cache (tests). */
  noCache?: boolean;
};

/**
 * Short-lived in-process cache of the Jobber board (users + occupied visits).
 * checkSchedule and book_job run ~30–60 s apart on the same call; reusing the board avoids
 * paying the full query cost twice. book_job still re-reads when the cache is cold or stale.
 */
const BOARD_CACHE_TTL_MS = 45_000;
type BoardCacheEntry = { at: number; users: JobberUser[]; occupied: OccupiedVisit[]; complete: boolean; startBefore: number };
const boardCache = new Map<string, BoardCacheEntry>();
export function clearOpenSlotsBoardCache(): void {
  boardCache.clear();
}

export type OpenSlotsResult = {
  lookupStatus: 'ok' | 'error';
  openSlots: OpenSlot[];
  assignedTechName: string;
  assignedTechId: string | null;
  allowlistedTechIds: string[];
  error?: string;
  /** Per-tech board (times/kind only, no customer info). Internal only; never returned by the public webhook (contains visit titles). */
  board?: Array<{ technician: string; visits: Array<{ startAt: string; endAt: string | null; allDay: boolean; kind: VisitKind; title: string | null; city: string | null }> }>;
};

const USERS_QUERY = `
  query ShopUsers {
    users(first: 50) {
      nodes {
        id
        name { full first last }
        email { raw }
      }
    }
  }
`;

const USERS_QUERY_BARE = `
  query ShopUsers {
    users(first: 50) {
      nodes {
        id
        name { full first last }
      }
    }
  }
`;

function occupiedVisitsQuery(detail: 'rich' | 'mid' | 'base'): string {
  const extra =
    detail === 'base'
      ? ''
      : detail === 'mid'
        ? `
        title
        job { title jobType }`
        : `
        title
        job { title jobType property { address { city } } }`;
  return `
  query OccupiedVisits($startAfter: ISO8601DateTime!, $startBefore: ISO8601DateTime!, $cursor: String) {
    visits(first: ${detail === 'base' ? 100 : 50}, after: $cursor, filter: { startAt: { after: $startAfter, before: $startBefore } }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        startAt
        endAt
        allDay${extra}
        assignedUsers(first: 5) {
          nodes {
            id
            name { full first last }
          }
        }
      }
    }
  }
`;
}

function jobberHeaders(token: string, version: string): HeadersInit {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'X-JOBBER-GRAPHQL-VERSION': version,
  };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Schema rejections can try a cheaper calendar query. A spent rate-limit bucket must wait, not immediately fire another query. */
function shouldStepDownSlotsQuery(error: unknown): boolean {
  if (error instanceof JobberQueryOverCostError) return true;
  const message = error instanceof Error ? error.message : '';
  return !/^throttled$/i.test(message);
}

async function jobberGraphql(
  token: string,
  query: string,
  variables: Record<string, unknown>,
  fetchFn: typeof fetch,
  version: string,
  sleep: (ms: number) => Promise<void>
): Promise<{ data?: any; errors?: Array<{ message?: string }> }> {
  let lastMessage = 'Jobber GraphQL error';

  for (let attempt = 1; attempt <= SLOTS_THROTTLE_MAX_ATTEMPTS; attempt++) {
    const response = await fetchFn(JOBBER_GRAPHQL_URL, {
      method: 'POST',
      headers: jobberHeaders(token, version),
      body: JSON.stringify({ query, variables }),
    });

    let json: JobberGraphqlPayload;
    try {
      json = (await response.json()) as JobberGraphqlPayload;
    } catch {
      throw new Error(`Jobber GraphQL HTTP ${response.status}`);
    }

    const throttled = isJobberThrottled(json) || response.status === 429;
    if (!response.ok && !throttled) {
      throw new Error(`Jobber GraphQL HTTP ${response.status}`);
    }
    if (!json.errors?.length && response.ok) {
      return json;
    }

    lastMessage = json.errors?.[0]?.message || (throttled ? 'Throttled' : 'Jobber GraphQL error');
    if (!throttled) throw new Error(lastMessage);

    const waitMs = throttleBackoffMs(json.extensions?.cost, SLOTS_THROTTLE_MAX_WAIT_MS);
    if (waitMs < 0) throw new JobberQueryOverCostError();
    console.warn(
      `[Receptionist] Jobber throttled open slots (attempt ${attempt}/${SLOTS_THROTTLE_MAX_ATTEMPTS}, ` +
        `requested=${json.extensions?.cost?.requestedQueryCost ?? '?'}, ` +
        `available=${json.extensions?.cost?.throttleStatus?.currentlyAvailable ?? '?'}, ` +
        `restoreRate=${json.extensions?.cost?.throttleStatus?.restoreRate ?? '?'}, waitMs=${waitMs})`
    );
    if (attempt === SLOTS_THROTTLE_MAX_ATTEMPTS) throw new Error(lastMessage);
    await sleep(waitMs);
  }

  throw new Error(lastMessage);
}

function zonedDate(dateStr: string, hour: number, minute: number): Date {
  const asUtcGuess = new Date(`${dateStr}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00-08:00`);
  const shown = ptClockMinutes(asUtcGuess);
  const wanted = hour * 60 + minute;
  return new Date(asUtcGuess.getTime() + (wanted - shown) * 60_000);
}

export function ptClockMinutes(date: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: PACIFIC_TZ,
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(date);
  const hour = Number(parts.find((part) => part.type === 'hour')?.value || '0');
  const minute = Number(parts.find((part) => part.type === 'minute')?.value || '0');
  return hour * 60 + minute;
}

/**
 * True when the arrival window starts at or after 4:00 PM Pacific, or ends
 * after 4:00 PM Pacific. An end exactly at 4:00 PM (for example 2:00–4:00 PM)
 * is allowed. With no end, the window is SLOT_DURATION_MINUTES long.
 */
export function arrivalWindowPastCutoff(startAt: string, endAt?: string | null): boolean {
  const start = new Date(startAt);
  if (Number.isNaN(start.getTime())) return true;
  if (ptClockMinutes(start) >= BOOKING_CUTOFF_MINUTES_PT) return true;
  const end = endAt ? new Date(endAt) : new Date(start.getTime() + SLOT_DURATION_MINUTES * 60_000);
  if (Number.isNaN(end.getTime()) || end <= start) return true;
  if (ptCalendarDate(end) !== ptCalendarDate(start)) return true;
  return ptClockMinutes(end) > BOOKING_CUTOFF_MINUTES_PT;
}

export function ptWeekday(date: Date): number {
  const label = new Intl.DateTimeFormat('en-US', {
    timeZone: PACIFIC_TZ,
    weekday: 'short',
  }).format(date);
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(label);
}

/** True when the visit starts Monday–Friday PT. */
export function isWeekdayVisitStart(startAt: string | Date | null | undefined): boolean {
  if (!startAt) return false;
  const date = typeof startAt === 'string' ? new Date(startAt) : startAt;
  if (Number.isNaN(date.getTime())) return false;
  const weekday = ptWeekday(date);
  return weekday >= 1 && weekday <= 5;
}

/**
 * Techs who work weekends, from RECEPTIONIST_WEEKEND_TECHS (comma-separated names or
 * "all"). Empty (default) = nobody, so no Saturday/Sunday slots are generated.
 */
export function weekendTechNames(env: NodeJS.ProcessEnv = process.env): string[] | 'all' {
  const raw = String(env.RECEPTIONIST_WEEKEND_TECHS || '').trim();
  if (/^(all|\*)$/i.test(raw)) return 'all';
  return raw
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
}

export function techWorksWeekends(techName: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const roster = weekendTechNames(env);
  if (roster === 'all') return true;
  const needle = techName.trim().toLowerCase();
  if (!needle) return false;
  return roster.some((name) => needle.includes(name) || name.includes(needle));
}

/** Any day for weekday starts; Saturday/Sunday only for a tech who works weekends. */
export function isVisitDayAllowed(
  startAt: string | Date | null | undefined,
  techName: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (!startAt) return false;
  const date = typeof startAt === 'string' ? new Date(startAt) : startAt;
  if (Number.isNaN(date.getTime())) return false;
  if (isShopClosedOn(ptCalendarDate(date), env)) return false;
  if (techIsOffOn(techName, ptCalendarDate(date), env)) return false;
  return isWeekdayVisitStart(date) || techWorksWeekends(techName, env);
}

/** Expand "YYYY-MM-DD" or inclusive "a..b" parts (comma-separated) into PT calendar days. */
function expandDateList(raw: string, label: string): Set<string> {
  const days = new Set<string>();
  for (const part of String(raw || '').split(/[,;\s]+/)) {
    if (!part.trim()) continue;
    const [a, b] = part.split('..').map((x) => x.trim());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(a || '')) {
      console.warn(`[Receptionist] ${label}: ignoring bad date "${part.trim()}"`);
      continue;
    }
    if (b === undefined) {
      days.add(a);
      continue;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(b) || b < a) {
      console.warn(`[Receptionist] ${label}: ignoring bad range "${part.trim()}"`);
      continue;
    }
    const cur = new Date(`${a}T12:00:00Z`);
    for (let n = 0; n < 62 && cur.toISOString().slice(0, 10) <= b; n++) {
      days.add(cur.toISOString().slice(0, 10));
      cur.setUTCDate(cur.getUTCDate() + 1);
    }
  }
  return days;
}

/**
 * Shop-wide closed days (holidays), Nov 25 2026. RECEPTIONIST_CLOSED_DATES (alias
 * CLOSED_DATES): comma-separated PT calendar days "YYYY-MM-DD", or "a..b" inclusive
 * ranges, e.g. "2026-11-26,2026-11-27". No tech is offered or booked on these days,
 * whatever their roster. Past dates are harmless, so the list expires on its own.
 */
export function shopClosedDates(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const raw = [env.RECEPTIONIST_CLOSED_DATES, env.CLOSED_DATES].filter(Boolean).join(',');
  return expandDateList(raw, 'RECEPTIONIST_CLOSED_DATES');
}

export function isShopClosedOn(dateStr: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!dateStr) return false;
  return shopClosedDates(env).has(dateStr);
}

/** Closed days from today (PT) through the slot lookahead, sorted. */
export function upcomingClosedDates(now: Date, env: NodeJS.ProcessEnv = process.env): string[] {
  const today = ptCalendarDate(now);
  const last = addPtDays(now, SLOT_LOOKAHEAD_DAYS);
  return Array.from(shopClosedDates(env))
    .filter((d) => d >= today && d <= last)
    .sort();
}

/**
 * Spoken-rule note for checkSchedule/bookJob when the shop has closed days coming up.
 * RECEPTIONIST_CLOSED_REASON (optional, e.g. "for Thanksgiving") is appended to the day list.
 */
export function shopClosedNote(now: Date, env: NodeJS.ProcessEnv = process.env): string {
  const days = upcomingClosedDates(now, env);
  if (days.length === 0) return '';
  const names = days.map((d) => formatPtDate(zonedDate(d, 12, 0)));
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  const reason = String(env.RECEPTIONIST_CLOSED_REASON || '').trim();
  return `The shop is closed ${list}${reason ? ` ${reason}` : ''}. Do not offer or book those days. If the caller asks for one, say we're closed then and offer the earliest open slot listed. For no water, take the details and use flagEmergency so the on-call team calls back.`;
}

/**
 * Days off, from RECEPTIONIST_TECH_DAYS_OFF (Oct 30 2026). Jobber's API exposes no
 * time-off data, so a tech with an empty board on a day off looked bookable (Chris
 * Glass was offered Fri 10/30 4 PM while off at Glamis). Format, entries split by ";":
 *   "Chris Glass:2026-10-30..2026-11-01; Haze Tarbell:2026-10-30,2026-10-31"
 * Dates are PT calendar days (YYYY-MM-DD); "a..b" is an inclusive range. Names match
 * like the weekend roster (lowercased, either side includes the other).
 */
export function techDaysOff(env: NodeJS.ProcessEnv = process.env): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const entry of String(env.RECEPTIONIST_TECH_DAYS_OFF || '').split(';')) {
    const idx = entry.indexOf(':');
    if (idx < 0) continue;
    const name = entry.slice(0, idx).trim().toLowerCase();
    if (!name) continue;
    const days = out.get(name) ?? new Set<string>();
    for (const part of entry.slice(idx + 1).split(',')) {
      const [a, b] = part.split('..').map((x) => x.trim());
      if (!/^\d{4}-\d{2}-\d{2}$/.test(a || '')) continue;
      if (b !== undefined) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(b) || b < a) {
          console.warn(`[Receptionist] RECEPTIONIST_TECH_DAYS_OFF: ignoring bad range "${part.trim()}" for ${name}`);
          continue;
        }
        const cur = new Date(`${a}T12:00:00Z`);
        for (let n = 0; n < 62 && cur.toISOString().slice(0, 10) <= b; n++) {
          days.add(cur.toISOString().slice(0, 10));
          cur.setUTCDate(cur.getUTCDate() + 1);
        }
      } else {
        days.add(a);
      }
    }
    out.set(name, days);
  }
  return out;
}

export function techIsOffOn(techName: string, dateStr: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const needle = String(techName || '').trim().toLowerCase();
  if (!needle) return false;
  for (const [name, days] of Array.from(techDaysOff(env))) {
    if ((needle.includes(name) || name.includes(needle)) && days.has(dateStr)) return true;
  }
  return false;
}

/**
 * Days a weekend-extra tech may be offered. Wednesday–Friday come from weekdayPool.
 * Saturday/Sunday require RECEPTIONIST_WEEKEND_TECHS. Monday/Tuesday are never his.
 */
export function extraSlotDayAllowed(
  startAt: string | Date | null | undefined,
  tech: { name: string; weekdayPool: readonly number[] },
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (!startAt) return false;
  const date = typeof startAt === 'string' ? new Date(startAt) : startAt;
  if (Number.isNaN(date.getTime())) return false;
  const weekday = ptWeekday(date);
  if (weekday < 0) return false;
  if (weekday === 0 || weekday === 6) return techWorksWeekends(tech.name, env);
  return tech.weekdayPool.includes(weekday);
}

function addPtDays(now: Date, days: number): string {
  const dateStr = ptCalendarDate(now);
  const [year, month, day] = dateStr.split('-').map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, day + days, 12, 0, 0));
  return ptCalendarDate(shifted);
}

export function visitsOverlapSlot(
  visit: OccupiedVisit,
  slotStart: Date,
  slotEnd: Date
): boolean {
  if (!visit.startAt) return false;
  const visitStart = new Date(visit.startAt);
  if (Number.isNaN(visitStart.getTime())) return false;

  if (visit.allDay) {
    return visitCoversPtDay(visit, ptCalendarDate(slotStart));
  }

  const visitEnd = visit.endAt ? new Date(visit.endAt) : new Date(visitStart.getTime() + SLOT_DURATION_MINUTES * 60_000);
  return visitStart < slotEnd && visitEnd > slotStart;
}

/** PT calendar days (inclusive) an all-day / multi-day visit spans. */
function visitCoversPtDay(visit: OccupiedVisit, dateStr: string): boolean {
  const start = new Date(visit.startAt);
  if (Number.isNaN(start.getTime())) return false;
  const first = ptCalendarDate(start);
  let last = first;
  if (visit.endAt) {
    const end = new Date(visit.endAt);
    if (!Number.isNaN(end.getTime()) && end > start) {
      // An end exactly at local midnight does not touch the next day.
      last = ptCalendarDate(new Date(end.getTime() - 1));
    }
  }
  return dateStr >= first && dateStr <= last;
}

/**
 * An all-day ("anytime") visit closes the whole day only when it is heavy field work
 * (drilling, install, pump pull, fishing, tie-in, …) or spans several days. Service
 * calls and assessments count as one stop; other all-day jobs count as two.
 */
function stopWeight(visit: OccupiedVisit): number {
  if (!visit.allDay) return 1;
  return classifyVisit(visit) === 'other' ? 2 : 1;
}

const TIME_OFF_RE = /\b(?:pto|time[- ]off|days?[- ]off|vacation|out of office|ooo|glamis)\b/i;

/**
 * An ALL-DAY visit titled as time off (PTO, day off, vacation, OOO, Glamis) closes the
 * whole day. Timed visits never match: "Holiday Ranch well service" or "Pump unavailable"
 * are real jobs and must keep the rest of the day open.
 */
export function isTimeOffVisit(visit: Pick<OccupiedVisit, 'title' | 'jobTitle' | 'allDay'>): boolean {
  if (!visit.allDay) return false;
  return [visit.title, visit.jobTitle].some((text) => text && TIME_OFF_RE.test(text));
}

function allDayVisitBlocksDay(visit: OccupiedVisit): boolean {
  if (isTimeOffVisit(visit)) return true;
  if (!visit.allDay) return false;
  const kind = classifyVisit(visit);
  if (kind === 'service' || kind === 'assessment' || kind === 'other') {
    // Only heavy field work (drill/install/pull/fish/…) closes the day. Anything else
    // all-day is counted as a (heavier) stop. Multi-day entries are projects.
    const start = new Date(visit.startAt);
    const end = visit.endAt ? new Date(visit.endAt) : null;
    if (end && !Number.isNaN(end.getTime()) && end.getTime() - start.getTime() > 36 * 3_600_000) return true;
    return false;
  }
  return true;
}

/** Can this timed visit coexist with a service call at slotStart (work + travel)? */
function timedVisitAllowsSlot(visit: OccupiedVisit, slotStart: Date, siteCity?: string | null): boolean {
  const visitStart = new Date(visit.startAt);
  if (Number.isNaN(visitStart.getTime())) return true;
  const visitEnd = visit.endAt
    ? new Date(visit.endAt)
    : new Date(visitStart.getTime() + SLOT_DURATION_MINUTES * 60_000);
  const travelMs = estimateTravelMinutes(visit.city, siteCity) * 60_000;
  if (visitEnd <= slotStart) {
    return visitEnd.getTime() + travelMs <= slotStart.getTime() + ARRIVAL_SLACK_MINUTES * 60_000;
  }
  if (visitStart >= slotStart) {
    return slotStart.getTime() + SERVICE_WORK_MINUTES * 60_000 + travelMs <= visitStart.getTime();
  }
  return false; // visit spans the window start
}

export function visitBelongsToTech(
  visit: OccupiedVisit,
  techId: string,
  techName: string
): boolean {
  if (visit.technicianIds?.includes(techId)) return true;
  const needle = techName.trim().toLowerCase();
  return (visit.technicianNames || []).some((name) => {
    const hay = name.toLowerCase();
    return hay.includes(needle) || needle.includes(hay);
  });
}

export function computeOpenSlots(options: {
  occupied: OccupiedVisit[];
  now: Date;
  technicianId: string;
  technicianName: string;
  maxSlots?: number;
  /** Caller's city, for travel-time estimates. */
  siteCity?: string | null;
  /** Cap of scheduled stops per tech per day. */
  maxStops?: number;
  /** Offer Saturday/Sunday windows for this tech (default: RECEPTIONIST_WEEKEND_TECHS). */
  allowWeekend?: boolean;
  env?: NodeJS.ProcessEnv;
}): OpenSlot[] {
  const maxSlots = options.maxSlots ?? MAX_OPEN_SLOTS;
  const maxStops = options.maxStops ?? maxStopsPerDay();
  const allowWeekend = options.allowWeekend ?? techWorksWeekends(options.technicianName, options.env ?? process.env);
  const dayOk = (date: Date) => allowWeekend || isWeekdayVisitStart(date);
  const slots: OpenSlot[] = [];
  // Shop meetings, PTO, and training are hidden from "your appointment" in checkSchedule.
  // They still occupy the tech. Do not drop internal titles here or the slot looks open.
  const techOccupied = options.occupied.filter((visit) =>
    visitBelongsToTech(visit, options.technicianId, options.technicianName)
  );

  for (let day = 0; day <= SLOT_LOOKAHEAD_DAYS && slots.length < maxSlots; day++) {
    const dateStr = addPtDays(options.now, day);
    const weekdayDate = zonedDate(dateStr, 12, 0);
    if (!dayOk(weekdayDate)) continue;
    if (isShopClosedOn(dateStr, options.env ?? process.env)) continue;
    if (techIsOffOn(options.technicianName, dateStr, options.env ?? process.env)) continue;

    // Whole-day closers: all-day drill/install (or unidentified all-day) visits.
    if (techOccupied.some((visit) => allDayVisitBlocksDay(visit) && visitCoversPtDay(visit, dateStr))) {
      continue;
    }
    // Stop cap: every visit that starts today (timed or anytime) is one stop.
    const stops = techOccupied
      .filter((visit) => visit.startAt && ptCalendarDate(new Date(visit.startAt)) === dateStr)
      .reduce((sum, visit) => sum + stopWeight(visit), 0);
    if (stops >= maxStops) continue;

    const timedToday = techOccupied.filter((visit) => !visit.allDay);

    for (const hour of SLOT_HOURS_PT) {
      const start = zonedDate(dateStr, hour, 0);
      const end = new Date(start.getTime() + SLOT_DURATION_MINUTES * 60_000);
      if (start <= options.now) continue;
      if (!dayOk(start)) continue;
      if (arrivalWindowPastCutoff(start.toISOString(), end.toISOString())) continue;

      const blocked = timedToday.some((visit) => {
        const vs = new Date(visit.startAt);
        if (Number.isNaN(vs.getTime())) return false;
        // Only visits near this window matter (same day, or a multi-day visit crossing it).
        const ve = visit.endAt ? new Date(visit.endAt) : new Date(vs.getTime() + SLOT_DURATION_MINUTES * 60_000);
        const nearStart = start.getTime() - 3 * 3_600_000;
        const nearEnd = end.getTime() + 3 * 3_600_000;
        if (ve.getTime() < nearStart || vs.getTime() > nearEnd) return false;
        return !timedVisitAllowsSlot(visit, start, options.siteCity);
      });
      if (blocked) continue;

      slots.push({
        startAt: start.toISOString(),
        endAt: end.toISOString(),
        date: formatPtDate(start),
        time: formatVisitTime(start.toISOString(), end.toISOString(), false),
        technician: options.technicianName,
        technicianId: options.technicianId,
      });
      if (slots.length >= maxSlots) break;
    }
  }

  return slots;
}

/** First allowlisted tech who is free at a window wins (Cowin before Brian in the desert). */
export function mergeOpenSlots(slotsByTech: OpenSlot[][], maxSlots = MAX_OPEN_SLOTS): OpenSlot[] {
  const byStart = new Map<string, OpenSlot>();
  for (const slots of slotsByTech) {
    for (const slot of slots) {
      if (!byStart.has(slot.startAt)) {
        byStart.set(slot.startAt, slot);
      }
    }
  }
  return [...byStart.values()]
    .sort((a, b) => a.startAt.localeCompare(b.startAt))
    .slice(0, maxSlots);
}

/**
 * Primary pool wins. A fallback slot is kept only when it starts strictly before the
 * primary pool's first slot (or the primary pool has no slots at all).
 */
export function mergeWithFallbackSlots(
  primary: OpenSlot[],
  fallback: OpenSlot[],
  maxSlots = MAX_OPEN_SLOTS
): OpenSlot[] {
  const firstPrimary = primary.length
    ? primary.reduce((min, slot) => (slot.startAt < min ? slot.startAt : min), primary[0].startAt)
    : null;
  const earlier = fallback.filter(
    (slot) => firstPrimary === null || slot.startAt < firstPrimary
  );
  return mergeOpenSlots([primary, earlier], Math.max(maxSlots, 1));
}

/**
 * Location gate for ONE fallback tech (Oct 12 2026). Returns the slots that do not send
 * the tech across territory, each tagged with a rank (0 = already near the caller that
 * day or home-based there, 1 = no location signal). A day is dropped when the tech's
 * board that day has a stop in a different zone than the caller, or when the tech has a
 * known home base in another zone and nothing near the caller that day.
 */
export function locationGateFallbackSlots(options: {
  slots: OpenSlot[];
  occupied: OccupiedVisit[];
  technicianId: string;
  technicianName: string;
  callerZone: DispatchZone | null;
  homeZone?: DispatchZone | null;
}): Array<OpenSlot & { rank: number }> {
  const { callerZone } = options;
  if (!callerZone) return options.slots.map((slot) => ({ ...slot, rank: 1 }));
  const mine = options.occupied.filter((visit) =>
    visitBelongsToTech(visit, options.technicianId, options.technicianName)
  );
  const out: Array<OpenSlot & { rank: number }> = [];
  for (const slot of options.slots) {
    const day = ptCalendarDate(new Date(slot.startAt));
    const zones = mine
      .filter((visit) => {
        if (!visit.startAt) return false;
        if (visit.allDay) return visitCoversPtDay(visit, day);
        return ptCalendarDate(new Date(visit.startAt)) === day;
      })
      .map((visit) => dispatchZoneForPlace({ city: visit.city }))
      .filter((zone): zone is DispatchZone => Boolean(zone));
    if (zones.some((zone) => zone !== callerZone)) continue; // working elsewhere that day
    if (zones.length > 0) {
      out.push({ ...slot, rank: 0 });
      continue;
    }
    if (options.homeZone && options.homeZone !== callerZone) continue;
    out.push({ ...slot, rank: options.homeZone === callerZone ? 0 : 1 });
  }
  return out;
}

export function slotMatchesRequest(slot: OpenSlot, requestedStartAt: string): boolean {
  if (!requestedStartAt) return false;
  if (slot.startAt === requestedStartAt) return true;

  const requested = new Date(requestedStartAt);
  const slotStart = new Date(slot.startAt);
  if (Number.isNaN(requested.getTime()) || Number.isNaN(slotStart.getTime())) return false;

  return (
    ptCalendarDate(requested) === ptCalendarDate(slotStart) &&
    Math.abs(requested.getTime() - slotStart.getTime()) <= 30 * 60_000
  );
}

function mapVisitNode(node: any): OccupiedVisit {
  const users = node?.assignedUsers?.nodes || [];
  return {
    startAt: node?.startAt,
    endAt: node?.endAt || null,
    allDay: Boolean(node?.allDay),
    title: node?.title ?? null,
    jobTitle: node?.job?.title ?? null,
    jobType: node?.job?.jobType ?? null,
    city: node?.job?.property?.address?.city ?? node?.property?.address?.city ?? null,
    technicianIds: users.map((user: { id?: string }) => user?.id).filter(Boolean),
    technicianNames: users.map((user: JobberUser) => userDisplayName(user)).filter(Boolean),
  };
}

function emptyOpenSlots(
  assignedTechName: string,
  extra: { lookupStatus: 'ok' | 'error'; error?: string } = { lookupStatus: 'ok' }
): OpenSlotsResult {
  return {
    lookupStatus: extra.lookupStatus,
    openSlots: [],
    assignedTechName,
    assignedTechId: null,
    allowlistedTechIds: [],
    error: extra.error,
  };
}

export async function lookupOpenSlots(
  location: { city?: string; address?: string; zip?: string },
  deps: OpenSlotsDeps = {}
): Promise<OpenSlotsResult> {
  const spokenAllowed = allowedTechSpokenName(location);
  const resolvedToken = await resolveReceptionistJobberToken(deps.accessToken);
  if (!resolvedToken.ok) {
    return emptyOpenSlots(spokenAllowed, {
      lookupStatus: 'error',
      error: resolvedToken.error,
    });
  }
  const token = resolvedToken.token;

  const fetchFn = deps.fetchFn ?? fetch;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? new Date();
  const version =
    deps.graphqlVersion ??
    process.env.JOBBER_GRAPHQL_VERSION?.trim() ??
    DEFAULT_JOBBER_GRAPHQL_VERSION;

  try {
    const startAfterMs = now.getTime() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
    const fullBeforeMs = now.getTime() + (SLOT_LOOKAHEAD_DAYS + 1) * 24 * 60 * 60 * 1000;
    const windowEndMs = deps.windowEndAt ? Date.parse(deps.windowEndAt) : NaN;
    const startBeforeMs = Number.isFinite(windowEndMs)
      ? Math.min(fullBeforeMs, Math.max(now.getTime(), windowEndMs) + 24 * 60 * 60 * 1000)
      : fullBeforeMs;
    const cacheKey = token.slice(-12);
    // book_job (windowEndAt set) always re-reads so a slot taken seconds ago is never double-booked.
    const cached = deps.noCache || deps.fetchFn || deps.windowEndAt ? undefined : boardCache.get(cacheKey);
    const cacheHit =
      cached && now.getTime() - cached.at < BOARD_CACHE_TTL_MS && cached.startBefore >= startBeforeMs ? cached : null;

    let users: JobberUser[];
    const occupied: OccupiedVisit[] = [];
    let complete = false;
    if (cacheHit) {
      users = cacheHit.users;
      occupied.push(...cacheHit.occupied);
      complete = cacheHit.complete;
      console.log('[Receptionist] open slots: reused Jobber board from cache');
    } else {
    let usersData: { data?: any };
    try {
      usersData = await jobberGraphql(token, USERS_QUERY, {}, fetchFn, version, sleep);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (/email/i.test(message)) {
        usersData = await jobberGraphql(token, USERS_QUERY_BARE, {}, fetchFn, version, sleep);
      } else {
        throw error;
      }
    }
    users = (usersData?.data?.users?.nodes || []) as JobberUser[];
    const startAfter = new Date(startAfterMs).toISOString();
    const startBefore = new Date(startBeforeMs).toISOString();
    let cursor: string | null = null;
    // Richest query first; if Jobber rejects a field or the cost, step down so slots still load.
    const ladder: Array<'rich' | 'mid' | 'base'> = ['rich', 'mid', 'base'];
    let level = 0;
    for (let page = 0; page < MAX_VISIT_PAGES; page++) {
      let visitsData: { data?: any } | null = null;
      while (!visitsData) {
        try {
          visitsData = await jobberGraphql(
            token,
            occupiedVisitsQuery(ladder[level]),
            { startAfter, startBefore, cursor },
            fetchFn,
            version,
            sleep
          );
        } catch (error) {
          if (!shouldStepDownSlotsQuery(error) || level >= ladder.length - 1 || cursor) throw error;
          level += 1;
        }
      }
      occupied.push(...(visitsData?.data?.visits?.nodes || []).map(mapVisitNode));
      const pageInfo = visitsData?.data?.visits?.pageInfo;
      if (!pageInfo?.hasNextPage || !pageInfo?.endCursor) {
        complete = true;
        break;
      }
      cursor = pageInfo.endCursor as string;
    }
    if (!deps.noCache && !deps.fetchFn && complete) {
      boardCache.set(cacheKey, { at: now.getTime(), users, occupied: [...occupied], complete, startBefore: startBeforeMs });
    }
    }
    const env = deps.env ?? process.env;
    const resolved = resolveTechsForLocation(location, users, env);
    const primaryIds = new Set(resolved.map((tech) => tech.id));
    const fallbackResolved = resolveFallbackTechs(users, env).filter(
      (tech) => !primaryIds.has(tech.id)
    );
    const fallbackIds = new Set(fallbackResolved.map((tech) => tech.id));
    const extraResolved = resolveWeekendExtraTechs(users, env).filter(
      (tech) => !primaryIds.has(tech.id) && !fallbackIds.has(tech.id)
    );
    const assignedTechName = resolved.length
      ? formatTechNames(resolved.map((tech) => tech.name))
      : spokenAllowed;
    const primaryAllowIds = resolved.map((tech) => tech.id);

    if (resolved.length === 0 && fallbackResolved.length === 0 && extraResolved.length === 0) {
      return emptyOpenSlots(assignedTechName, {
        lookupStatus: 'ok',
        error: `Allowlisted service tech not found in Jobber users (${spokenAllowed})`,
      });
    }

    const siteCity = location.city || null;

    const perTechMax = SLOT_LOOKAHEAD_DAYS * SLOT_HOURS_PT.length;
    const slotsByTech = resolved.map((tech) =>
      computeOpenSlots({
        occupied,
        now,
        technicianId: tech.id,
        technicianName: tech.name,
        maxSlots: perTechMax,
        siteCity,
        env,
      }).filter((slot) => isAllowlistedTechId(slot.technicianId, primaryAllowIds))
    );
    // Jeremiah's calendar is read here. Territory primary still wins the same startAt.
    // Mon/Tue are dropped; Sat/Sun stay off unless his name is on the weekend roster.
    const extraSlotsByTech = extraResolved.map((tech) =>
      computeOpenSlots({
        occupied,
        now,
        technicianId: tech.id,
        technicianName: tech.name,
        maxSlots: perTechMax,
        siteCity,
        allowWeekend: techWorksWeekends(tech.name, env),
        env,
      }).filter((slot) => extraSlotDayAllowed(slot.startAt, tech, env))
    );
    const primarySlots = mergeOpenSlots(
      [...slotsByTech, ...extraSlotsByTech],
      perTechMax * Math.max(resolved.length + extraResolved.length, 1)
    );
    // Fallback techs need a COMPLETE view of the board; if visits were truncated, skip them.
    // They are also location-gated: never sent across territory, nearest first.
    const callerZone = dispatchZoneForPlace(location);
    const homeZones = fallbackHomeZones(env);
    const gated = complete
      ? fallbackResolved.map((tech) =>
          locationGateFallbackSlots({
            slots: computeOpenSlots({
              occupied,
              now,
              technicianId: tech.id,
              technicianName: tech.name,
              maxSlots: perTechMax,
              siteCity,
              env,
            }),
            occupied,
            technicianId: tech.id,
            technicianName: tech.name,
            callerZone,
            homeZone: homeZones.get(tech.key) ?? null,
          })
        )
      : [];
    const strip = (slots: Array<OpenSlot & { rank: number }>, rank: number): OpenSlot[] =>
      slots.filter((slot) => slot.rank === rank).map(({ rank: _rank, ...slot }) => slot);
    const fallbackSlots = mergeOpenSlots(
      [...gated.map((slots) => strip(slots, 0)), ...gated.map((slots) => strip(slots, 1))],
      perTechMax * Math.max(fallbackResolved.length, 1)
    );
    const openSlots = mergeWithFallbackSlots(primarySlots, fallbackSlots).filter((slot) =>
      isVisitDayAllowed(slot.startAt, slot.technician, env)
    );
    const allIds = [
      ...primaryAllowIds,
      ...extraResolved.map((tech) => tech.id),
      ...(complete ? fallbackResolved.map((tech) => tech.id) : []),
    ];
    const lead = resolved[0] ?? fallbackResolved[0] ?? extraResolved[0];

    return {
      lookupStatus: 'ok',
      openSlots,
      assignedTechName,
      assignedTechId: lead?.id ?? null,
      allowlistedTechIds: allIds,
      board: [...resolved, ...extraResolved, ...(complete ? fallbackResolved : [])].map((tech) => ({
        technician: tech.name,
        visits: occupied
          .filter((visit) => visitBelongsToTech(visit, tech.id, tech.name))
          .map((visit) => ({
            startAt: visit.startAt,
            endAt: visit.endAt ?? null,
            allDay: Boolean(visit.allDay),
            kind: classifyVisit(visit),
            title: visit.title ?? null,
            city: visit.city ?? null,
          })),
      })),
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return emptyOpenSlots(spokenAllowed, { lookupStatus: 'error', error: message });
  }
}

export function shopTechForLocation(location: {
  city?: string;
  address?: string;
  zip?: string;
}): ShopTech {
  return assignShopTech(location);
}
