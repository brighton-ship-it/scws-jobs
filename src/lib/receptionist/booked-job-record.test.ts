import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bookedJobRefFromNotes, bookingRowForBookedJob, endOfCallLeadAction, shouldRecordBookedJob } from './booked-job-record.ts';
import { isRealBookingServiceType, mikeCallFinished, decideText, textConfig, type TextContext } from './missed-call-text.ts';

const FULL = { MISSED_CALL_TEXT_ENABLED: 'true' } as NodeJS.ProcessEnv;
const NOW = new Date('2026-11-29T16:04:00.000Z'); // Sunday 8:04 AM PT
const CALL_AT = '2026-11-29T16:00:00.000Z'; // Judy's booking call, 8:00 AM PT
const JUDY = '+17604642824';

function ctx(bookings: TextContext['bookings']): TextContext {
  return {
    laterInbound: [],
    voiceAttempts: [],
    work: new Map(),
    activeJobPhones: new Set(),
    unpaidPhones: new Set(),
    holdPhones: new Set(),
    holdNotes: [],
    dncPhones: new Set(),
    texts: [],
    staffPhones: new Set(),
    bookings,
  };
}

describe('booked job row', () => {
  it('records a successful book_job and skips a test call or a street correction', () => {
    assert.equal(shouldRecordBookedJob({ result: { booked: true, propertyId: 'prop-1', visit: { jobId: 'job-3908' } } }), true);
    assert.equal(shouldRecordBookedJob({ result: { booked: false } }), false);
    assert.equal(shouldRecordBookedJob({ testCall: true, result: { booked: true } }), false);
    assert.equal(shouldRecordBookedJob({ result: { booked: true, testMode: true } }), false);
    assert.equal(shouldRecordBookedJob({ result: { booked: true, addressUpdated: true } }), false);
  });

  it('is the row mikeCallFinished treats as a real booking', () => {
    const row = bookingRowForBookedJob({
      phone: JUDY,
      name: 'Judy Moon',
      address: '20382 Circle B Dr',
      city: 'Desert Hot Springs',
      vapiCallId: 'v-judy',
      toolCallId: 'tool-book',
      jobId: 'job-3908',
      propertyId: 'prop-judy',
    });
    assert.equal(row.service_type, 'Job');
    assert.equal(isRealBookingServiceType(row.service_type), true);
    assert.equal(isRealBookingServiceType('Phone Inquiry'), false);
    assert.equal(isRealBookingServiceType('Callback'), false);
    assert.equal(isRealBookingServiceType('Emergency'), false);
    assert.equal(isRealBookingServiceType('Needs callback: New pump'), false);
    const booking = {
      vapiCallId: row.vapi_call_id ?? null,
      phone: row.phone,
      at: '2026-11-29T16:02:00.000Z',
      serviceType: row.service_type,
      kind: 'booking_request' as const,
    };
    const call = { vapiCallId: 'v-judy', phone: JUDY, at: CALL_AT };
    assert.equal(mikeCallFinished(call, [booking]), true);
    assert.equal(mikeCallFinished(call, [{ ...booking, serviceType: 'Phone Inquiry' }]), false);
    assert.equal(mikeCallFinished(call, [{ ...booking, serviceType: 'Callback' }]), false);
    assert.equal(mikeCallFinished(call, [{ ...booking, serviceType: 'Emergency' }]), false);
    const ref = bookedJobRefFromNotes(row.notes);
    assert.equal(ref.jobId, 'job-3908');
    assert.equal(ref.propertyId, 'prop-judy');
    assert.equal(endOfCallLeadAction(true), 'update');
    assert.equal(endOfCallLeadAction(false), 'insert');

    const config = textConfig(FULL);
    const skipped = decideText(
      {
        key: 'twilio:CA-judy',
        at: CALL_AT,
        phone: JUDY,
        calledNumber: '+17604408520',
        trigger: 'mike_unfinished',
        name: 'Judy Moon',
        summary: 'Booked a service call',
        spam: false,
        vendor: false,
        vapiCallId: 'v-judy',
      },
      ctx([booking]),
      config,
      NOW,
      'mobile',
    );
    assert.deepEqual(skipped, { action: 'skip', reason: 'booked' });

    const sent = decideText(
      {
        key: 'twilio:CA-judy',
        at: CALL_AT,
        phone: JUDY,
        calledNumber: '+17604408520',
        trigger: 'mike_unfinished',
        name: 'Judy Moon',
        summary: 'Booked a service call',
        spam: false,
        vendor: false,
        vapiCallId: 'v-judy',
      },
      ctx([{ ...booking, serviceType: 'Phone Inquiry' }]),
      config,
      NOW,
      'mobile',
    );
    assert.equal(sent.action, 'send');
    if (sent.action === 'send') assert.match(sent.body, /cut off/);
  });
});

describe('booked-job wiring', () => {
  it('the receptionist webhook writes the row when book_job succeeds', () => {
    const route = readFileSync(new URL('../../app/api/receptionist/webhook/route.ts', import.meta.url), 'utf8');
    assert.match(route, /recordSuccessfulBook\(/);
    assert.match(route, /shouldRecordBookedJob/);
    assert.match(route, /service_type', 'Job'/);
    assert.match(route, /endOfCallLeadAction/);
  });
});
