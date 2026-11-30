/**
 * Jobber task for a Mike callback that still needs a person.
 *
 * Pump and service work, including a pump, wiring, or piping install on a
 * new well, a well certification, and a WCR request, goes to Brian Schroeder.
 * New drilling, deepening, and abandoning a well go to Damian Famania.
 * Travis and Doug Pollack are never assigned.
 *
 * Business days 7:00 AM–5:00 PM Pacific use the current time. Anything else
 * waits until 8:00 AM on the next business morning. emailAssignments stays
 * off inside taskCreate. This module does not text anyone. A failed write
 * returns an error and leaves the app task and the office email alone.
 */
import { jobberGraphql } from '../jobber/client.ts';
import { createTask, type CreateTaskInput, type CreateTaskResult } from '../jobber/mcp-task-create.ts';
import { listUsers } from '../jobber/mcp-client-writes.ts';
import type { JobberDeps } from '../jobber/quotes.ts';
import { BLOCKED_USER_IDS } from './tech-assignment.ts';
import { etaCallbackOwner } from './late-tech.ts';
import { formatPhoneDisplay } from './office-callback.ts';

export const JOBBER_CALLBACK_TASK_MARKER = 'jobber_callback_task:';
const SHOP = 'America/Los_Angeles';
const TASK_MINUTES = 30;
const OPEN_MINUTES = 7 * 60;
const CLOSE_MINUTES = 17 * 60;
const NEXT_OPEN = 8 * 60;

export type CallbackUser = { id: string; name: string | null; email: string | null };

export type JobberCallbackInput = {
  vapiCallId: string;
  phone: string;
  name: string;
  city: string;
  reason: string;
  summary: string;
  workText: string;
  emergency: boolean;
  lateTech: boolean;
  needsFollowUp: boolean;
  booked: boolean;
  testCall: boolean;
  now: Date;
  clientId: string | null;
  propertyId: string | null;
  notes: string | null;
};

export type JobberCallbackPlan = {
  action: 'create';
  title: string;
  instructions: string;
  startAt: string;
  endAt: string;
  owner: { name: string; email: string };
  clientId: string | null;
  propertyId: string | null;
};

export type JobberCallbackSkip = {
  action: 'skip';
  reason: 'test_call' | 'duplicate' | 'booked_only' | 'no_follow_up';
};

export function notesHaveCallbackTask(notes: string | null | undefined): boolean {
  return (notes || '').includes(JOBBER_CALLBACK_TASK_MARKER);
}

export function notesWithCallbackTask(notes: string | null | undefined, taskId: string): string {
  const marker = `${JOBBER_CALLBACK_TASK_MARKER}${taskId}`;
  const current = (notes || '').trim();
  if (current.includes(JOBBER_CALLBACK_TASK_MARKER)) return current;
  return current ? `${current}\n${marker}` : marker;
}

export function callbackTaskTitle(input: {
  name: string;
  city: string;
  reason: string;
  urgent: boolean;
}): string {
  const name = oneLine(input.name) || 'Caller';
  const city = oneLine(input.city);
  const reason = oneLine(input.reason) || 'callback';
  const body = ['Callback', name, city, reason].filter(Boolean).join(' \u2014 ');
  return input.urgent ? `URGENT ${body}` : body;
}

export function callbackTaskInstructions(input: { phone: string; summary: string; vapiCallId: string }): string {
  const phone = formatPhoneDisplay(input.phone) || input.phone || 'Unknown';
  const summary = (input.summary || '').trim() || 'No summary';
  return [`Phone: ${phone}`, `Summary: ${summary}`, `Vapi call: ${input.vapiCallId}`].join('\n');
}

/** Wall times with no zone. createTask reads them as America/Los_Angeles. */
export function callbackTaskSchedule(now: Date): { startAt: string; endAt: string } {
  const parts = pacificParts(now);
  const minutes = parts.hour * 60 + parts.minute;
  const weekend = parts.weekday === 0 || parts.weekday === 6;
  const open = !weekend && minutes >= OPEN_MINUTES && minutes < CLOSE_MINUTES;
  if (open) {
    const start = stamp(parts.date, parts.hour, parts.minute, parts.second);
    return { startAt: start, endAt: addMinutes(start, TASK_MINUTES) };
  }
  let date = parts.date;
  if (weekend || minutes >= CLOSE_MINUTES) date = nextWeekday(addDays(date, 1));
  else date = nextWeekday(date);
  const start = stamp(date, Math.floor(NEXT_OPEN / 60), NEXT_OPEN % 60, 0);
  return { startAt: start, endAt: addMinutes(start, TASK_MINUTES) };
}

