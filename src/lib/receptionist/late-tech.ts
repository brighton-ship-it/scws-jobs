/**
 * A caller whose booked arrival window for today has already ended.
 * Mike apologizes, does not repeat the window, does not invent an ETA,
 * and logs an urgent office callback. A phrase alone is not enough, and
 * flagEmergency is never turned into that callback.
 */

import type { ScheduleLookupResult } from './check-schedule.ts';

export const LATE_TECH_HEADING = '## Tech running late (HARD RULE)';

/** Exact phrase the hourly ops job looks for in an urgent Mike callback. */
export const LATE_TECH_ETA_PHRASE = 'tech running late, needs ETA';
export const LATE_TECH_REASON = `URGENT: ${LATE_TECH_ETA_PHRASE}`;

export const LATE_TECH_SPOKEN =
  "I'm sorry, the technician is running late. I don't have an arrival time. I'll have the office call you back with an ETA.";

export const LATE_TECH_INSTRUCTION =
  'Say that the technician is running late and apologize. Do not repeat the arrival window. Do not invent an ETA or a clock time. ' +
  `Call createCallback once. The reason must start with "${LATE_TECH_REASON}".`;

export const MIKE_LATE_TECH_RULE = `${LATE_TECH_HEADING}
Only when checkSchedule or book_job says the caller's booked arrival window for today has already passed (techRunningLate):
- Say the technician is running late and apologize.
- Do not repeat the arrival window.
- Do not guess or invent an ETA.
- Call createCallback once. The reason must start with "${LATE_TECH_REASON}".
Words like "still waiting" or "showed up" are not enough. If the window has not passed, do not use this rule. flagEmergency stays an emergency.`;

/** Same length as a shop arrival window (8–10, 10–12, 1–3, 4–6). */
const WINDOW_MS = 120 * 60_000;

/**
 * Tied to the technician. "Still waiting on a quote" and "he showed up last
 * month" do not match. This phrase never turns on late-tech handling by itself.
 */
const NOT_HERE =
  /\b(?:(?:tech|technician|he|she|they|guy)\s+(?:has not arrived|hasnt arrived|never arrived|has not shown|hasnt shown|did not show|didnt show|never showed|has not come|hasnt come)|has not arrived|hasnt arrived|never arrived|where is (?:the |my |our )?(?:tech|technician))\b/;

