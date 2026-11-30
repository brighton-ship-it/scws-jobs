/**
 * Create a real Jobber Service Call ($200) for Sarah after hours.
 *
 * Confirm-lock: canConfirm is true only when Jobber returned the visit.
 * Do not create duplicate clients. Do not credit the $200 toward later work.
 * Do not send customer SMS/email.
 */

import { buildScheduledItemAttributes } from '../jobber/mcp-schedule.ts';
import { resolveSlotFromPreference } from './tool-params.ts';
import {
  decideSarahBooking,
  WEEKEND_EMERGENCY_SPOKEN,
  type WeekendNeedInput,
} from './after-hours.ts';
import {
  DEFAULT_JOBBER_GRAPHQL_VERSION,
  JOBBER_GRAPHQL_URL,
  LOOKUP_ERROR_CONFIRMATION_RULE,
  NO_VISIT_CONFIRMATION_RULE,
  VISIT_CONFIRMATION_RULE,
  alreadyBookedMessage,
  findRecentBooking,
  isDifferentAddress,
  lookupUpcomingVisits,
  type ScheduleVisit,
  formatPtDate,
  formatVisitTime,
  normalizePhone10,
  ptCalendarDate,
  resolveReceptionistJobberToken,
} from './check-schedule.ts';
import {
  isShopClosedOn,
  isVisitDayAllowed,
  isWeekdayVisitStart,
  shopClosedNote,
  lookupOpenSlots,
  weekendTechNames,
  slotMatchesRequest,
  type OpenSlot,
  type OpenSlotsDeps,
} from './open-slots.ts';
import {
  allowedTechSpokenName,
  assignShopTech,
  isAllowlistedTechId,
  isBlockedAssignee,
} from './tech-assignment.ts';
import { jobberClientProperties, type JobberProperties } from '../jobber/quotes.ts';
import { decideBookingArea, type ServiceAreaResult } from './service-area.ts';
import { jobCreatedThisCall, updateBookedPropertyAddress } from './address-correction.ts';
import { LATE_TECH_INSTRUCTION, LATE_TECH_SPOKEN, arrivalWindowHasPassed, callerSaysTechNotHere } from './late-tech.ts';
import { parseServiceStreet } from './service-street.ts';

const FORBIDDEN_SARAH_JOB = /\b(drill|drilling|pump|quote|estimate|rehab|rehabilitation|crew)\b/i;


/** Spoken when a Saturday/Sunday time has no weekend tech on the calendar. */
export const WEEKEND_SLOT_NOT_OPEN_SPOKEN =
  "I don't have that weekend time open on the calendar. I can book the earliest open slot I do have, or have the office call you back.";

export function isSarahServiceCallTitle(title: string | null | undefined): boolean {
  const value = String(title || '').trim();
  if (!value || FORBIDDEN_SARAH_JOB.test(value)) return false;
  const core = value.replace(/^repeat visit \(possible warranty\)\s*:?\s*/i, '');
  return /^service call\b/i.test(core);
}

export const SERVICE_CALL_TITLE = 'Service Call';
export const SERVICE_CALL_PRICE_USD = 200;
export const REPEAT_VISIT_TITLE_PREFIX = 'Repeat visit (possible warranty)';
export const REPEAT_VISIT_LINE_DESCRIPTION = 'Pending office warranty review';
export const REPEAT_VISIT_INSTRUCTIONS = 'Do not collect service-call fee until office confirms';

/** repeatVisit flag, or notes that already start with "Repeat visit". */
export function isRepeatVisitRequest(input: { repeatVisit?: unknown; notes?: string | null }): boolean {
  if (/^repeat visit\b/i.test(String(input.notes || '').trim())) return true;
  const flag = input.repeatVisit;
  if (flag === true) return true;
  return typeof flag === 'string' && /^(true|yes|1)$/i.test(flag.trim());
}

export function serviceCallJobTitle(repeat: boolean): string {
  return repeat ? `${REPEAT_VISIT_TITLE_PREFIX}: ${SERVICE_CALL_TITLE}` : SERVICE_CALL_TITLE;
}
export const OFFICE_FLAG_EMAILS = ['brighton@scwellservice.com', 'lizbeth@scwellservice.com', 'shanicey@scwellservice.com'];

export type BookServiceCallInput = WeekendNeedInput & {
  phone?: string | null;
  name?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
  address?: string | null;
  city?: string | null;
  zip?: string | null;
  postalCode?: string | null;
  startAt?: string | null;
  preferredDate?: string | null;
  preferredTime?: string | null;
  title?: string | null;
  serviceType?: string | null;
  /** Caller explicitly wants a second job for a different problem. */
  differentProblem?: boolean | string | null;
  /** Recent work. Prefixes the title and zeros the service-call line. No invoice. */
  repeatVisit?: boolean | string | null;
  /** Caller lines from this call. Used when the tech is already late. */
  callerSaid?: string | null;
};

export type BookedVisit = {
  id: string | null;
  jobId: string | null;
  startAt: string;
  endAt: string | null;
  date: string;
  time: string;
  technicians: string[];
  title: string;
};

