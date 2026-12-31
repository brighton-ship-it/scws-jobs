/**
 * When a Mike call may get the "Looks like we got cut off" text.
 *
 * The cut-off SMS is only for a genuine mid-call drop or abandon (early hang-up,
 * dead air, silence timeout). A normal Mike ending, a completed callback,
 * emergency, or booking, and a caller who already texted are not cut-offs.
 *
 * Does not send anything. MIKE_CALLBACKS_ENABLED is not read here.
 */
import { digits10 } from '../ads/call-dashboard.ts';

function callerTurns(transcript: string | null | undefined): number {
  return (transcript || '').split('\n').filter((line) => /^\s*(user|customer):/i.test(line)).length;
}

export const CUTOFF_DROP_MAX_SECONDS = 45;
export const INBOUND_SMS_BEFORE_MS = 24 * 3600_000;
export const INBOUND_SMS_AFTER_MS = 6 * 3600_000;

export type CallOutcomeKind = 'booked' | 'emergency' | 'callback' | 'none' | string;

export interface CutoffCall {
  phone: string | null;
  at: string;
  trigger: string;
  endedReason?: string | null;
  callOutcome?: CallOutcomeKind | null;
  durationSec?: number | null;
  transcript?: string | null;
  vapiCallId?: string | null;
  summary?: string | null;
}

export interface OfficeOutcomeRow {
  vapiCallId: string | null;
  phone: string | null;
  at: string;
  serviceType: string | null;
}

export interface InboundSmsRow {
  phone: string | null;
  at: string;
}

const DROP_ENDED = /^(customer-ended-call|customer-did-not-answer|customer-busy|silence-timed-out|twilio-failed-to-connect-call|vonage-failed-to-connect-call|call\.in-progress\.error|pipeline-error)/i;

/** Mike (the assistant) hung up after a finished conversation. */
export function isMissingCutoffColumn(
  error: { message?: string | null; code?: string | number | null; details?: string | null; hint?: string | null } | null | undefined,
): boolean {
  if (!error) return false;
  const text = [error.message, error.details, error.hint].filter((part) => !!part).join(' ');
  if (!/ended_reason|call_outcome/i.test(text)) return false;
  const code = String(error.code ?? '');
  return code === '42703' || code === 'PGRST204' || /does not exist|schema cache|could not find/i.test(text);
}

export function vapiEndedReason(body: unknown): string | null {
  const root = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const message = root.message && typeof root.message === 'object' ? root.message as Record<string, unknown> : {};
  const call = (message.call && typeof message.call === 'object' ? message.call : root.call) as Record<string, unknown> | undefined;
  for (const value of [message.endedReason, call?.endedReason, root.endedReason]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

export function isAssistantEnded(reason: string | null | undefined): boolean {
  const value = String(reason || '').trim().toLowerCase();
  return value === 'assistant-ended-call' || value.startsWith('assistant-ended-call');
}

export function isDropEnded(reason: string | null | undefined): boolean {
  return DROP_ENDED.test(String(reason || '').trim());
}

export function lastTranscriptSpeaker(transcript: string | null | undefined): 'user' | 'assistant' | null {
  const lines = String(transcript || '').split('\n').map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^(user|customer):/i.test(lines[i])) return 'user';
    if (/^(ai|assistant|bot|mike):/i.test(lines[i])) return 'assistant';
  }
  return null;
}

const PLACEHOLDER_NAME =
  /^(unknown(\s+caller)?|caller|anonymous|anon|no\s*name|n\/?a|none|null|undefined|not\s+provided)$/i;

export function usableCallerName(name: string | null | undefined): string | null {
  const value = String(name || '').trim();
  if (!value) return null;
  if (/^caller:/i.test(value)) return null;
  if (/^texter:/i.test(value)) return null;
  if (PLACEHOLDER_NAME.test(value)) return null;
  if (/^\(?\d{3}\)?/.test(value) && /\d{3}.*\d{4}/.test(value)) return null;
  return value;
}

/** Phone forms receptionist_calls may store: 10-digit, 1+10, or +1+10. */
export function receptionistPhoneForms(phone: string | null | undefined): string[] {
  const ten = digits10(phone);
  if (!ten) return [];
  return [ten, `1${ten}`, `+1${ten}`];
}

export const NAME_LOOKUP_WINDOW_MS = 72 * 3600_000;

export function omitCutoffColumns(patch: Record<string, unknown>): Record<string, unknown> {
  const { ended_reason: _ended, call_outcome: _outcome, ...rest } = patch;
  return rest;
}