export function callerSaysTechNotHere(text: string | null | undefined): boolean {
  const t = String(text || '').toLowerCase().replace(/['’]/g, '');
  return NOT_HERE.test(t);
}

function windowEndMs(visit: { startAt: string; endAt?: string | null; allDay?: boolean }): number | null {
  if (visit.allDay) return null;
  if (visit.endAt) {
    const end = Date.parse(visit.endAt);
    return Number.isFinite(end) ? end : null;
  }
  const start = Date.parse(visit.startAt);
  return Number.isFinite(start) ? start + WINDOW_MS : null;
}

/** True once the arrival window's end is in the past. An all-day visit is not this. */
export function arrivalWindowHasPassed(
  visit: { startAt: string; endAt?: string | null; allDay?: boolean },
  now: Date,
): boolean {
  const end = windowEndMs(visit);
  return end != null && now.getTime() > end;
}

function ptDay(date: Date): string {
  return date.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
}

/** An incomplete visit scheduled today whose arrival window has already ended, and no later incomplete window still open today. A finished visit is not late. */
export function bookedWindowPassedToday(
  visits: Array<{ startAt: string; endAt?: string | null; allDay?: boolean; completed?: boolean }>,
  now: Date,
): boolean {
  const today = ptDay(now);
  const todays = visits.filter((visit) => {
    if (visit.completed) return false;
    const start = Date.parse(visit.startAt);
    return Number.isFinite(start) && ptDay(new Date(start)) === today;
  });
  if (!todays.length) return false;
  const passed = todays.filter((visit) => arrivalWindowHasPassed(visit, now));
  const stillAhead = todays.filter((visit) => !arrivalWindowHasPassed(visit, now));
  return passed.length > 0 && stillAhead.length === 0;
}

export function applyLateArrival<T extends ScheduleLookupResult>(
  result: T,
  now: Date,
  _callerText = '',
): T {
  if (result.lookupStatus !== 'ok' || !result.hasAppointments || !result.visits?.length) return result;
  if (!bookedWindowPassedToday(result.visits, now)) return result;
  return {
    ...result,
    canConfirm: false,
    techRunningLate: true,
    sayExactly: LATE_TECH_SPOKEN,
    nextTool: 'createCallback',
    instruction: LATE_TECH_INSTRUCTION,
    message: LATE_TECH_SPOKEN,
    bookingMessage: LATE_TECH_INSTRUCTION,
    confirmationRule: LATE_TECH_INSTRUCTION,
    bookingBlockReason: 'tech_running_late',
  };
}

/** Brian owns pump and service. Damian owns new drilling, deepening, abandonment, test holes, and pilot holes. */
export const ETA_OWNER_BRIAN = { name: 'Brian Schroeder', email: 'bschroeder@scwellservice.com' } as const;
export const ETA_OWNER_DAMIAN = { name: 'Damian Famania', email: 'damian@scwellservice.com' } as const;

const DRILL_RIG_ASIDE = /\b(?:with|using|w\/)\s+(?:the\s+|a\s+)?drill\s*rig\b/gi;
const NEW_DRILLING = /\b(?:well\s+drill\w*|drill\w*(?:\s+\S+){0,5}\s+well|new\s+drill\w*|air[-\s]?rotary|mud[-\s]?rotary)\b/i;
const DEEPEN = /\bdeepen\w*\b/i;
const DEEPEN_THE_WELL = /\bdeepen\w*\s+(?:the\s+|an?\s+|existing\s+)?well\b/i;
const DEEPEN_THE_PUMP = /\bdeepen\w*\s+(?:the\s+)?pump(?:\s+setting)?\b/i;
const ABANDON_WELL = /\b(?:abandon\w*|well\s+destruction)\b/i;
const TEST_OR_PILOT_HOLE = /\b(?:test|pilot)\s+holes?\b/i;
const PUMP_WIRE_PIPE = /\b(?:pumps?|piping|pipes?|wiring|wires?|electrical)\b/i;
const CERT_OR_WCR = /\b(?:well\s+certif\w*|certif\w*(?:\s+\S+){0,4}\s+well|wcr|well\s+completion\s+report)\b/i;

/**
 * Damian for a new drill, deepening, abandonment, a test hole, or a pilot hole.
 * Pump, wiring, or piping on a new well, and a well certification or WCR
 * request, stay with Brian.
 */
export function mikeCallIsDamianWork(workText: string | null | undefined): boolean {
  const t = (workText ?? '').replace(DRILL_RIG_ASIDE, ' ');
  const newDrilling = NEW_DRILLING.test(t);
  const abandon = ABANDON_WELL.test(t);
  const deepenWell = DEEPEN.test(t) && (DEEPEN_THE_WELL.test(t) || !DEEPEN_THE_PUMP.test(t));
  if (newDrilling || abandon || deepenWell || TEST_OR_PILOT_HOLE.test(t)) return true;
  if (CERT_OR_WCR.test(t) || PUMP_WIRE_PIPE.test(t)) return false;
  return /\bnew\s+well\b/i.test(t);
}

export function etaCallbackOwner(workText: string | null | undefined): { name: string; email: string } {
  return mikeCallIsDamianWork(workText) ? ETA_OWNER_DAMIAN : ETA_OWNER_BRIAN;
}

/** Every Mike end-of-call task. Pump and service go to Brian. Drilling goes to Damian. Never Travis. */
export function taskAssigneeEmail(input: { workText?: string | null }): string {
  const email = etaCallbackOwner(input.workText).email;
  if (email.toLowerCase() === 'travis@scwellservice.com') {
    throw new Error('Mike call tasks must not be assigned to Travis');
  }
  return email;
}

/**
 * Log-only app task for a Mike call (the ETA task and the ordinary end-of-call
 * task). Email match, then name match. If neither user exists, the task stays
 * unassigned and the title names Brian or Damian. This is not the follow-up.
 * The follow-up is the Mike callback alert email. An hourly ops job turns that
 * email into a Jobber task for Brian Schroeder or Damian Famania.
 */
export function mikeCallTaskPlan(input: {
  owner: { name: string; email: string };
  customerLabel: string;
  userIdByEmail: string | null;
  userIdByName: string | null;
  late: boolean;
  urgent?: boolean;
}): { assignedTo: string | null; title: string; forWhom: string } {
  const assignedTo = input.userIdByEmail || input.userIdByName || null;
  const base = input.late
    ? `URGENT ETA: ${input.customerLabel}`
    : input.urgent
      ? `⚠️ URGENT: Call back ${input.customerLabel}`
      : `📞 Follow up: ${input.customerLabel}`;
  if (assignedTo) {
    return { assignedTo, title: base, forWhom: input.owner.name };
  }
  const forWhom = `${input.owner.name} (no app user yet; do not assign to Travis)`;
  return { assignedTo: null, title: `For ${input.owner.name} (no app user yet): ${base}`, forWhom };
}

/** Late-tech title. Same assignee rules as every other Mike call task. */
export function etaTaskPlan(input: {
  owner: { name: string; email: string };
  customerLabel: string;
  userIdByEmail: string | null;
  userIdByName: string | null;
}): { assignedTo: string | null; title: string; forWhom: string } {
  return mikeCallTaskPlan({ ...input, late: true });
}

/** Office callback reason. Does not name a clock time and does not set an emergency flag. */
export function withLateTechCallback(params: Record<string, unknown>, workText?: string | null): Record<string, unknown> {
  const owner = etaCallbackOwner(workText);
  const current = [params.reason, params.notes, params.message, params.details, params.description]
    .filter((value) => typeof value === 'string' && value.trim())
    .map((value) => String(value).trim())
    .join('. ');
  const ownerKey = owner.email === ETA_OWNER_DAMIAN.email ? 'damian' : 'brian';
  const reason = /tech running late/i.test(current)
    ? current
    : `${LATE_TECH_REASON}. eta_owner: ${ownerKey}. ${current}`.replace(/\s+/g, ' ').trim();
  return { ...params, reason, etaOwnerEmail: owner.email, etaOwnerName: owner.name };
}

export function isLateTechReason(reason: string | null | undefined): boolean {
  return /tech running late/i.test(String(reason || ''));
}

/**
 * A late-tech ETA uses the same urgent callback email as any other urgent
 * callback. The reason includes "tech running late, needs ETA" so the hourly
 * ops job can turn that email into the Jobber task.
 */
export function lateTechCallbackAlert(input: {
  late: boolean;
  issue: string;
  callback: boolean;
}): { urgent: boolean; issue: string; callback: boolean } {
  if (!input.late) return { urgent: false, issue: input.issue, callback: input.callback };
  const issue = input.issue.includes(LATE_TECH_ETA_PHRASE)
    ? input.issue
    : [LATE_TECH_REASON, input.issue].filter((part) => part.trim()).join('. ');
  return { urgent: true, issue, callback: true };
}
