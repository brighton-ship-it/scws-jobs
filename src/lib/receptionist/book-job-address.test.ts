import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ADDRESS_VERIFICATION_NOTE,
  checkServiceAddressConfirmation,
  prepareBookJobAddress,
} from './mike-call-fixes.ts';
import {
  REPEAT_VISIT_TITLE_PREFIX,
  SERVICE_CALL_TITLE,
  handleBookServiceCall,
  isRepeatVisitRequest,
} from './book-service-call.ts';
import { computeOpenSlots } from './open-slots.ts';
import { bookedAddressIssueNote, extractCallOutcome, buildCallEmail } from './call-email.ts';
import { testToolResult } from './test-call.ts';

const THU_530PM = new Date('2026-09-04T00:30:00.000Z');
const BRIAN = {
  id: 'user-brian',
  name: { full: 'Brian Eads' },
  email: { raw: 'brian@scwellservice.com' },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function firstOpenSlot() {
  return computeOpenSlots({
    occupied: [],
    now: THU_530PM,
    technicianId: BRIAN.id,
    technicianName: BRIAN.name.full,
    maxSlots: 1,
  })[0];
}

function mockJobber(createdJob: {
  id: string;
  title: string;
  visits: { nodes: Array<Record<string, unknown>> };
}) {
  return async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body || '{}')) as { query?: string };
    const query = body.query || '';
    if (query.includes('ShopUsers')) {
      return jsonResponse({ data: { users: { nodes: [BRIAN] } } });
    }
    if (query.includes('OccupiedVisits')) {
      return jsonResponse({ data: { visits: { nodes: [] } } });
    }
    if (query.includes('SearchClients')) {
      return jsonResponse({ data: { clients: { nodes: [] } } });
    }
    if (query.includes('GetUpcomingVisits')) {
      return jsonResponse({ data: { client: { name: null, jobs: { nodes: [] } } } });
    }
    if (query.includes('ClientCreate')) {
      return jsonResponse({
        data: { clientCreate: { client: { id: 'client-new', name: 'Rodney Luzaich', phones: [], emails: [] }, userErrors: [] } },
      });
    }
    if (query.includes('PropertyCreate')) {
      return jsonResponse({ data: { propertyCreate: { properties: [{ id: 'prop-1' }], userErrors: [] } } });
    }
    if (query.includes('VisitCreate')) {
      return jsonResponse({ data: { visitCreate: { createdVisits: createdJob.visits.nodes, userErrors: [] } } });
    }
    if (query.includes('JobCreate')) {
      return jsonResponse({ data: { jobCreate: { job: createdJob, userErrors: [] } } });
    }
    return jsonResponse({ errors: [{ message: `unexpected query: ${query.slice(0, 60)}` }] });
  };
}

const HAWLEY_HOLLY_TURNS = [
  { role: 'bot' as const, text: 'Just to confirm, the well is at 10183 Holly Road in El Cajon?' },
  { role: 'user' as const, text: 'Yes.' },
  { role: 'bot' as const, text: 'Just to confirm, the well is at 1 1 8. 3 Holly Road in El Cajon?' },
  { role: 'user' as const, text: 'Yes.' },
];

const CLEAN_TURNS = [
  { role: 'bot' as const, text: 'Just to confirm, the well is at 10183 Hawley Rd in El Cajon?' },
  { role: 'user' as const, text: 'Yes.' },
];

