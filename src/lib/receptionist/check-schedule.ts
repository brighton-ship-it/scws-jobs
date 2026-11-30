/**
 * Jobber schedule lookup for Sarah's checkSchedule tool.
 *
 * Confirmation is allowed only when this payload contains a real upcoming visit.
 * Matching an existing customer by phone is not proof of a visit.
 */

import { getValidJobberAccessToken } from '../jobber/auth.ts';
import { decideBookingArea } from './service-area.ts';
import { applyLateArrival } from './late-tech.ts';
import { isSameAsNoWaterEmergency, sameAsNoWaterBookingSuffix } from './mike-call-fixes.ts';
import {
  ASSIGNED_USERS_PAGE,
  THROTTLE_MAX_ATTEMPTS,
  UPCOMING_JOBS_PAGE,
  UPCOMING_VISITS_PAGE,
  isJobberThrottled,
  throttleBackoffMs,
  type JobberGraphqlPayload,
} from './jobber-throttle.ts';

export const JOBBER_GRAPHQL_URL = 'https://api.getjobber.com/api/graphql';
export const DEFAULT_JOBBER_GRAPHQL_VERSION = '2026-02-17';
export const PACIFIC_TZ = 'America/Los_Angeles';

export type ScheduleLookupStatus = 'ok' | 'error' | 'no_account';

export type ScheduleVisit = {
  startAt: string;
  endAt: string | null;
  allDay: boolean;
  service: string | null;
  address: string | null;
  technicians: string[];
  date: string;
  time: string;
  /** When the Jobber job was created (only set when Jobber returned it). */
  jobCreatedAt?: string;
  /** Jobber property id, when the visit query returned it. */
  propertyId?: string | null;
  /** True when Jobber says this visit is already done. */
  completed?: boolean;
};

export type NextAppointment = {
  date: string;
  time: string;
  service: string | null;
  address: string | null;
  technicians: string[];
};

export type OpenSlotSummary = {
  startAt: string;
  endAt: string;
  date: string;
  time: string;
  technician: string;
  technicianId: string;
  slotId?: string;
};

export type ScheduleLookupResult = {
  lookupStatus: ScheduleLookupStatus;
  found: boolean;
  hasAppointments: boolean;
  canConfirm: boolean;
  customerName?: string | null;
  visits: ScheduleVisit[];
  nextAppointment?: NextAppointment;
  totalUpcoming?: number;
  message: string;
  confirmationRule: string;
  error?: string;
  /** True only for an existing Jobber visit — never for an open slot. */
  mayBook?: boolean;
  bookingBlockReason?: string;
  bookingMessage?: string;
  openSlots?: OpenSlotSummary[];
  /** Alias of openSlots for older Vapi prompts/tools that say availableSlots. */
  availableSlots?: OpenSlotSummary[];
  assignedTechName?: string;
  assignedTechId?: string | null;
  allowlistedTechIds?: string[];
  weekendEmergency?: boolean;
  /** Lost pressure today/ASAP, or no water: offer the earliest slot and flagEmergency. */
  emergencySameAsNoWater?: boolean;
  /** Upcoming visit on a job created in the last RECENT_BOOKING_DAYS days (duplicate-booking guard). */
  recentBooking?: ScheduleVisit;
  alreadyBooked?: boolean;
  /** Already-booked caller only: open slots sooner than their visit (office moves it). */
  earlierSlots?: OpenSlotSummary[];
  bookable?: boolean;
  outOfArea?: boolean;
  county?: string | null;
  driveHours?: number | null;
  driveSurchargeUsd?: number;
  nearerShop?: 'ramona' | 'anza' | null;
  driveSpoken?: string;
  /** Upcoming shop-wide closed days (RECEPTIONIST_CLOSED_DATES), PT YYYY-MM-DD. */
  shopClosedDates?: string[];
  /** Rule for Mike when shopClosedDates is set: never offer/book those days. */
  shopClosedNote?: string;
  /** Arrival window already ended, or the caller says the tech has not shown. */
  techRunningLate?: boolean;
  sayExactly?: string;
  nextTool?: string;
  instruction?: string;
};

export type CheckScheduleInput = {
  phone: string;
  city?: string;
  address?: string;
  zip?: string;
  postalCode?: string;
  intent?: string;
  urgency?: string;
  needNow?: boolean | string;
  thisWeekend?: boolean | string;
  notes?: string;
  /** Caller lines from this call. Used for the late-tech check. */
  callerSaid?: string;
};