export type BookServiceCallResult = {
  booked: boolean;
  canConfirm: boolean;
  mayBook: boolean;
  lookupStatus: 'ok' | 'error' | 'blocked';
  weekendEmergency: boolean;
  bookingBlockReason?: string;
  message: string;
  confirmationRule: string;
  visit?: BookedVisit;
  openSlots?: OpenSlot[];
  assignedTechName?: string;
  clientId?: string;
  clientCreated?: boolean;
  /** Jobber property the visit was created on, or the one a correction updated. */
  propertyId?: string;
  /** True when a same-call street correction updated the existing property. No second job. */
  addressUpdated?: boolean;
  error?: string;
  alreadyBooked?: boolean;
  recentBooking?: ScheduleVisit;
  /** Initial-service drive charge. 0 when the nearer shop is within 1 hour, or this is a repeat visit. */
  driveSurchargeUsd?: number;
  driveHours?: number | null;
  nearerShop?: 'ramona' | 'anza' | null;
  county?: ServiceAreaResult['county'];
  outOfArea?: boolean;
  /** Address-only client match where the caller is not that client. Rendered in the end-of-call email. */
  addressMatchReview?: AddressMatchReview;
};

export type AddressMatchReview = { clientName: string; callerName: string; callerPhone: string; reason: string };

export type OfficeFlag = {
  kind: 'weekend_emergency' | 'book_failed' | 'address_match_review';
  subject: string;
  text: string;
};

export type BookServiceCallDeps = OpenSlotsDeps & {
  notifyOffice?: (flag: OfficeFlag) => Promise<void> | void;
  /** Test double. Production calls Jobber propertyEdit. */
  correctPropertyAddress?: (input: {
    propertyId: string;
    street1: string;
    city?: string | null;
    postalCode?: string | null;
  }) => Promise<{ street1: string }>;
};

export type BookServiceCallResponse = {
  result: BookServiceCallResult;
};

const SEARCH_CLIENTS_QUERY = `
  query SearchClients($searchTerm: String!) {
    clients(searchTerm: $searchTerm, first: 10) {
      nodes {
        id
        name
        firstName
        lastName
        companyName
        phones { number }
        emails { address }
        properties {
          id
          address { street1 city postalCode }
        }
      }
    }
  }
`;

const SEARCH_CLIENTS_BARE_QUERY = `
  query SearchClients($searchTerm: String!) {
    clients(searchTerm: $searchTerm, first: 10) {
      nodes {
        id
        name
        firstName
        lastName
        companyName
        phones { number }
        emails { address }
      }
    }
  }
`;

const CLIENT_CREATE = `
  mutation ClientCreate($input: ClientCreateInput!) {
    clientCreate(input: $input) {
      client {
        id
        name
        phones { number }
        emails { address }
      }
      userErrors { message path }
    }
  }
`;

const PROPERTY_CREATE = `
  mutation PropertyCreate($clientId: EncodedId!, $input: PropertyCreateInput!) {
    propertyCreate(clientId: $clientId, input: $input) {
      properties { id }
      userErrors { message path }
    }
  }
`;

const JOB_CREATE = `
  mutation JobCreate($input: JobCreateAttributes!) {
    jobCreate(input: $input) {
      job {
        id
        title
        jobNumber
      }
      userErrors { message path }
    }
  }
`;

// Jobber 2025-04-16: jobCreate cannot take a visit datetime or assignees.
// Create the job with createVisits:false, then visitCreate with the schedule.
const VISIT_CREATE = `
  mutation VisitCreate($jobId: EncodedId!, $input: VisitCreateInput!) {
    visitCreate(jobId: $jobId, input: $input) {
      createdVisits {
        id
        startAt
        endAt
        assignedUsers {
          nodes {
            id
            name { full }
          }
        }
      }
      userErrors { message path }
    }
  }
`;

export type JobberClientNode = {
  id: string;
  name?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  companyName?: string | null;
  phones?: Array<{ number?: string | null } | null> | null;
  emails?: Array<{ address?: string | null } | null> | null;
  properties?: JobberProperties;
};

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
  version: string
): Promise<{ data?: any; errors?: Array<{ message?: string }> }> {
  const response = await fetchFn(JOBBER_GRAPHQL_URL, {
    method: 'POST',
    headers: jobberHeaders(token, version),
    body: JSON.stringify({ query, variables }),
  });

  let json: { data?: any; errors?: Array<{ message?: string }> };
  try {
    json = (await response.json()) as typeof json;
  } catch {
    throw new Error(`Jobber GraphQL HTTP ${response.status}`);
  }

  if (!response.ok) {
    throw new Error(`Jobber GraphQL HTTP ${response.status}`);
  }

  if (json.errors?.length) {
    throw new Error(json.errors[0]?.message || 'Jobber GraphQL error');
  }

  return json;
}

export function normalizeStreet(value: string | null | undefined): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[.#,]/g, ' ')
    .replace(/\bstreet\b/g, 'st')
    .replace(/\bavenue\b/g, 'ave')
    .replace(/\broad\b/g, 'rd')
    .replace(/\bdrive\b/g, 'dr')
    .replace(/\s+/g, ' ')
    .trim();
}

