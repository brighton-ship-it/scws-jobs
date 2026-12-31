import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decideText, textConfig, type TextCandidate, type TextContext } from './missed-call-text.ts';
import {
  callerAlreadyTexted,
  cutoffSkipReason,
  isAssistantEnded,
  looksLikeGenuineDrop,
  usableCallerName,
  vapiEndedReason,
} from './cutoff-sms.ts';

const NOW = new Date('2026-12-28T16:05:00Z');
const FULL = textConfig({ MISSED_CALL_TEXT_ENABLED: 'true' } as NodeJS.ProcessEnv);
const CALLER = '+16195550142';

const mike = (over: Partial<TextCandidate> = {}): TextCandidate => ({
  key: 'vapi:dec28',
  at: '2026-12-28T15:37:00Z',
  phone: CALLER,
  calledNumber: '+17604408520',
  trigger: 'mike_unfinished',
  name: 'Laurie Roberts',
  summary: 'Pipe break, no water.',
  spam: false,
  vendor: false,
  vapiCallId: 'v-laurie',
  durationSec: 139,
  endedReason: 'assistant-ended-call',
  transcript: 'AI: What is going on with your well?\nUser: Pipe break after the pressure tank, no water.\nAI: I flagged this as an emergency and the office will call you.',
  ...over,
});

const ctx = (over: Partial<TextContext> = {}): TextContext => ({
  laterInbound: [], voiceAttempts: [], work: new Map(), activeJobPhones: new Set(), unpaidPhones: new Set(),
  holdPhones: new Set(), holdNotes: [], dncPhones: new Set(), texts: [], staffPhones: new Set(), bookings: [], inboundSms: [], ...over,
});

describe('cut-off SMS exemptions', () => {
  it('skips a clean assistant-ended-call', () => {
    assert.equal(isAssistantEnded('assistant-ended-call'), true);
    assert.equal(cutoffSkipReason(mike()), 'clean_ending');
    assert.deepEqual(decideText(mike(), ctx(), FULL, NOW, 'mobile'), { action: 'skip', reason: 'clean_ending' });
  });

  it('skips after createCallback even when endedReason is missing', () => {
    const call = mike({
      vapiCallId: 'v-gabriel',
      name: 'Gabriel Serna',
      endedReason: null,
      durationSec: 115,
      transcript: 'AI: Hi\nUser: I need a 1.5 to 2 HP booster\nAI: The office will call you back.',
    });
    const bookings = [{ vapiCallId: 'v-gabriel', phone: CALLER, at: '2026-12-28T15:40:00Z', serviceType: 'Callback' }];
    assert.equal(cutoffSkipReason(call, { bookings }), 'callback');
    assert.equal((decideText(call, ctx({ bookings }), FULL, NOW, 'mobile') as { reason?: string }).reason, 'callback');
  });

  it('skips after flagEmergency', () => {
    const bookings = [{ vapiCallId: 'v-laurie', phone: CALLER, at: '2026-12-28T15:39:00Z', serviceType: 'Emergency' }];
    assert.equal(cutoffSkipReason(mike({ endedReason: null }), { bookings }), 'emergency');
    assert.equal((decideText(mike({ endedReason: 'customer-ended-call' }), ctx({ bookings }), FULL, NOW, 'mobile') as { reason?: string }).reason, 'emergency');
  });

  it('skips after book_job', () => {
    const booked = mike({ callOutcome: 'booked', endedReason: 'customer-ended-call' });
    assert.equal(cutoffSkipReason(booked, { booked: true }), 'booked');
    const job = { vapiCallId: 'v-laurie', phone: CALLER, at: '2026-12-28T15:40:00Z', serviceType: 'Job' };
    assert.deepEqual(decideText(mike({ endedReason: 'assistant-ended-call' }), ctx({ bookings: [job] }), FULL, NOW, 'mobile'), { action: 'skip', reason: 'booked' });
    assert.equal((decideText(booked, ctx(), FULL, NOW, 'mobile') as { reason?: string }).reason, 'booked');
  });

  it('skips when the caller already texted around the call', () => {
    const inbound = [{ phone: CALLER, at: '2026-12-28T15:53:00Z' }];
    assert.equal(callerAlreadyTexted(mike(), inbound, NOW.getTime()), true);
    const drop = mike({
      endedReason: 'customer-ended-call',
      durationSec: 30,
      transcript: 'AI: What is going on?\nUser: Pump is leaking. Call me back at this number.',
    });
    assert.equal((decideText(drop, ctx({ inboundSms: inbound }), FULL, NOW, 'mobile') as { reason?: string }).reason, 'already_texted');
    const earlier = [{ phone: '6195550142', at: '2026-12-28T14:27:00Z' }];
    assert.equal((decideText(drop, ctx({ inboundSms: earlier }), FULL, NOW, 'mobile') as { reason?: string }).reason, 'already_texted');
  });

  it('still texts a genuine early hang-up and Serena-style dead air', () => {
    const early = mike({
      trigger: 'mike_hangup',
      endedReason: 'customer-ended-call',
      durationSec: 5,
      transcript: 'AI: Hey, this is Mike with Southern California Well Service.',
      summary: 'Hung up during greeting.',
      callOutcome: 'none',
    });
    assert.equal(looksLikeGenuineDrop(early), true);
    assert.equal(cutoffSkipReason(early), null);
    assert.equal(decideText(early, ctx(), FULL, NOW, 'mobile').action, 'send');

    const deadAir = mike({
      name: 'Serena',
      endedReason: 'customer-ended-call',
      durationSec: 30,
      callOutcome: 'none',
      transcript: 'AI: What is going on with your well?\nUser: The pump is leaking. I need someone to check it. My number is 951-255-1387.',
      summary: 'Pump leaking. Caller hung up after dead air.',
    });
    assert.equal(looksLikeGenuineDrop(deadAir), true);
    assert.equal(cutoffSkipReason(deadAir), null);
    const sent = decideText(deadAir, ctx(), FULL, NOW, 'mobile');
    assert.equal(sent.action, 'send');
    if (sent.action === 'send') assert.match(sent.body, /cut off/);
  });

  it('reads endedReason from the Vapi end-of-call payload and ignores placeholder names', () => {
    assert.equal(vapiEndedReason({ message: { endedReason: 'assistant-ended-call' } }), 'assistant-ended-call');
    assert.equal(usableCallerName('Gabriel Serna'), 'Gabriel Serna');
    assert.equal(usableCallerName('Caller: (951) 563-4527'), null);
    assert.equal(usableCallerName('Unknown'), null);
    assert.equal(usableCallerName('unknown caller'), null);
    assert.equal(usableCallerName('Caller'), null);
    assert.equal(usableCallerName('Anonymous'), null);
    assert.equal(usableCallerName('No Name'), null);
    assert.equal(usableCallerName('N/A'), null);
  });

  it('does not treat a pre-migration clean ending with one caller turn as a drop', () => {
    const clean = mike({
      endedReason: null,
      durationSec: 92,
      callOutcome: null,
      transcript: 'AI: What is going on with your well?\nUser: The pump is leaking.\nAI: I have the details and the office will follow up.',
    });
    assert.equal(looksLikeGenuineDrop(clean), false);
    assert.equal(cutoffSkipReason(clean), 'finished_conversation');
    assert.equal((decideText(clean, ctx(), FULL, NOW, 'mobile') as { reason?: string }).reason, 'finished_conversation');
  });
});