export type CheckScheduleDeps = {
  fetchFn?: typeof fetch;
  now?: Date;
  accessToken?: string | null;
  graphqlVersion?: string;
  env?: NodeJS.ProcessEnv;
  sleep?: (ms: number) => Promise<void>;
};

export type CheckScheduleResponse = {
  result: ScheduleLookupResult;
};

const SEARCH_CLIENTS_QUERY = `
  query SearchClients($searchTerm: String!) {
    clients(searchTerm: $searchTerm, first: 5) {
      nodes {
        id
        name
        phones { number }
      }
    }
  }
`;

/** How far ahead checkSchedule asks Jobber for this client's visits. */
export const UPCOMING_WINDOW_DAYS = 60;

/**
 * Nested jobs → visits → assignedUsers. Every connection has an explicit
 * `first`. assignedUsers used to omit it, so Jobber priced 100 users per
 * visit and the whole query exceeded maximumAvailable (always "Throttled").
 * The startAt filter does not change cost; it keeps the small visit page
 * inside the upcoming window instead of old history.
 */
const UPCOMING_VISITS_QUERY = `
  query GetUpcomingVisits($clientId: EncodedId!, $startAfter: ISO8601DateTime!, $startBefore: ISO8601DateTime!) {
    client(id: $clientId) {
      jobs(first: ${UPCOMING_JOBS_PAGE}) {
        nodes {
          title
          createdAt
          property {
            id
            address {
              street1
              city
            }
          }
          visits(first: ${UPCOMING_VISITS_PAGE}, filter: { startAt: { after: $startAfter, before: $startBefore } }) {
            nodes {
              startAt
              endAt
              allDay
              title
              isComplete
              completedAt
              assignedUsers(first: ${ASSIGNED_USERS_PAGE}) {
                nodes {
                  name {
                    full
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

export function upcomingVisitWindow(now: Date): { startAfter: string; startBefore: string } {
  return {
    startAfter: new Date(now.getTime() - 36 * 60 * 60 * 1000).toISOString(),
    startBefore: new Date(now.getTime() + UPCOMING_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString(),
  };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const NO_VISIT_CONFIRMATION_RULE =
  'Do not confirm any date, time, or technician. Say you do not see that appointment. Offer an office callback. Matching this customer by phone is not proof of a visit.';

export const LOOKUP_ERROR_CONFIRMATION_RULE =
  'Do not confirm any appointment. Say you will have the office verify. Do not say you see it, you confirmed it, or that everything looks good.';

export const VISIT_CONFIRMATION_RULE =
  'You may confirm only the date, time, and technician names in visits / nextAppointment. If the caller names a date, time, or technician that is not listed, do not agree.';

export function normalizePhone10(phone: string): string {
  return String(phone || '').replace(/\D/g, '').slice(-10);
}

export function ptCalendarDate(date: Date, timeZone = PACIFIC_TZ): string {
  return date.toLocaleDateString('en-CA', { timeZone });
}

export function formatPtDate(date: Date): string {
  return date.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    timeZone: PACIFIC_TZ,
  });
}

export function formatPtTime(date: Date): string {
  return date.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    timeZone: PACIFIC_TZ,
  });
}

export function isOnOrAfterTodayPt(startAt: string, now: Date): boolean {
  const visit = new Date(startAt);
  if (Number.isNaN(visit.getTime())) return false;
  return ptCalendarDate(visit) >= ptCalendarDate(now);
}

/**
 * Jobber returns assignedUsers as a UserConnection. Older/broken shapes
 * (flat `{ name }` or `{ name: { full } }`) are accepted so a real visit
 * still surfaces technician names.
 */
export function technicianNamesFromAssignedUsers(assignedUsers: unknown): string[] {
  if (!assignedUsers) return [];

  const raw = assignedUsers as {
    nodes?: unknown[];
    name?: unknown;
  };

  const nodes = Array.isArray(raw.nodes)
    ? raw.nodes
    : Array.isArray(assignedUsers)
      ? assignedUsers
      : [assignedUsers];

  const names: string[] = [];
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    const name = (node as { name?: unknown }).name;
    if (typeof name === 'string' && name.trim()) {
      names.push(name.trim());
      continue;
    }
    if (name && typeof name === 'object') {
      const full = (name as { full?: unknown; first?: unknown }).full;
      const first = (name as { first?: unknown }).first;
      if (typeof full === 'string' && full.trim()) {
        names.push(full.trim());
        continue;
      }
      if (typeof first === 'string' && first.trim()) {
        names.push(first.trim());
      }
    }
  }
  return names;
}

export function formatVisitTime(startAt: string, endAt: string | null, allDay: boolean): string {
  if (allDay) return 'anytime during the day';

  const start = new Date(startAt);
  const startTime = formatPtTime(start);

  if (endAt) {
    const endTime = formatPtTime(new Date(endAt));
    return `between ${startTime} and ${endTime}`;
  }
  return `starting at ${startTime}`;
}

function jobberHeaders(token: string, version: string): HeadersInit {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'X-JOBBER-GRAPHQL-VERSION': version,
  };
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

  for (let attempt = 1; attempt <= THROTTLE_MAX_ATTEMPTS; attempt++) {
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
    if (!throttled) {
      throw new Error(lastMessage);
    }

    const waitMs = throttleBackoffMs(json.extensions?.cost);
    const gaveUp = waitMs < 0 || attempt === THROTTLE_MAX_ATTEMPTS;
    console.warn(
      `[Receptionist] Jobber throttled checkSchedule (attempt ${attempt}/${THROTTLE_MAX_ATTEMPTS}, ` +
        `requested=${json.extensions?.cost?.requestedQueryCost ?? '?'}, ` +
        `available=${json.extensions?.cost?.throttleStatus?.currentlyAvailable ?? '?'}, ` +
        `waitMs=${gaveUp ? 'none' : waitMs})`
    );
    if (gaveUp) {
      throw new Error(lastMessage);
    }
    await sleep(waitMs);
  }

  throw new Error(lastMessage);
}

function noAccountResult(): ScheduleLookupResult {
  return {
    lookupStatus: 'no_account',
    found: false,
    hasAppointments: false,
    canConfirm: false,
    visits: [],
    message:
      "I don't see an account with this phone number in our system. Would you like me to take down your information and have someone call you back to schedule an appointment?",
    confirmationRule: NO_VISIT_CONFIRMATION_RULE,
  };
}

function noVisitsResult(customerName: string | null): ScheduleLookupResult {
  const nameBit = customerName ? `, ${customerName}` : '';
  return {
    lookupStatus: 'ok',
    found: true,
    hasAppointments: false,
    canConfirm: false,
    customerName,
    visits: [],
    totalUpcoming: 0,
    message: `I found your account${nameBit}, but I don't see any upcoming appointments. I'll have the office call you back.`,
    confirmationRule: NO_VISIT_CONFIRMATION_RULE,
  };
}

export function scheduleLookupError(message?: string): ScheduleLookupResult {
  return {
    lookupStatus: 'error',
    found: false,
    hasAppointments: false,
    canConfirm: false,
    mayBook: false,
    visits: [],
    openSlots: [],
    error: message || 'Failed to process request',
    message:
      "I'm not able to pull up the schedule right now. I'll have the office verify and call you back.",
    confirmationRule: LOOKUP_ERROR_CONFIRMATION_RULE,
  };
}

/**
 * Internal SCWS visits (shop meetings, training, time off) sometimes live on a
 * real client record (e.g. the owner's own account at the Anza shop). Mike must
 * never read one back as the caller's appointment, so checkSchedule drops them.
 */
const INTERNAL_VISIT_TITLE =
  /\b(?:shop|staff|team|crew|safety|company|all[- ]hands|weekly|monthly|tech|office)\s+meeting\b|\bmeeting\s*[-:\u2013]\s*(?:anza|ramona|shop)\b|\binternal\b|\btraining\b|\bshop\s+(?:day|clean[- ]?up|work)\b|\btime\s+off\b|\bPTO\b/i;

export function isInternalVisitTitle(title: string | null | undefined): boolean {
  return INTERNAL_VISIT_TITLE.test(String(title || ''));
}

function collectVisits(jobs: any[], now: Date): ScheduleVisit[] {
  const visits: ScheduleVisit[] = [];

  for (const job of jobs) {
    if (isInternalVisitTitle(job?.title)) continue;
    for (const visit of job.visits?.nodes || []) {
      // A customer job can still carry an internal visit title. Hide that visit too.
      if (isInternalVisitTitle(visit?.title)) continue;
      if (!visit?.startAt || !isOnOrAfterTodayPt(visit.startAt, now)) continue;

      const allDay = Boolean(visit.allDay ?? visit.anytime);
      const date = formatPtDate(new Date(visit.startAt));
      const time = formatVisitTime(visit.startAt, visit.endAt || null, allDay);
      const address = job.property?.address
        ? `${job.property.address.street1}, ${job.property.address.city}`
        : null;

      const completed = Boolean(visit.isComplete || visit.completedAt);
      visits.push({
        startAt: visit.startAt,
        endAt: visit.endAt || null,
        allDay,
        service: job.title || null,
        address,
        technicians: technicianNamesFromAssignedUsers(visit.assignedUsers),
        date,
        time,
        ...(completed ? { completed: true } : {}),
        ...(job.createdAt ? { jobCreatedAt: job.createdAt } : {}),
        ...(job.property?.id ? { propertyId: String(job.property.id) } : {}),
      });
    }
  }

  visits.sort((a, b) => new Date(a.startAt).getTime() - new Date(b.startAt).getTime());
  return visits;
}

/** A booking made in the last 3 days still counts as "already booked". */
export const RECENT_BOOKING_DAYS = 3;

export function findRecentBooking(visits: ScheduleVisit[], now: Date): ScheduleVisit | undefined {
  const cutoff = now.getTime() - RECENT_BOOKING_DAYS * 24 * 60 * 60 * 1000;
  return visits.find((visit) => {
    if (!visit.jobCreatedAt) return false;
    const created = Date.parse(visit.jobCreatedAt);
    if (Number.isNaN(created) || created < cutoff) return false;
    // Upcoming only: visit has not already started.
    const start = Date.parse(visit.startAt);
    return !Number.isNaN(start) && start >= now.getTime() - 6 * 60 * 60 * 1000;
  });
}

function streetKey(value: string | null | undefined): string {
  return String(value || '')
    .toLowerCase()
    .split(',')[0]
    .replace(/[.#]/g, ' ')
    .replace(/\broad\b/g, 'rd')
    .replace(/\bstreet\b/g, 'st')
    .replace(/\bavenue\b/g, 'ave')
    .replace(/\bdrive\b/g, 'dr')
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when the caller gave an address that is clearly not the already-booked one. */
export function isDifferentAddress(requested: string | null | undefined, booked: string | null | undefined): boolean {
  const a = streetKey(requested);
  const b = streetKey(booked);
  if (!a || !b) return false;
  return a !== b && !a.includes(b) && !b.includes(a);
}

export function alreadyBookedMessage(visit: ScheduleVisit): string {
  const tech = visit.technicians.length ? ` ${visit.technicians.join(' and ')} is assigned.` : '';
  return `You're already booked for ${visit.date}, ${visit.time}${visit.address ? ` at ${visit.address}` : ''}.${tech} Ask whether they want to keep it or move it. Do not book another one. To move it, flag it for the office.`;
}