export function splitCallerName(input: BookServiceCallInput): { firstName: string; lastName: string } {
  if (input.firstName || input.lastName) {
    return {
      firstName: String(input.firstName || 'Unknown').trim() || 'Unknown',
      lastName: String(input.lastName || 'Caller').trim() || 'Caller',
    };
  }
  const parts = String(input.name || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return { firstName: 'Unknown', lastName: 'Caller' };
  if (parts.length === 1) return { firstName: parts[0], lastName: 'Caller' };
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
}

function clientDisplayName(client: JobberClientNode): string {
  return (
    client.name ||
    `${client.firstName || ''} ${client.lastName || ''}`.trim() ||
    client.companyName ||
    ''
  );
}

function phonesOf(client: JobberClientNode): string[] {
  return (client.phones || [])
    .map((phone) => normalizePhone10(phone?.number || ''))
    .filter((phone) => phone.length === 10);
}

function emailsOf(client: JobberClientNode): string[] {
  return (client.emails || [])
    .map((email) => String(email?.address || '').trim().toLowerCase())
    .filter(Boolean);
}

function clientMatches(
  client: JobberClientNode,
  input: {
    phone10?: string;
    email?: string;
    street?: string;
    city?: string;
    firstName?: string;
    lastName?: string;
  }
): 'phone' | 'email' | 'address' | 'name' | null {
  if (input.phone10 && phonesOf(client).includes(input.phone10)) return 'phone';
  if (input.email && emailsOf(client).includes(input.email)) return 'email';

  const street = input.street;
  if (street) {
    for (const property of jobberClientProperties(client.properties)) {
      const propStreet = normalizeStreet(property.address?.street1 || '');
      const propCity = String(property.address?.city || '').toLowerCase().trim();
      if (propStreet && (propStreet === street || propStreet.includes(street) || street.includes(propStreet))) {
        if (!input.city || !propCity || propCity === input.city.toLowerCase()) return 'address';
      }
    }
  }

  const first = (input.firstName || '').toLowerCase();
  const last = (input.lastName || '').toLowerCase();
  if (first && last && last !== 'caller') {
    const name = clientDisplayName(client).toLowerCase();
    if (name.includes(first) && name.includes(last)) return 'name';
  }

  return null;
}

export function pickExistingClient(
  clients: JobberClientNode[],
  input: BookServiceCallInput
): { client: JobberClientNode; matchedBy: 'phone' | 'email' | 'address' | 'name' } | null {
  const phone10 = normalizePhone10(input.phone || '');
  const email = String(input.email || '').trim().toLowerCase();
  const street = normalizeStreet(input.address);
  const city = String(input.city || '').trim();
  const { firstName, lastName } = splitCallerName(input);
  const needle = { phone10: phone10.length === 10 ? phone10 : undefined, email, street, city, firstName, lastName };

  const rank = { phone: 0, email: 1, address: 2, name: 3 } as const;
  let best: { client: JobberClientNode; matchedBy: 'phone' | 'email' | 'address' | 'name' } | null = null;

  for (const client of clients) {
    const matchedBy = clientMatches(client, needle);
    if (!matchedBy) continue;
    if (!best || rank[matchedBy] < rank[best.matchedBy]) {
      best = { client, matchedBy };
    }
  }

  return best;
}

const HONORIFICS = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'mx', 'sr', 'jr', 'sra', 'srta']);