describe('book_job address readback no longer blocks booking', () => {
  it('Hawley vs Holly STT mismatch still books and writes the address-issue note', async () => {
    const params = {
      name: 'Rodney Luzaich',
      phone: '6196547137',
      address: '10183 Hawley Rd',
      city: 'El Cajon',
      notes: 'no water',
    };
    assert.equal(checkServiceAddressConfirmation(params, HAWLEY_HOLLY_TURNS).ok, false);

    const prepared = prepareBookJobAddress(params, HAWLEY_HOLLY_TURNS);
    assert.equal(prepared.addressVerificationIssue, true);
    assert.match(String(prepared.notes), /ADDRESS ISSUE:/);
    assert.match(String(prepared.notes), /10183 Hawley Rd, El Cajon/);
    assert.match(String(prepared.notes), /no water/);
    assert.equal('addressConfirmationRequired' in prepared, false);
    assert.equal(isRepeatVisitRequest({ notes: `${String(prepared.notes)}. Repeat visit: pump` }), false);
    assert.equal(isRepeatVisitRequest({ notes: `ADDRESS ISSUE: There was a problem verifying the street address on this call (booked as 10183 Hawley Rd, El Cajon). Double-check the address before dispatch. Repeat visit: pump` }), true);
    assert.equal(
      isRepeatVisitRequest({
        notes: 'Emergency: no water. ADDRESS ISSUE: There was a problem verifying the street address on this call (booked as 10183 Hawley Rd, El Cajon). Double-check the address before dispatch. Repeat visit: pump',
      }),
      true,
    );

    const slot = firstOpenSlot();
    const bodies: string[] = [];
    const createdJob = {
      id: 'job-hawley',
      title: 'Service Call',
      visits: {
        nodes: [{
          id: 'visit-hawley',
          startAt: slot.startAt,
          endAt: slot.endAt,
          assignedUsers: { nodes: [{ id: 'user-brian', name: { full: 'Brian Eads' } }] },
        }],
      },
    };
    const { result } = await handleBookServiceCall(
      {
        phone: String(prepared.phone),
        name: String(prepared.name),
        address: String(prepared.address),
        city: String(prepared.city),
        startAt: slot.startAt,
        notes: String(prepared.notes),
        addressVerificationIssue: prepared.addressVerificationIssue === true,
      },
      {
        now: THU_530PM,
        accessToken: 'test-token',
        fetchFn: async (url, init) => {
          bodies.push(String(init?.body || ''));
          return mockJobber(createdJob)(url, init);
        },
      },
    );

    assert.equal(result.booked, true);
    assert.equal(result.canConfirm, true);
    assert.equal(result.addressVerificationIssue, true);
    assert.match(String(result.addressVerificationNote), /ADDRESS ISSUE:/);
    assert.equal(result.message.includes('ADDRESS ISSUE'), false);

    const jobBody = JSON.parse(bodies.find((body) => body.includes('JobCreate')) || '{}') as {
      variables?: { input?: { instructions?: string } };
    };
    const visitBody = JSON.parse(bodies.find((body) => body.includes('VisitCreate')) || '{}') as {
      variables?: { input?: { visits?: Array<{ instructions?: string }> } };
    };
    assert.match(String(jobBody.variables?.input?.instructions), /ADDRESS ISSUE:/);
    assert.match(String(jobBody.variables?.input?.instructions), /Double-check the address before dispatch/);
    assert.match(String(visitBody.variables?.input?.visits?.[0]?.instructions), /ADDRESS ISSUE:/);

    const outcome = extractCallOutcome([
      { role: 'tool_calls', toolCalls: [{ id: 'b1', type: 'function', function: { name: 'book_job', arguments: JSON.stringify(params) } }] },
      { role: 'tool_call_result', name: 'book_job', toolCallId: 'b1', result: JSON.stringify({ ...result, visit: { ...result.visit, jobId: Buffer.from('gid://Jobber/Job/4036').toString('base64'), date: 'Thursday, December 24', time: 'between 8:00 AM and 10:00 AM' } }) },
    ]);
    assert.equal(outcome.booked, true);
    assert.equal(outcome.addressVerificationIssue, true);
    assert.match(buildCallEmail({ outcome }).text, /ADDRESS ISSUE:/);
  });

  it('missing street readback still books with the warning note', async () => {
    const params = { address: '10183 Hawley Rd', city: 'El Cajon', notes: 'well not pumping' };
    const prepared = prepareBookJobAddress(params, [
      { role: 'bot', text: 'I can get someone out this morning.' },
      { role: 'user', text: 'Yes, please book it.' },
    ]);
    assert.equal(prepared.addressVerificationIssue, true);
    assert.match(String(prepared.notes), /ADDRESS ISSUE:/);

    const slot = firstOpenSlot();
    const bodies: string[] = [];
    const { result } = await handleBookServiceCall(
      {
        phone: '6196547137',
        name: 'Rodney Luzaich',
        address: '10183 Hawley Rd',
        city: 'El Cajon',
        startAt: slot.startAt,
        notes: String(prepared.notes),
        addressVerificationIssue: true,
      },
      {
        now: THU_530PM,
        accessToken: 'test-token',
        fetchFn: async (url, init) => {
          bodies.push(String(init?.body || ''));
          return mockJobber({
            id: 'job-missing-readback',
            title: 'Service Call',
            visits: {
              nodes: [{
                id: 'visit-missing',
                startAt: slot.startAt,
                endAt: slot.endAt,
                assignedUsers: { nodes: [{ id: 'user-brian', name: { full: 'Brian Eads' } }] },
              }],
            },
          })(url, init);
        },
      },
    );
    assert.equal(result.booked, true);
    const jobBody = JSON.parse(bodies.find((body) => body.includes('JobCreate')) || '{}') as {
      variables?: { input?: { instructions?: string } };
    };
    assert.match(String(jobBody.variables?.input?.instructions), /ADDRESS ISSUE:/);
  });

  it('clean Hawley readback books without the address-issue warning', async () => {
    const params = {
      name: 'Rodney Luzaich',
      phone: '6196547137',
      address: '10183 Hawley Rd',
      city: 'El Cajon',
      notes: 'no water',
    };
    assert.equal(checkServiceAddressConfirmation(params, CLEAN_TURNS).ok, true);
    const prepared = prepareBookJobAddress(params, CLEAN_TURNS);
    assert.equal(prepared.addressVerificationIssue, undefined);
    assert.equal(prepared.notes, 'no water');
    assert.equal(String(prepared.notes).includes('ADDRESS ISSUE'), false);

    const slot = firstOpenSlot();
    const bodies: string[] = [];
    const { result } = await handleBookServiceCall(
      {
        phone: '6196547137',
        name: 'Rodney Luzaich',
        address: '10183 Hawley Rd',
        city: 'El Cajon',
        startAt: slot.startAt,
        notes: 'no water',
      },
      {
        now: THU_530PM,
        accessToken: 'test-token',
        fetchFn: async (url, init) => {
          bodies.push(String(init?.body || ''));
          return mockJobber({
            id: 'job-clean',
            title: 'Service Call',
            visits: {
              nodes: [{
                id: 'visit-clean',
                startAt: slot.startAt,
                endAt: slot.endAt,
                assignedUsers: { nodes: [{ id: 'user-brian', name: { full: 'Brian Eads' } }] },
              }],
            },
          })(url, init);
        },
      },
    );
    assert.equal(result.booked, true);
    assert.equal(result.addressVerificationIssue, undefined);
    const jobBody = JSON.parse(bodies.find((body) => body.includes('JobCreate')) || '{}') as {
      variables?: { input?: { instructions?: string } };
    };
    const visitBody = JSON.parse(bodies.find((body) => body.includes('VisitCreate')) || '{}') as {
      variables?: { input?: { visits?: Array<{ instructions?: string }> } };
    };
    assert.equal(String(jobBody.variables?.input?.instructions || '').includes('ADDRESS ISSUE'), false);
    assert.equal(String(visitBody.variables?.input?.visits?.[0]?.instructions || '').includes('ADDRESS ISSUE'), false);

    const outcome = extractCallOutcome([
      { role: 'tool_calls', toolCalls: [{ id: 'b2', type: 'function', function: { name: 'book_job', arguments: JSON.stringify(params) } }] },
      { role: 'tool_call_result', name: 'book_job', toolCallId: 'b2', result: JSON.stringify({ ...result, visit: { ...result.visit, jobId: '1', date: 'Thursday, December 24', time: 'between 8:00 AM and 10:00 AM' } }) },
    ]);
    assert.equal(outcome.addressVerificationIssue, undefined);
    assert.doesNotMatch(buildCallEmail({ outcome }).text, /ADDRESS ISSUE/);
  });

  it('webhook books through an address mismatch and never returns addressConfirmationRequired', () => {
    const route = readFileSync(new URL('../../app/api/receptionist/webhook/route.ts', import.meta.url), 'utf8');
    assert.match(route, /prepareBookJobAddress/);
    assert.equal(route.includes('book refused (address)'), false);
    assert.equal(route.includes('addressConfirmationRequired'), false);
    assert.match(route, /addressVerificationIssue/);
    assert.equal(route.includes('MIKE_CALLBACKS_ENABLED'), false);
    assert.match(route, /bookedAddressIssueNote/);

    const simulated = testToolResult('book_job', {
      startAt: '2026-12-24T16:00:00.000Z',
      addressVerificationIssue: true,
      notes: `${ADDRESS_VERIFICATION_NOTE} no water`,
    }) as { result: { booked: boolean; addressVerificationIssue?: boolean } };
    assert.equal(simulated.result.booked, true);
    assert.equal(simulated.result.addressVerificationIssue, true);
  });

  it('repeat visit still zeros the fee when emergency and ADDRESS ISSUE prefixes are both present', async () => {
    const notes =
      'Emergency: no water. ADDRESS ISSUE: There was a problem verifying the street address on this call (booked as 10183 Hawley Rd, El Cajon). Double-check the address before dispatch. Repeat visit: pump after April motor job';
    assert.equal(isRepeatVisitRequest({ notes }), true);

    const slot = firstOpenSlot();
    const title = `${REPEAT_VISIT_TITLE_PREFIX}: ${SERVICE_CALL_TITLE}`;
    const bodies: string[] = [];
    const { result } = await handleBookServiceCall(
      {
        phone: '6196547137',
        name: 'Rodney Luzaich',
        address: '10183 Hawley Rd',
        city: 'El Cajon',
        startAt: slot.startAt,
        notes,
        addressVerificationIssue: true,
      },
      {
        now: THU_530PM,
        accessToken: 'test-token',
        fetchFn: async (url, init) => {
          bodies.push(String(init?.body || ''));
          return mockJobber({
            id: 'job-repeat-address',
            title,
            visits: {
              nodes: [{
                id: 'visit-repeat-address',
                startAt: slot.startAt,
                endAt: slot.endAt,
                assignedUsers: { nodes: [{ id: 'user-brian', name: { full: 'Brian Eads' } }] },
              }],
            },
          })(url, init);
        },
      },
    );
    assert.equal(result.booked, true);
    const jobBody = JSON.parse(bodies.find((body) => body.includes('JobCreate')) || '{}') as {
      variables?: { input?: { title?: string; lineItems?: Array<{ unitPrice?: number }> } };
    };
    assert.equal(jobBody.variables?.input?.title, title);
    assert.equal(jobBody.variables?.input?.lineItems?.[0].unitPrice, 0);
  });

  it('does not write an ADDRESS ISSUE office note when book_job was flagged but did not book', () => {
    const notes =
      'ADDRESS ISSUE: There was a problem verifying the street address on this call (booked as 10183 Hawley Rd, El Cajon). Double-check the address before dispatch. no water';
    const failed = extractCallOutcome([
      { role: 'tool_calls', toolCalls: [{ id: 'b3', type: 'function', function: { name: 'book_job', arguments: JSON.stringify({ callerName: 'Rodney Luzaich', phone: '+16196547137', address: '10183 Hawley Rd', city: 'El Cajon', notes, addressVerificationIssue: true }) } }] },
      { role: 'tool_call_result', name: 'book_job', toolCallId: 'b3', result: JSON.stringify({ booked: false, canConfirm: false, bookingBlockReason: 'slot_not_open' }) },
    ]);
    assert.equal(failed.booked, false);
    assert.equal(failed.addressVerificationIssue, undefined);
    assert.equal(bookedAddressIssueNote(failed), '');

    const booked = extractCallOutcome([
      { role: 'tool_calls', toolCalls: [{ id: 'b4', type: 'function', function: { name: 'book_job', arguments: JSON.stringify({ callerName: 'Rodney Luzaich', phone: '+16196547137', address: '10183 Hawley Rd', city: 'El Cajon', notes }) } }] },
      { role: 'tool_call_result', name: 'book_job', toolCallId: 'b4', result: JSON.stringify({ booked: true, addressVerificationIssue: true, visit: { jobId: '1', date: 'Thursday, December 24', time: 'between 8:00 AM and 10:00 AM', technicians: ['Brian Eads'] } }) },
    ]);
    assert.equal(booked.booked, true);
    assert.match(bookedAddressIssueNote(booked), /ADDRESS ISSUE:/);
  });
});