function visitsFoundResult(customerName: string | null, visits: ScheduleVisit[]): ScheduleLookupResult {
  const next = visits[0];
  let message = `Yes! I see you're scheduled for ${next.service || 'service'} on ${next.date}, ${next.time}.`;

  if (next.address) {
    message += ` The appointment is for ${next.address}.`;
  }
  if (next.technicians.length > 0) {
    message += ` ${next.technicians.join(' and ')} will be handling your service.`;
  }
  if (visits.length > 1) {
    message += ` You also have ${visits.length - 1} more appointment${visits.length > 2 ? 's' : ''} coming up.`;
  }

  return {
    lookupStatus: 'ok',
    found: true,
    hasAppointments: true,
    canConfirm: true,
    customerName,
    visits,
    nextAppointment: {
      date: next.date,
      time: next.time,
      service: next.service,
      address: next.address,
      technicians: next.technicians,
    },
    totalUpcoming: visits.length,
    message,
    confirmationRule: VISIT_CONFIRMATION_RULE,
  };
}

export async function resolveReceptionistJobberToken(
  explicit?: string | null
): Promise<{ ok: true; token: string } | { ok: false; error: string }> {
  const provided = explicit?.trim();
  if (provided) return { ok: true, token: provided };
  try {
    const token = await getValidJobberAccessToken();
    return { ok: true, token };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'JOBBER_ACCESS_TOKEN is not set';
    return { ok: false, error: message };
  }
}