/** Lowercase, accent-free word tokens without honorifics ("Mrs. José Núñez" -> ["jose", "nunez"]). */
export function nameTokens(value: string | null | undefined): string[] {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9']+/)
    .map((t) => t.replace(/'/g, ''))
    .filter((t) => t && !HONORIFICS.has(t));
}

function callerNameText(input: BookServiceCallInput): string {
  const raw = String(input.name || '').trim() || [input.firstName, input.lastName].filter(Boolean).join(' ').trim();
  return /^unknown( caller)?$/i.test(raw) ? '' : raw;
}

/**
 * Address-only match where the caller is not the client (tenant, relative, new owner).
 * Whole-word, accent-insensitive; honorifics ignored. Every caller name word must be in the client name.
 * A caller with no name on an address-only match is flagged too.
 */
export function addressMatchCallerDiffers(
  client: JobberClientNode,
  matchedBy: 'phone' | 'email' | 'address' | 'name' | null | undefined,
  input: BookServiceCallInput
): boolean {
  if (matchedBy !== 'address') return false;
  const caller = nameTokens(callerNameText(input)).filter((t) => t !== 'caller');
  if (!caller.length) return true;
  const clientWords = new Set(nameTokens(clientDisplayName(client)));
  return !caller.every((t) => clientWords.has(t));
}

function callerLabel(input: BookServiceCallInput): { name: string; phone: string } {
  const name = callerNameText(input) || 'Unknown caller';
  const p10 = normalizePhone10(input.phone || '');
  const phone = p10.length === 10 ? `(${p10.slice(0, 3)}) ${p10.slice(3, 6)}-${p10.slice(6)}` : String(input.phone || 'unknown');
  return { name, phone };
}

/** Title suffix, visit instructions, office flag, and email review block when the booking reused another client's property. */
export function callerDiffersDetails(client: JobberClientNode, input: BookServiceCallInput) {
  const { name, phone } = callerLabel(input);
  const clientName = clientDisplayName(client) || 'unknown client';
  const reason = `address matched existing client ${clientName}, caller differs`;
  const instructions = `Caller/contact: ${name}, ${phone} — ${reason}. Call ${name === 'Unknown caller' ? 'the caller' : name} for this visit.`;
  const flag: OfficeFlag = {
    kind: 'address_match_review',
    subject: `Mike booking: ${reason} — ${name}`,
    text: `${instructions}\nAddress: ${[input.address, input.city].filter(Boolean).join(', ')}\nPlease review the client on this job.`,
  };
  const review: AddressMatchReview = { clientName, callerName: name, callerPhone: phone, reason };
  return { titleSuffix: ` — caller ${name} ${phone}`, instructions, flag, review };
}

export function matchingPropertyId(client: JobberClientNode, address?: string | null, city?: string | null): string | null {
  const properties = jobberClientProperties(client.properties);
  const street = normalizeStreet(address);
  if (!street) return properties[0]?.id || null;

  for (const property of properties) {
    const propStreet = normalizeStreet(property.address?.street1 || '');
    if (propStreet && (propStreet === street || propStreet.includes(street) || street.includes(propStreet))) {
      const propCity = String(property.address?.city || '').toLowerCase().trim();
      if (!city || !propCity || propCity === city.toLowerCase()) return property.id;
    }
  }

  return null;
}

function searchTermsFor(input: BookServiceCallInput): string[] {
  const terms: string[] = [];
  const phone10 = normalizePhone10(input.phone || '');
  if (phone10.length === 10) terms.push(phone10.slice(-7));
  if (input.email?.trim()) terms.push(input.email.trim());
  if (input.address?.trim()) terms.push(normalizeStreet(input.address).split(' ').slice(0, 3).join(' '));
  const { firstName, lastName } = splitCallerName(input);
  if (firstName !== 'Unknown' && lastName !== 'Caller') terms.push(`${firstName} ${lastName}`);
  return [...new Set(terms.filter(Boolean))];
}

function blockedResult(
  reason: string,
  spoken: string,
  confirmationRule: string,
  extra: Partial<BookServiceCallResult> = {}
): BookServiceCallResult {
  return {
    booked: false,
    canConfirm: false,
    mayBook: false,
    lookupStatus: 'blocked',
    weekendEmergency: extra.weekendEmergency ?? false,
    bookingBlockReason: reason,
    message: spoken,
    confirmationRule,
    ...extra,
  };
}

function errorResult(message: string, extra: Partial<BookServiceCallResult> = {}): BookServiceCallResult {
  return {
    booked: false,
    canConfirm: false,
    mayBook: false,
    lookupStatus: 'error',
    weekendEmergency: false,
    message:
      "I'm not able to confirm a time on the schedule right now. I'll have the office call you back.",
    confirmationRule: LOOKUP_ERROR_CONFIRMATION_RULE,
    error: message,
    ...extra,
  };
}

export function weekendEmergencyFlag(input: BookServiceCallInput): OfficeFlag {
  const phone = input.phone || 'unknown';
  const name = input.name || `${input.firstName || ''} ${input.lastName || ''}`.trim() || 'Unknown caller';
  const where = [input.address, input.city].filter(Boolean).join(', ');
  return {
    kind: 'weekend_emergency',
    subject: `Mike: weekend emergency — do not book Monday — ${name}`,
    text: [
      'Sarah did NOT book a Monday $200 service call.',
      'Caller needs someone this weekend (emergency / STR / now). Surface for the shop — do not treat this as scheduled.',
      '',
      `Name: ${name}`,
      `Phone: ${phone}`,
      where ? `Address: ${where}` : '',
      input.urgency ? `Urgency: ${input.urgency}` : '',
      input.notes ? `Notes: ${input.notes}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

function visitFromJob(job: any, fallbackStart: string, fallbackEnd: string, techName: string): BookedVisit | null {
  const nodes = job?.visits?.nodes || [];
  const visit = nodes.find((node: any) => node?.startAt) || nodes[0];
  if (!visit?.startAt) return null;

  const assigned = visit.assignedUsers?.nodes || [];
  const technicians = assigned
    .map((user: { name?: { full?: string } }) => user?.name?.full)
    .filter(Boolean);

  return {
    id: visit.id || null,
    jobId: job.id || null,
    startAt: visit.startAt,
    endAt: visit.endAt || fallbackEnd || null,
    date: formatPtDate(new Date(visit.startAt)),
    time: formatVisitTime(visit.startAt, visit.endAt || fallbackEnd || null, false),
    technicians: technicians.length ? technicians : [techName],
    title: job.title || SERVICE_CALL_TITLE,
  };
}

function visitAssigneeIds(job: any): string[] {
  const visit = job?.visits?.nodes?.find((node: any) => node?.startAt) || job?.visits?.nodes?.[0];
  return (visit?.assignedUsers?.nodes || [])
    .map((user: { id?: string }) => user?.id)
    .filter(Boolean);
}

async function findOrCreateClient(
  input: BookServiceCallInput,
  token: string,
  fetchFn: typeof fetch,
  version: string
): Promise<{ client: JobberClientNode; created: boolean; matchedBy?: 'phone' | 'email' | 'address' | 'name' }> {
  const seen = new Map<string, JobberClientNode>();
  let searchQuery = SEARCH_CLIENTS_QUERY;
  for (const term of searchTermsFor(input)) {
    let data: { data?: any };
    try {
      data = await jobberGraphql(token, searchQuery, { searchTerm: term }, fetchFn, version);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (searchQuery === SEARCH_CLIENTS_QUERY && /propert/i.test(message)) {
        searchQuery = SEARCH_CLIENTS_BARE_QUERY;
        data = await jobberGraphql(token, searchQuery, { searchTerm: term }, fetchFn, version);
      } else {
        throw error;
      }
    }
    for (const node of data?.data?.clients?.nodes || []) {
      if (node?.id) seen.set(node.id, node);
    }
  }

  const existing = pickExistingClient([...seen.values()], input);
  if (existing) {
    return { client: existing.client, created: false, matchedBy: existing.matchedBy };
  }

  const { firstName, lastName } = splitCallerName(input);
  const phone = input.phone ? normalizePhone10(input.phone) : '';
  const createData = await jobberGraphql(
    token,
    CLIENT_CREATE,
    {
      input: {
        firstName,
        lastName,
        ...(input.email
          ? { emails: [{ description: 'MAIN', primary: true, address: input.email }] }
          : {}),
        ...(phone.length === 10
          ? { phones: [{ description: 'MAIN', primary: true, number: phone }] }
          : {}),
        ...(input.address
          ? {
              billingAddress: {
                street1: input.address,
                city: input.city || '',
                province: 'CA',
                postalCode: input.zip || input.postalCode || '',
                country: 'US',
              },
            }
          : {}),
      },
    },
    fetchFn,
    version
  );

  const userErrors = createData?.data?.clientCreate?.userErrors || [];
  if (userErrors.length) {
    throw new Error(userErrors[0].message || 'clientCreate failed');
  }

  const created = createData?.data?.clientCreate?.client;
  if (!created?.id) {
    throw new Error('clientCreate returned no client');
  }

  return { client: created, created: true };
}

async function findOrCreateProperty(
  client: JobberClientNode,
  input: BookServiceCallInput,
  token: string,
  fetchFn: typeof fetch,
  version: string
): Promise<string> {
  const existing = matchingPropertyId(client, input.address, input.city);
  if (existing) return existing;

  if (!input.address) {
    throw new Error('Address is required to create a Jobber visit');
  }

  const data = await jobberGraphql(
    token,
    PROPERTY_CREATE,
    {
      clientId: client.id,
      // Jobber API 2025-04-16: PropertyCreateInput is { properties: [{ address }] }.
      input: {
        properties: [
          {
            address: {
              street1: input.address,
              city: input.city || '',
              province: 'CA',
              postalCode: input.zip || input.postalCode || '',
              country: 'US',
            },
          },
        ],
      },
    },
    fetchFn,
    version
  );

  const userErrors = data?.data?.propertyCreate?.userErrors || [];
  if (userErrors.length) {
    throw new Error(userErrors[0].message || 'propertyCreate failed');
  }

  const propertyId = data?.data?.propertyCreate?.properties?.[0]?.id;
  if (!propertyId) {
    throw new Error('propertyCreate returned no property');
  }
  return propertyId;
}

async function correctBookedProperty(
  plan: { propertyId: string; street1: string; city?: string | null; postalCode?: string | null },
  deps: BookServiceCallDeps,
): Promise<{ street1: string }> {
  const resolved = await resolveReceptionistJobberToken(deps.accessToken);
  if (!resolved.ok) throw new Error(resolved.error);
  return updateBookedPropertyAddress(
    {
      propertyId: plan.propertyId,
      street1: plan.street1,
      ...(plan.city ? { city: plan.city } : {}),
      ...(plan.postalCode ? { postalCode: plan.postalCode } : {}),
    },
    { token: resolved.token, fetchImpl: deps.fetchFn },
  );
}

export async function bookServiceCall(
  input: BookServiceCallInput,
  deps: BookServiceCallDeps = {}
): Promise<BookServiceCallResult> {
  const now = deps.now ?? new Date();
  if (!parseServiceStreet(input.address)) {
    const heard = (input.address || '').trim().slice(0, 80);
    return blockedResult(
      'invalid_address',
      heard
        ? `NOT BOOKED. "${heard}" has no house number and street name. Ask the caller for both. Spell the street name back and wait until they confirm it, then call book_job again with the house number and the street. Do not book this address.`
        : 'NOT BOOKED. Ask the caller for the house number and the street name. Spell the street name back and wait until they confirm it, then call book_job again. Do not book without both.',
      'Do not confirm a visit. The address has no house number and street name.',
    );
  }
  const booking = decideSarahBooking(now, input);

  if (!booking.mayBook) {
    if (booking.reason === 'weekend_emergency') {
      await deps.notifyOffice?.(weekendEmergencyFlag(input));
    }
    return blockedResult(booking.reason, booking.spoken, booking.confirmationRule, {
      weekendEmergency: booking.weekendEmergency,
    });
  }

  const resolvedToken = await resolveReceptionistJobberToken(deps.accessToken);
  if (!resolvedToken.ok) {
    return errorResult(resolvedToken.error);
  }
  const token = resolvedToken.token;

  const requestedTitle = input.title || input.serviceType;
  if (requestedTitle && !isSarahServiceCallTitle(requestedTitle)) {
    return blockedResult(
      'forbidden_job_type',
      "I can only book a $200 service call. I won't put a drill, pump, or quote visit on the calendar. I'll have the office call you back.",
      NO_VISIT_CONFIRMATION_RULE
    );
  }

  const hasPreference = Boolean(input.preferredDate || input.preferredTime);
  if (!input.startAt && !hasPreference) {
    return blockedResult(
      'missing_slot',
      "I need a time from the open Jobber slots before I can book. I won't invent one.",
      NO_VISIT_CONFIRMATION_RULE
    );
  }

  // Weekend visits (Oct 18 2026) are bookable only when some tech works weekends
  // (RECEPTIONIST_WEEKEND_TECHS). With nobody on the weekend roster, skip the board read.
  const bookingEnv = deps.env ?? process.env;
  const weekendRoster = weekendTechNames(bookingEnv);
  if (input.startAt && !isWeekdayVisitStart(input.startAt) && weekendRoster !== 'all' && weekendRoster.length === 0) {
    return blockedResult('weekend_visit', WEEKEND_SLOT_NOT_OPEN_SPOKEN, NO_VISIT_CONFIRMATION_RULE);
  }

  // Duplicate-booking guard: same caller already has an upcoming visit on a job
  // created in the last 3 days. Fail open if the lookup itself errors.
  const secondJobOk = /^(true|yes|1)$/i.test(String(input.differentProblem ?? ''));
  if (!secondJobOk && input.phone) {
    try {
      const existing = await lookupUpcomingVisits(input.phone, deps);
      const recent = existing.lookupStatus === 'ok' ? findRecentBooking(existing.visits || [], now) : undefined;
      if (recent && !secondJobOk) {
        const different = isDifferentAddress(input.address, recent.address);
        const corrected = parseServiceStreet(input.address);
        if (different && corrected && recent.propertyId && jobCreatedThisCall(recent.jobCreatedAt, now)) {
          try {
            const plan = {
              propertyId: recent.propertyId,
              street1: corrected.streetLine,
              city: input.city,
              postalCode: input.zip || input.postalCode,
            };
            const updated = await (deps.correctPropertyAddress
              ? deps.correctPropertyAddress(plan)
              : correctBookedProperty(plan, deps));
            return {
              booked: true,
              addressUpdated: true,
              canConfirm: true,
              mayBook: false,
              lookupStatus: 'ok',
              weekendEmergency: false,
              propertyId: recent.propertyId,
              message: `I've updated the service address to ${updated.street1}${input.city ? ` in ${input.city}` : ''}. The visit time stays the same.`,
              confirmationRule: 'Confirm only this corrected street. Do not book a second visit and do not invent a new time.',
            };
          } catch (error) {
            const message = error instanceof Error ? error.message : 'property update failed';
            console.error('[Receptionist] address correction failed:', message);
            return blockedResult(
              'address_update_failed',
              `NOT BOOKED a second visit. The corrected street is ${corrected.streetLine}. Call createCallback once and put that street in the reason.`,
              'Do not confirm a new visit and do not invent a time.',
              { error: message },
            );
          }
        }
        if (!different) {
          const late = arrivalWindowHasPassed(recent, now) || callerSaysTechNotHere(`${input.callerSaid || ''}\n${input.notes || ''}`);
          if (late) {
            return blockedResult('tech_running_late', LATE_TECH_SPOKEN, LATE_TECH_INSTRUCTION, {
              alreadyBooked: true,
              recentBooking: recent,
            });
          }
          return blockedResult('already_booked', alreadyBookedMessage(recent), VISIT_CONFIRMATION_RULE, {
            canConfirm: true,
            alreadyBooked: true,
            recentBooking: recent,
          });
        }
      }
    } catch (error) {
      console.error('[Receptionist] Duplicate-booking guard lookup failed (continuing):', error);
    }
  }

  const slots = await lookupOpenSlots(
    { city: input.city || undefined, address: input.address || undefined, zip: input.zip || input.postalCode || undefined },
    // A picked slot only needs the board up to that slot, not the full 14-day lookahead (Jobber cost).
    input.startAt ? { ...deps, windowEndAt: input.startAt } : deps
  );

  if (slots.lookupStatus === 'error') {
    return errorResult(slots.error || 'Failed to load Jobber open slots', {
      assignedTechName: slots.assignedTechName,
      openSlots: [],
    });
  }

  const location = {
    city: input.city,
    address: input.address,
    zip: input.zip || input.postalCode,
  };
  const spokenAllowed = slots.assignedTechName || allowedTechSpokenName(location);
  const allowlistedIds = slots.allowlistedTechIds?.length
    ? slots.allowlistedTechIds
    : slots.assignedTechId
      ? [slots.assignedTechId]
      : [];
  const requestedStartAt =
    input.startAt || resolveSlotFromPreference(slots.openSlots, input.preferredDate, input.preferredTime);
  // Shop-wide closed day (RECEPTIONIST_CLOSED_DATES, e.g. Thanksgiving): never book it.
  const requestedDate = requestedStartAt ? new Date(requestedStartAt) : null;
  if (
    requestedDate &&
    !Number.isNaN(requestedDate.getTime()) &&
    isShopClosedOn(ptCalendarDate(requestedDate), bookingEnv)
  ) {
    const openOnly = slots.openSlots.filter((slot) => isVisitDayAllowed(slot.startAt, slot.technician, bookingEnv));
    return blockedResult(
      'shop_closed',
      `We're closed that day, so I can't book it. ${shopClosedNote(now, bookingEnv) || ''}`.trim(),
      NO_VISIT_CONFIRMATION_RULE,
      { openSlots: openOnly, assignedTechName: slots.assignedTechName }
    );
  }
  const chosen = slots.openSlots.find((slot) => slotMatchesRequest(slot, requestedStartAt));
  if (chosen && !isAllowlistedTechId(chosen.technicianId, allowlistedIds)) {
    return blockedResult(
      'wrong_tech',
      `I don't have an open slot on ${spokenAllowed}. I won't book anyone else. I'll have the office call you back.`,
      NO_VISIT_CONFIRMATION_RULE,
      {
        openSlots: [],
        assignedTechName: slots.assignedTechName,
        canConfirm: false,
      }
    );
  }

  if (!chosen) {
    return blockedResult(
      'slot_not_open',
      "That time is not an open slot on the Jobber calendar. I can't confirm it. I'll have the office call you back.",
      NO_VISIT_CONFIRMATION_RULE,
      {
        openSlots: slots.openSlots,
        assignedTechName: slots.assignedTechName,
      }
    );
  }

  if (!isVisitDayAllowed(chosen.startAt, chosen.technician, bookingEnv)) {
    return blockedResult(
      'weekend_visit',
      WEEKEND_SLOT_NOT_OPEN_SPOKEN,
      NO_VISIT_CONFIRMATION_RULE,
      {
        openSlots: slots.openSlots.filter((slot) => isVisitDayAllowed(slot.startAt, slot.technician, bookingEnv)),
        assignedTechName: slots.assignedTechName,
      }
    );
  }

  const fetchFn = deps.fetchFn ?? fetch;
  const version =
    deps.graphqlVersion ??
    process.env.JOBBER_GRAPHQL_VERSION?.trim() ??
    DEFAULT_JOBBER_GRAPHQL_VERSION;

  try {
    const { client, created, matchedBy } = await findOrCreateClient(input, token, fetchFn, version);
    const differs = addressMatchCallerDiffers(client, matchedBy, input) ? callerDiffersDetails(client, input) : null;
    const propertyId = await findOrCreateProperty(client, input, token, fetchFn, version);
    const tech = assignShopTech(location);

    const repeatVisit = isRepeatVisitRequest(input);
    const jobTitle = serviceCallJobTitle(repeatVisit) + (differs?.titleSuffix ?? '');
    const area = decideBookingArea({
      address: input.address,
      city: input.city,
      zip: input.zip || input.postalCode,
    });
    // Drive surcharge is the initial service only. Repeat / warranty visits stay at $0.
    const driveLine = !repeatVisit && area.bookable ? area.driveLine : null;
    const driveInstructions =
      [differs?.instructions, driveLine ? area.driveInstructions : null].filter(Boolean).join('\n') || null;
    const jobData = await jobberGraphql(
      token,
      JOB_CREATE,
      {
        input: {
          propertyId,
          title: jobTitle,
          ...(repeatVisit
            ? { instructions: [REPEAT_VISIT_INSTRUCTIONS, differs?.instructions].filter(Boolean).join('\n') }
            : driveInstructions
              ? { instructions: driveInstructions }
              : {}),
          allowReviewRequest: false,
          lineItems: [
            {
              name: SERVICE_CALL_TITLE,
              description: repeatVisit ? REPEAT_VISIT_LINE_DESCRIPTION : 'Service call',
              quantity: 1,
              unitPrice: repeatVisit ? 0 : SERVICE_CALL_PRICE_USD,
              saveToProductsAndServices: false,
            },
            ...(driveLine ? [driveLine] : []),
          ],
          invoicing: {
            invoicingType: 'FIXED_PRICE',
            invoicingSchedule: 'ON_COMPLETION',
          },
          scheduling: {
            createVisits: false,
            notifyTeam: false,
          },
        },
      },
      fetchFn,
      version
    );

    const userErrors = jobData?.data?.jobCreate?.userErrors || [];
    if (userErrors.length) {
      return errorResult(userErrors[0].message || 'jobCreate failed', {
        assignedTechName: chosen.technician,
        clientId: client.id,
        clientCreated: created,
      });
    }

    const createdJob = jobData?.data?.jobCreate?.job;
    let job: any = createdJob;
    if (createdJob?.id) {
      const visitData = await jobberGraphql(
        token,
        VISIT_CREATE,
        {
          jobId: createdJob.id,
          input: {
            visits: [
              {
                title: jobTitle,
                ...(repeatVisit
                  ? { instructions: [REPEAT_VISIT_INSTRUCTIONS, differs?.instructions].filter(Boolean).join('\n') }
                  : driveInstructions
                    ? { instructions: driveInstructions }
                    : {}),
                schedule: buildScheduledItemAttributes({
                  startAt: chosen.startAt,
                  endAt: chosen.endAt,
                  assigneeIds: [chosen.technicianId],
                }),
              },
            ],
          },
        },
        fetchFn,
        version
      );
      const visitErrors = visitData?.data?.visitCreate?.userErrors || [];
      if (visitErrors.length) {
        return errorResult(visitErrors[0].message || 'visitCreate failed', {
          assignedTechName: chosen.technician,
          clientId: client.id,
          clientCreated: created,
        });
      }
      job = { ...createdJob, visits: { nodes: visitData?.data?.visitCreate?.createdVisits || [] } };
    }
    // Check the base title only: the caller-name suffix (e.g. "Dave Crew") must not fail a job that already exists.
    const baseReturnedTitle = differs && job?.title ? String(job.title).replace(differs.titleSuffix, '') : job?.title;
    if (baseReturnedTitle && !isSarahServiceCallTitle(baseReturnedTitle)) {
      return {
        booked: false,
        canConfirm: false,
        mayBook: false,
        lookupStatus: 'error',
        weekendEmergency: false,
        bookingBlockReason: 'forbidden_job_type',
        assignedTechName: chosen.technician,
        clientId: client.id,
        clientCreated: created,
        error: `Jobber returned title ${job.title}`,
        message:
          "I can only book a $200 service call. I'll have the office call you back.",
        confirmationRule: NO_VISIT_CONFIRMATION_RULE,
      };
    }

    const assigneeIds = visitAssigneeIds(job);
    const assignedSomeoneElse =
      assigneeIds.some((id) => !isAllowlistedTechId(id, allowlistedIds)) ||
      (job?.visits?.nodes || []).some((node: any) =>
        (node?.assignedUsers?.nodes || []).some((user: any) => isBlockedAssignee(user))
      );
    if (assignedSomeoneElse || (assigneeIds.length > 0 && !assigneeIds.includes(chosen.technicianId))) {
      return {
        booked: false,
        canConfirm: false,
        mayBook: false,
        lookupStatus: 'error',
        weekendEmergency: false,
        bookingBlockReason: 'wrong_tech',
        assignedTechName: chosen.technician,
        clientId: client.id,
        clientCreated: created,
        error: 'Jobber visit assigned to a non-service tech',
        message: `I won't confirm a visit that isn't on ${spokenAllowed}. I'll have the office call you back.`,
        confirmationRule: NO_VISIT_CONFIRMATION_RULE,
      };
    }

    const visit = visitFromJob(job, chosen.startAt, chosen.endAt, chosen.technician);
    if (!visit) {
      return {
        booked: false,
        canConfirm: false,
        mayBook: true,
        lookupStatus: 'error',
        weekendEmergency: false,
        assignedTechName: chosen.technician,
        clientId: client.id,
        clientCreated: created,
        error: 'jobCreate did not return a visit',
        message:
          "I'm not able to confirm a time on the schedule right now. I'll have the office call you back.",
        confirmationRule: LOOKUP_ERROR_CONFIRMATION_RULE,
      };
    }

    if (differs) {
      try {
        await deps.notifyOffice?.(differs.flag);
      } catch {
        // The job is booked; a failed office email must not undo the confirmation.
      }
    }
    const driveNote = driveLine && area.driveSpoken ? ` ${area.driveSpoken}` : '';
    return {
      booked: true,
      canConfirm: true,
      mayBook: true,
      lookupStatus: 'ok',
      weekendEmergency: false,
      message: `You're scheduled for a ${SERVICE_CALL_TITLE} on ${visit.date}, ${visit.time}. ${visit.technicians.join(' and ')} will handle the visit.${driveNote}`,
      driveSurchargeUsd: driveLine ? area.driveSurchargeUsd : 0,
      driveHours: area.driveHours,
      nearerShop: area.nearerShop,
      county: area.county,
      outOfArea: false,
      confirmationRule:
        'You may confirm only this visit (date, time, technician) from the book response. Do not invent another time.',
      visit,
      assignedTechName: chosen.technician || tech.name,
      clientId: client.id,
      clientCreated: created,
      propertyId,
      ...(differs ? { addressMatchReview: differs.review } : {}),
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return errorResult(message);
  }
}

export async function handleBookServiceCall(
  input: BookServiceCallInput,
  deps: BookServiceCallDeps = {}
): Promise<BookServiceCallResponse> {
  try {
    return { result: await bookServiceCall(input, deps) };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return { result: errorResult(message) };
  }
}

export { WEEKEND_EMERGENCY_SPOKEN };