export function planJobberCallback(input: JobberCallbackInput): JobberCallbackPlan | JobberCallbackSkip {
  if (input.testCall || isMikeTestLine(input.phone)) return { action: 'skip', reason: 'test_call' };
  if (!input.vapiCallId || notesHaveCallbackTask(input.notes)) return { action: 'skip', reason: 'duplicate' };
  if (!input.needsFollowUp) {
    return { action: 'skip', reason: input.booked ? 'booked_only' : 'no_follow_up' };
  }
  const urgent = input.emergency || input.lateTech;
  const schedule = callbackTaskSchedule(input.now);
  return {
    action: 'create',
    title: callbackTaskTitle({
      name: input.name,
      city: input.city,
      reason: input.reason,
      urgent,
    }),
    instructions: callbackTaskInstructions({
      phone: input.phone,
      summary: input.summary,
      vapiCallId: input.vapiCallId,
    }),
    startAt: schedule.startAt,
    endAt: schedule.endAt,
    owner: etaCallbackOwner(input.workText),
    clientId: input.clientId,
    propertyId: input.propertyId,
  };
}

export function isBlockedCallbackAssignee(user: CallbackUser): boolean {
  const email = (user.email || '').trim().toLowerCase();
  const name = (user.name || '').trim().toLowerCase();
  if (email === 'travis@scwellservice.com') return true;
  if (BLOCKED_USER_IDS.has(user.id)) return true;
  return (
    name === 'travis' ||
    name === 'travis sego' ||
    name === 'travis c sego' ||
    name === 'doug' ||
    name === 'doug pollack' ||
    name === 'douglas pollack'
  );
}

/** Email match, then exact name. Never Travis or Doug Pollack. */
export function pickCallbackAssignee(
  users: CallbackUser[],
  owner: { name: string; email: string },
): { id: string; name: string } | { error: string } {
  const email = owner.email.trim().toLowerCase();
  const name = owner.name.trim().toLowerCase();
  const chosen =
    users.find((user) => (user.email || '').trim().toLowerCase() === email) ||
    users.find((user) => (user.name || '').trim().toLowerCase() === name);
  if (!chosen) return { error: `No Jobber user for ${owner.name} (${owner.email})` };
  if (isBlockedCallbackAssignee(chosen)) {
    return { error: `Refusing to assign ${chosen.name || chosen.email || chosen.id}` };
  }
  return { id: chosen.id, name: chosen.name || owner.name };
}

type CallerNode = {
  id?: string | null;
  phones?: Array<{ number?: string | null }> | null;
  properties?: unknown;
};

/** One client whose phone matches. One property, or the property whose street matches. */
export function matchCallerJobberLink(
  clients: CallerNode[],
  phone: string,
  address = '',
): { clientId: string | null; propertyId: string | null } {
  const want = last10(phone);
  const hits = (clients || []).filter((client) => {
    if (!client?.id) return false;
    return (client.phones || []).some((entry) => last10(entry?.number) === want);
  });
  if (hits.length !== 1 || !want) return { clientId: null, propertyId: null };
  const properties = propertyNodes(hits[0].properties);
  if (properties.length === 1) return { clientId: hits[0].id || null, propertyId: properties[0].id };
  const street = oneLine(address).toLowerCase();
  const matched = street
    ? properties.filter((property) => oneLine(property.street).toLowerCase() && street.includes(oneLine(property.street).toLowerCase()))
    : [];
  return {
    clientId: hits[0].id || null,
    propertyId: matched.length === 1 ? matched[0].id : null,
  };
}

export function jobberIdsFromMessages(messages: unknown[] | null | undefined): {
  clientId: string | null;
  propertyId: string | null;
} {
  let clientId: string | null = null;
  let propertyId: string | null = null;
  for (const message of messages || []) {
    const record = asRecord(message);
    if (!record || (record.role !== 'tool_call_result' && record.role !== 'tool')) continue;
    let result = asRecord(parseJson(record.result ?? record.content));
    if (result && asRecord(result.result)) result = asRecord(result.result);
    if (!result) continue;
    if (!clientId && typeof result.clientId === 'string' && result.clientId.trim()) clientId = result.clientId.trim();
    if (!propertyId && typeof result.propertyId === 'string' && result.propertyId.trim()) propertyId = result.propertyId.trim();
  }
  return { clientId, propertyId };
}

const CALLER_LINK_QUERY = `
  query MikeCallbackClient($searchTerm: String!) {
    clients(searchTerm: $searchTerm, first: 5) {
      nodes {
        id
        phones { number }
        properties { id address { street1 city } }
      }
    }
  }
`;

export async function searchCallerJobberLink(
  phone: string,
  address: string,
  deps?: JobberDeps,
): Promise<{ clientId: string | null; propertyId: string | null }> {
  const term = last10(phone).slice(-7);
  if (term.length < 7) return { clientId: null, propertyId: null };
  const result = await jobberGraphql(CALLER_LINK_QUERY, { searchTerm: term }, { token: deps?.token, fetchImpl: deps?.fetchImpl, env: deps?.env });
  if (result.errors?.length) return { clientId: null, propertyId: null };
  const nodes = (result.data?.clients?.nodes || []) as CallerNode[];
  return matchCallerJobberLink(nodes, phone, address);
}