export async function lookupUpcomingVisits(
  phone: string,
  deps: CheckScheduleDeps = {}
): Promise<ScheduleLookupResult> {
  const resolvedToken = await resolveReceptionistJobberToken(deps.accessToken);
  if (!resolvedToken.ok) {
    return scheduleLookupError(resolvedToken.error);
  }
  const token = resolvedToken.token;

  const normalized = normalizePhone10(phone);
  if (normalized.length < 10) {
    return noAccountResult();
  }

  const fetchFn = deps.fetchFn ?? fetch;
  const now = deps.now ?? new Date();
  const sleep = deps.sleep ?? defaultSleep;
  const version =
    deps.graphqlVersion ??
    process.env.JOBBER_GRAPHQL_VERSION?.trim() ??
    DEFAULT_JOBBER_GRAPHQL_VERSION;
  const searchTerm = normalized.slice(-7);

  const clientData = await jobberGraphql(
    token,
    SEARCH_CLIENTS_QUERY,
    { searchTerm },
    fetchFn,
    version,
    sleep
  );

  const clients = clientData?.data?.clients?.nodes || [];
  let clientId: string | null = null;
  let clientName: string | null = null;

  for (const client of clients) {
    for (const phoneObj of client.phones || []) {
      const clientPhone = normalizePhone10(phoneObj.number || '');
      if (clientPhone === normalized) {
        clientId = client.id;
        clientName = client.name || null;
        break;
      }
    }
    if (clientId) break;
  }

  if (!clientId) {
    return noAccountResult();
  }

  const scheduleData = await jobberGraphql(
    token,
    UPCOMING_VISITS_QUERY,
    { clientId, ...upcomingVisitWindow(now) },
    fetchFn,
    version,
    sleep
  );

  const jobs = scheduleData?.data?.client?.jobs?.nodes || [];
  const visits = collectVisits(jobs, now);

  if (visits.length === 0) {
    return noVisitsResult(clientName);
  }

  return visitsFoundResult(clientName, visits);
}