function sameCall(call: CutoffCall, row: OfficeOutcomeRow): boolean {
  if (call.vapiCallId && row.vapiCallId && call.vapiCallId === row.vapiCallId) return true;
  const phone = digits10(call.phone);
  const at = Date.parse(call.at);
  const rt = Date.parse(row.at);
  return !!phone && digits10(row.phone) === phone && Number.isFinite(at) && Number.isFinite(rt) && rt >= at - 2 * 60_000;
}

/** Callback or emergency logged for this Mike call. */
export function officeOutcomeForCall(call: CutoffCall, rows: OfficeOutcomeRow[]): 'callback' | 'emergency' | null {
  let found: 'callback' | 'emergency' | null = null;
  for (const row of rows) {
    if (!sameCall(call, row)) continue;
    const type = String(row.serviceType || '').trim();
    if (/^emergency$/i.test(type)) return 'emergency';
    if (/^callback$/i.test(type)) found = 'callback';
  }
  return found;
}

export function completedCallOutcome(outcome: CallOutcomeKind | null | undefined): boolean {
  const value = String(outcome || '').trim().toLowerCase();
  return value === 'booked' || value === 'callback' || value === 'emergency';
}

/** Caller already texted around this call (before it, or after it and before we would follow up). */
export function callerAlreadyTexted(
  call: { phone: string | null; at: string },
  inbound: InboundSmsRow[],
  nowMs = Date.now(),
): boolean {
  const phone = digits10(call.phone);
  const at = Date.parse(call.at);
  if (!phone || !Number.isFinite(at)) return false;
  return inbound.some((row) => {
    if (digits10(row.phone) !== phone) return false;
    const t = Date.parse(row.at);
    if (!Number.isFinite(t)) return false;
    return t >= at - INBOUND_SMS_BEFORE_MS && t <= Math.max(nowMs, at) + INBOUND_SMS_AFTER_MS;
  });
}

/**
 * True when this Mike connection looks like a mid-call drop or abandon,
 * not a finished conversation.
 */
export function looksLikeGenuineDrop(call: CutoffCall): boolean {
  if (isAssistantEnded(call.endedReason)) return false;
  const duration = Number(call.durationSec);
  const turns = callerTurns(call.transcript);
  const last = lastTranscriptSpeaker(call.transcript);
  const hasDuration = Number.isFinite(duration) && duration > 0;

  // Greeting hang-up or a few seconds on the line is still a drop.
  if (hasDuration && duration < 20) return true;
  if (turns === 0 && (!hasDuration || duration < CUTOFF_DROP_MAX_SECONDS)) return true;

  // Mike spoke last after the greeting: finished conversation, including pre-migration
  // rows that have no ended_reason and only one caller turn.
  if (last === 'assistant') return false;

  // Dead air / abandon: the caller spoke last on a short or one-turn call.
  if (last === 'user' && (turns <= 1 || !hasDuration || duration < 60)) return true;

  if (isDropEnded(call.endedReason) && last !== 'assistant' && (!hasDuration || duration < CUTOFF_DROP_MAX_SECONDS || turns <= 1)) {
    return true;
  }
  if (!call.endedReason && (!hasDuration || duration <= 0) && turns === 0) return true;
  return false;
}

export type CutoffSkipReason =
  | 'clean_ending'
  | 'callback'
  | 'emergency'
  | 'booked'
  | 'already_texted'
  | 'finished_conversation';

/**
 * Why a Mike cut-off text must not go out, or null when the call still looks
 * like a genuine drop. Ring hang-ups and voicemail are not decided here.
 */
export function cutoffSkipReason(
  call: CutoffCall,
  input: {
    bookings?: OfficeOutcomeRow[];
    inboundSms?: InboundSmsRow[];
    nowMs?: number;
    booked?: boolean;
  } = {},
): CutoffSkipReason | null {
  if (call.trigger !== 'mike_hangup' && call.trigger !== 'mike_unfinished') return null;
  if (input.booked) return 'booked';
  if (completedCallOutcome(call.callOutcome)) {
    const kind = String(call.callOutcome).toLowerCase();
    if (kind === 'booked') return 'booked';
    if (kind === 'emergency') return 'emergency';
    return 'callback';
  }
  const office = officeOutcomeForCall(call, input.bookings ?? []);
  if (office === 'emergency') return 'emergency';
  if (office === 'callback') return 'callback';
  if (callerAlreadyTexted(call, input.inboundSms ?? [], input.nowMs)) return 'already_texted';
  if (isAssistantEnded(call.endedReason)) return 'clean_ending';
  if (!looksLikeGenuineDrop(call)) return 'finished_conversation';
  return null;
}