export type JobberCallbackDeps = {
  listUsers?: typeof listUsers;
  createTask?: typeof createTask;
  findLink?: () => Promise<{ clientId: string | null; propertyId: string | null }>;
  jobberDeps?: JobberDeps;
};

export type JobberCallbackResult =
  | { status: 'skipped'; reason: JobberCallbackSkip['reason']; notes: null }
  | { status: 'created'; taskId: string; notes: string }
  | { status: 'failed'; error: string; notes: null };

export async function runJobberCallback(
  input: JobberCallbackInput,
  deps: JobberCallbackDeps = {},
): Promise<JobberCallbackResult> {
  const planned = planJobberCallback(input);
  if (planned.action === 'skip') return { status: 'skipped', reason: planned.reason, notes: null };
  let clientId = planned.clientId;
  let propertyId = planned.propertyId;
  if (!clientId && deps.findLink) {
    try {
      const found = await deps.findLink();
      clientId = found.clientId;
      propertyId = propertyId || found.propertyId;
    } catch (error) {
      console.error('[Receptionist] Jobber client link skipped:', error instanceof Error ? error.message : error);
    }
  }
  try {
    const listed = await (deps.listUsers ?? listUsers)(null, deps.jobberDeps);
    const assignee = pickCallbackAssignee(listed.users, planned.owner);
    if ('error' in assignee) return { status: 'failed', error: assignee.error, notes: null };
    const taskInput: CreateTaskInput = {
      title: planned.title,
      instructions: planned.instructions,
      assigneeIds: [assignee.id],
      clientId,
      propertyId,
      startAt: planned.startAt,
      endAt: planned.endAt,
      dryRun: false,
    };
    const created = await (deps.createTask ?? createTask)(taskInput, deps.jobberDeps);
    return resultFromCreate(created, input.notes);
  } catch (error) {
    return { status: 'failed', error: error instanceof Error ? error.message : String(error), notes: null };
  }
}

function resultFromCreate(created: CreateTaskResult, notes: string | null): JobberCallbackResult {
  if (created.status === 'created') {
    return { status: 'created', taskId: created.id, notes: notesWithCallbackTask(notes, created.id) };
  }
  if (created.status === 'failed') {
    const message = created.userErrors.map((error) => error.message).join('; ') || 'taskCreate failed';
    return { status: 'failed', error: message, notes: null };
  }
  return { status: 'failed', error: 'taskCreate did not run', notes: null };
}

function isMikeTestLine(phone: string): boolean {
  return last10(phone) === '7608237963';
}

function oneLine(value: string | null | undefined): string {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 90);
}

function last10(value: unknown): string {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function propertyNodes(properties: unknown): Array<{ id: string; street: string }> {
  const list = Array.isArray(properties)
    ? properties
    : asRecord(properties) && Array.isArray(asRecord(properties)?.nodes)
      ? (asRecord(properties)?.nodes as unknown[])
      : [];
  const out: Array<{ id: string; street: string }> = [];
  for (const item of list) {
    const record = asRecord(item);
    const id = typeof record?.id === 'string' ? record.id.trim() : '';
    if (!id) continue;
    const address = asRecord(record?.address);
    out.push({ id, street: typeof address?.street1 === 'string' ? address.street1 : '' });
  }
  return out;
}

function pacificParts(now: Date): { date: string; hour: number; minute: number; second: number; weekday: number } {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: SHOP,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    weekday: 'short',
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((part) => [part.type, part.value]));
  let hour = Number(parts.hour || '0');
  if (hour === 24) hour = 0;
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday || '');
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    hour,
    minute: Number(parts.minute || '0'),
    second: Number(parts.second || '0'),
    weekday: weekday < 0 ? 0 : weekday,
  };
}

function stamp(date: string, hour: number, minute: number, second: number): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date}T${pad(hour)}:${pad(minute)}:${pad(second)}`;
}

function addDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map((part) => Number(part));
  const next = new Date(Date.UTC(year, month - 1, day + days));
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`;
}

function nextWeekday(date: string): string {
  let cursor = date;
  for (let i = 0; i < 7; i += 1) {
    const [year, month, day] = cursor.split('-').map((part) => Number(part));
    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    if (weekday !== 0 && weekday !== 6) return cursor;
    cursor = addDays(cursor, 1);
  }
  return cursor;
}

function addMinutes(start: string, minutes: number): string {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(start);
  if (!match) return start;
  const [, date, hour, minute, second] = match;
  const utc = new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), Number(hour), Number(minute), Number(second)));
  utc.setUTCMinutes(utc.getUTCMinutes() + minutes);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${utc.getUTCFullYear()}-${pad(utc.getUTCMonth() + 1)}-${pad(utc.getUTCDate())}T${pad(utc.getUTCHours())}:${pad(utc.getUTCMinutes())}:${pad(utc.getUTCSeconds())}`;
}