/** Open slots that start before the caller's existing visit (earliest first, max 3). */
export function earlierSlotsThan<T extends { startAt: string }>(slots: T[], visit: { startAt: string }): T[] {
  const cutoff = Date.parse(visit.startAt);
  if (Number.isNaN(cutoff)) return [];
  return slots
    .filter((slot) => {
      const t = Date.parse(slot.startAt);
      return !Number.isNaN(t) && t < cutoff;
    })
    .sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt))
    .slice(0, 3);
}

function asCheckScheduleInput(phoneOrInput: string | CheckScheduleInput): CheckScheduleInput {
  return typeof phoneOrInput === 'string' ? { phone: phoneOrInput } : phoneOrInput;
}

/** Add slotId (= startAt) so prompts that say slotId can copy it back to book_job. */
export function withSlotIds<T extends { startAt: string }>(slots: T[]): Array<T & { slotId: string }> {
  return slots.map((slot) => ({ ...slot, slotId: slot.startAt }));
}

export function scheduleUrgencyText(input: CheckScheduleInput): string {
  return [input.notes, input.urgency, input.intent].filter(Boolean).join('\n');
}

export function wantsOpenSlots(input: CheckScheduleInput): boolean {
  const intent = String(input.intent || '').toLowerCase();
  return intent === 'book' || Boolean(input.city || input.address || input.zip || input.postalCode);
}

