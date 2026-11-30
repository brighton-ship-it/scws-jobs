/**
 * A caller whose arrival window has already ended, or who says the tech
 * has not shown up. Mike apologizes, does not repeat the window, does not
 * invent an ETA, and logs an urgent office callback.
 */

import type { ScheduleLookupResult, ScheduleVisit } from './check-schedule.ts';

export const LATE_TECH_HEADING = '## Tech running late (HARD RULE)';

export const LATE_TECH_REASON = 'URGENT: tech running late, office needs to give an ETA';

export const LATE_TECH_SPOKEN =
  "I'm sorry, the technician is running late. I don't have an arrival time. I'll have the office call you back with an ETA.";

export const LATE_TECH_INSTRUCTION =
  'Say that the technician is running late and apologize. Do not repeat the arrival window. Do not invent an ETA or a clock time. ' +
  `Call createCallback once. The reason must start with "${LATE_TECH_REASON}".`;

export const MIKE_LATE_TECH_RULE = `${LATE_TECH_HEADING}
When checkSchedule says the arrival window has already passed, or the caller says the technician has not arrived or has not shown up:
- Say the technician is running late and apologize.
- Do not repeat the arrival window.
- Do not guess or invent an ETA.
- Call createCallback once. The reason must start with "${LATE_TECH_REASON}".`;

/** Same length as a shop arrival window (8–10, 10–12, 1–3, 4–6). */
const WINDOW_MS = 120 * 60_000;

const NOT_HERE =
  /\b(?:has not arrived|hasnt arrived|not arrived|never arrived|has not shown|hasnt shown|not shown|never showed|showed up|did not show|didnt show|no one (?:showed|came|is here)|nobody (?:showed|came|is here)|still waiting|not here yet|still not here|where is (?:the |my |our )?(?:tech|technician|guy)|running late|has not come|hasnt come|has not made it|hasnt made it)\b/;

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

function windowStillOpen(visit: ScheduleVisit, now: Date): boolean {
  if (visit.allDay) return true;
  const end = windowEndMs(visit);
  return end != null && now.getTime() <= end;
}

export function applyLateArrival<T extends ScheduleLookupResult>(
  result: T,
  now: Date,
  callerText = '',
): T {
  if (result.lookupStatus !== 'ok' || !result.hasAppointments || !result.visits?.length) return result;
  const said = callerSaysTechNotHere(callerText);
  const stillOpen = result.visits.some((visit) => windowStillOpen(visit, now));
  const passed = result.visits.some((visit) => arrivalWindowHasPassed(visit, now));
  if (!said && (stillOpen || !passed)) return result;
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

/** Office callback reason. Does not turn the row into an emergency and does not name a clock time. */
export function withLateTechCallback(params: Record<string, unknown>): Record<string, unknown> {
  const current = [params.reason, params.notes, params.message, params.details, params.description]
    .filter((value) => typeof value === 'string' && value.trim())
    .map((value) => String(value).trim())
    .join('. ');
  const reason = /tech running late/i.test(current) ? current : `${LATE_TECH_REASON}${current ? `. ${current}` : ''}`;
  return { ...params, lateTech: true, reason };
}

export function isLateTechReason(reason: string | null | undefined): boolean {
  return /tech running late/i.test(String(reason || ''));
}