export async function handleCheckSchedule(
  phoneOrInput: string | CheckScheduleInput,
  deps: CheckScheduleDeps = {}
): Promise<CheckScheduleResponse> {
  const input = asCheckScheduleInput(phoneOrInput);

  try {
    const lookedUp = await lookupUpcomingVisits(input.phone, deps);
    const now = deps.now ?? new Date();
    const callerText = [input.callerSaid, input.notes].filter((value) => typeof value === 'string' && value.trim()).join('\n');
    const result = applyLateArrival(lookedUp, now, callerText);
    if (result.techRunningLate) {
      return {
        result: {
          ...result,
          mayBook: false,
          openSlots: [],
          availableSlots: [],
          bookingBlockReason: 'tech_running_late',
        },
      };
    }
    if (!wantsOpenSlots(input)) {
      return { result };
    }

    const { decideSarahBooking } = await import('./after-hours.ts');
    const { lookupOpenSlots, shopClosedNote, upcomingClosedDates } = await import('./open-slots.ts');
    const closedEnv = deps.env ?? process.env;
    const closedNote = shopClosedNote(deps.now ?? new Date(), closedEnv);
    const closedDays = upcomingClosedDates(deps.now ?? new Date(), closedEnv);
    const booking = decideSarahBooking(deps.now ?? new Date(), input);

    if (!booking.mayBook) {
      return {
        result: {
          ...result,
          canConfirm: result.canConfirm,
          mayBook: false,
          weekendEmergency: booking.weekendEmergency,
          bookingBlockReason: booking.reason,
          bookingMessage: booking.spoken,
          openSlots: [],
          confirmationRule: result.canConfirm ? result.confirmationRule : booking.confirmationRule,
        },
      };
    }

    if (result.lookupStatus === 'error') {
      return {
        result: {
          ...result,
          mayBook: false,
          openSlots: [],
          bookingMessage: result.message,
        },
      };
    }

    const recent = findRecentBooking(result.visits || [], deps.now ?? new Date());
    if (recent && !isDifferentAddress(input.address, recent.address)) {
      // A no-water caller who is already booked may be offered a sooner slot
      // (moved by the office via createCallback). Never blocks the guard.
      let earlier: OpenSlotSummary[] = [];
      try {
        const slots = await lookupOpenSlots(
          { city: input.city, address: input.address, zip: input.zip || input.postalCode },
          deps
        );
        if (slots.lookupStatus !== 'error') earlier = earlierSlotsThan(slots.openSlots, recent);
      } catch {
        earlier = [];
      }
      return {
        result: {
          ...result,
          mayBook: false,
          alreadyBooked: true,
          recentBooking: recent,
          openSlots: [],
          availableSlots: [],
          earlierSlots: withSlotIds(earlier),
          bookingBlockReason: 'already_booked',
          bookingMessage: alreadyBookedMessage(recent),
        },
      };
    }

    const slots = await lookupOpenSlots(
      {
        city: input.city,
        address: input.address,
        zip: input.zip || input.postalCode,
      },
      deps
    );

    if (slots.lookupStatus === 'error') {
      return {
        result: {
          ...result,
          lookupStatus: result.lookupStatus === 'ok' ? result.lookupStatus : 'error',
          canConfirm: result.canConfirm,
          mayBook: false,
          openSlots: [],
          assignedTechName: slots.assignedTechName,
          bookingBlockReason: 'jobber_slots_error',
          bookingMessage:
            "I'm not able to pull up open times on the Jobber calendar. I won't invent a time. I'll have the office call you back.",
          error: result.error || slots.error,
        },
      };
    }

    const area = decideBookingArea({
      city: input.city,
      address: input.address,
      zip: input.zip || input.postalCode,
    });
    const driveSpoken = area.bookable ? area.driveSpoken : '';
    return {
      result: {
        ...result,
        mayBook: slots.openSlots.length > 0,
        openSlots: withSlotIds(slots.openSlots),
        availableSlots: withSlotIds(slots.openSlots),
        ...(recent ? { recentBooking: recent } : {}),
        assignedTechName: slots.assignedTechName,
        assignedTechId: slots.assignedTechId,
        allowlistedTechIds: slots.allowlistedTechIds,
        bookable: area.bookable,
        outOfArea: area.outOfArea,
        county: area.county,
        driveHours: area.driveHours,
        driveSurchargeUsd: area.bookable ? area.driveSurchargeUsd : 0,
        nearerShop: area.nearerShop,
        driveSpoken,
        bookingMessage:
          (slots.openSlots.length > 0
            ? `I have ${slots.openSlots.length} open Jobber slot${slots.openSlots.length === 1 ? '' : 's'} for a $200 service call.${driveSpoken ? ` ${driveSpoken}` : ''}`
            : "I don't see an open Jobber slot I can book. I'll have the office call you back.")
          + sameAsNoWaterBookingSuffix(scheduleUrgencyText(input), slots.openSlots)
          + (closedNote ? ` ${closedNote}` : ''),
        ...(closedDays.length ? { shopClosedDates: closedDays, shopClosedNote: closedNote } : {}),
        emergencySameAsNoWater: isSameAsNoWaterEmergency(scheduleUrgencyText(input)) || undefined,
        bookingBlockReason: slots.openSlots.length === 0 ? 'no_slots' : undefined,
      },
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return { result: scheduleLookupError(message) };
  }
}
