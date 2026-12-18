import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  handleCheckSchedule,
  earlierSlotsThan,
  isInternalVisitTitle,
  isOnOrAfterTodayPt,
  scheduleLookupError,
  technicianNamesFromAssignedUsers,
  upcomingVisitWindow,
  type ScheduleLookupResult,
} from './check-schedule.ts';
import {
  JOBBER_MAX_QUERY_COST,
  legacyUpcomingVisitsQueryCost,
  throttleBackoffMs,
  upcomingVisitsQueryCost,
} from './jobber-throttle.ts';
import { speechConfirmsAppointment } from './appointment-confirmation.ts';

const INCIDENT_NOW = new Date('2026-08-31T22:00:00.000Z');
const GUY_PHONE = '9499039486';
const CLIENT_ID = 'Z2lkOi8vSm9iYmVyL0NsaWVudC8xNDYyMTg4NTI=';

type GraphqlBody = {
  query?: string;
  variables?: Record<string, unknown>;
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function mockJobber(options: {
  client?: { id: string; name: string; phones: Array<{ number: string }> } | null;
  jobs?: unknown[];
  visitsError?: string;
  httpError?: number;
}) {
  return async (_url: string | URL | Request, init?: RequestInit) => {
    if (options.httpError) {
      return jsonResponse({ errors: [{ message: `HTTP ${options.httpError}` }] }, options.httpError);
    }

    const body = JSON.parse(String(init?.body || '{}')) as GraphqlBody;
    const query = body.query || '';

    if (query.includes('SearchClients')) {
      if (!options.client) {
        return jsonResponse({ data: { clients: { nodes: [] } } });
      }
      return jsonResponse({ data: { clients: { nodes: [options.client] } } });
    }

    if (query.includes('GetUpcomingVisits')) {
      if (options.visitsError) {
        return jsonResponse({ errors: [{ message: options.visitsError }] });
      }
      return jsonResponse({
        data: {
          client: {
            name: options.client?.name,
            jobs: { nodes: options.jobs || [] },
          },
        },
      });
    }

    return jsonResponse({ errors: [{ message: `unexpected query: ${query.slice(0, 40)}` }] });
  };
}

const guyClient = {
  id: CLIENT_ID,
  name: 'Edward Guys',
  phones: [{ number: '949-903-9486' }],
};

describe('technicianNamesFromAssignedUsers', () => {
  it('reads Jobber UserConnection name.full', () => {
    assert.deepEqual(
      technicianNamesFromAssignedUsers({
        nodes: [{ name: { full: 'Travis C Sego' } }],
      }),
      ['Travis C Sego']
    );
  });

  it('still accepts the broken flat { name } shape', () => {
    assert.deepEqual(
      technicianNamesFromAssignedUsers([{ name: 'Travis C Sego' }]),
      ['Travis C Sego']
    );
  });

  it('returns empty when assignedUsers is missing', () => {
    assert.deepEqual(technicianNamesFromAssignedUsers(undefined), []);
  });
});

describe('handleCheckSchedule', () => {
  it('returns no confirmation when the matched client has zero visits (Guy Edwards)', async () => {
    const { result } = await handleCheckSchedule(GUY_PHONE, {
      accessToken: 'test-token',
      now: INCIDENT_NOW,
      fetchFn: mockJobber({ client: guyClient, jobs: [] }),
    });

    assert.equal(result.found, true);
    assert.equal(result.customerName, 'Edward Guys');
    assert.equal(result.hasAppointments, false);
    assert.equal(result.canConfirm, false);
    assert.equal(result.lookupStatus, 'ok');
    assert.deepEqual(result.visits, []);
    assert.equal(speechConfirmsAppointment(result.message), false);
    assert.match(result.message, /don't see any upcoming appointments/i);
    assert.equal(/travis|11\s*am|everything looks good/i.test(result.message), false);
  });

  it('does not treat an unused afterDate / GraphQL failure as a confirmed visit', async () => {
    const { result } = await handleCheckSchedule(GUY_PHONE, {
      accessToken: 'test-token',
      now: INCIDENT_NOW,
      fetchFn: mockJobber({
        client: guyClient,
        visitsError: 'Field assignedUsers.name doesn\'t exist on type UserConnection',
      }),
    });

    assert.equal(result.lookupStatus, 'error');
    assert.equal(result.canConfirm, false);
    assert.equal(result.hasAppointments, false);
    assert.equal(speechConfirmsAppointment(result.message), false);
    assert.match(result.message, /office verify/i);
  });

  it('confirms only facts from a real Jobber visit, including UserConnection techs', async () => {
    const { result } = await handleCheckSchedule(GUY_PHONE, {
      accessToken: 'test-token',
      now: INCIDENT_NOW,
      fetchFn: mockJobber({
        client: guyClient,
        jobs: [
          {
            title: 'Service Call',
            property: { address: { street1: '123 Well Rd', city: 'Ramona' } },
            visits: {
              nodes: [
                {
                  id: 'visit-1',
                  startAt: '2026-08-31T18:00:00.000Z',
                  endAt: '2026-08-31T19:00:00.000Z',
                  allDay: false,
                  assignedUsers: {
                    nodes: [{ name: { full: 'Travis C Sego' } }],
                  },
                },
              ],
            },
          },
        ],
      }),
    });

    assert.equal(result.canConfirm, true);
    assert.equal(result.hasAppointments, true);
    assert.deepEqual(result.nextAppointment?.technicians, ['Travis C Sego']);
    assert.match(result.nextAppointment?.time || '', /11:00 AM/);
    assert.match(result.message, /Travis C Sego/);
    assert.match(result.message, /August 31/);
  });

  it('ignores past visits and quotes-shaped empty job lists', async () => {
    const { result } = await handleCheckSchedule(GUY_PHONE, {
      accessToken: 'test-token',
      now: INCIDENT_NOW,
      fetchFn: mockJobber({
        client: guyClient,
        jobs: [
          {
            title: 'Service Call',
            visits: {
              nodes: [
                {
                  startAt: '2026-08-04T16:19:12.000Z',
                  allDay: false,
                  assignedUsers: { nodes: [] },
                },
              ],
            },
          },
        ],
      }),
    });

    assert.equal(result.canConfirm, false);
    assert.equal(result.hasAppointments, false);
  });

  it('returns a structured error when Jobber is down', async () => {
    const { result } = await handleCheckSchedule(GUY_PHONE, {
      accessToken: 'test-token',
      now: INCIDENT_NOW,
      fetchFn: mockJobber({ httpError: 503 }),
    });

    assert.equal(result.lookupStatus, 'error');
    assert.equal(result.canConfirm, false);
    assert.equal(speechConfirmsAppointment(result.message), false);
  });

  it('returns no confirmation when JOBBER_ACCESS_TOKEN is missing', async () => {
    const { result } = await handleCheckSchedule(GUY_PHONE, {
      accessToken: null,
      now: INCIDENT_NOW,
      fetchFn: async () => {
        throw new Error('should not fetch');
      },
    });

    assert.equal(result.lookupStatus, 'error');
    assert.equal(result.canConfirm, false);
  });
});

describe('Jobber query cost', () => {
  it('prices the old nested assignedUsers query above the bucket maximum', () => {
    assert.ok(legacyUpcomingVisitsQueryCost() > JOBBER_MAX_QUERY_COST);
    assert.ok(upcomingVisitsQueryCost() < JOBBER_MAX_QUERY_COST);
    assert.ok(upcomingVisitsQueryCost() < 1_000);
  });

  it('waits for restoreRate and refuses a query that can never fit', () => {
    assert.equal(
      throttleBackoffMs({
        requestedQueryCost: 200,
        throttleStatus: { maximumAvailable: 10_000, currentlyAvailable: 0, restoreRate: 500 },
      }),
      1_000
    );
    assert.equal(
      throttleBackoffMs({
        requestedQueryCost: 10_001,
        throttleStatus: { maximumAvailable: 10_000, currentlyAvailable: 10_000, restoreRate: 500 },
      }),
      -1
    );
  });
});

describe('handleCheckSchedule throttling', () => {
  it('asks for a small dated page and retries a recoverable Throttled response', async () => {
    const sleeps: number[] = [];
    let visitAttempts = 0;
    let visitsQuery = '';
    let visitsVariables: Record<string, unknown> = {};

    const { result } = await handleCheckSchedule(GUY_PHONE, {
      accessToken: 'test-token',
      now: INCIDENT_NOW,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body || '{}')) as GraphqlBody;
        const query = body.query || '';
        if (query.includes('SearchClients')) {
          return jsonResponse({ data: { clients: { nodes: [guyClient] } } });
        }
        if (query.includes('GetUpcomingVisits')) {
          visitAttempts += 1;
          visitsQuery = query;
          visitsVariables = body.variables || {};
          if (visitAttempts === 1) {
            return jsonResponse({
              errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }],
              extensions: {
                cost: {
                  requestedQueryCost: 200,
                  actualQueryCost: 0,
                  throttleStatus: {
                    maximumAvailable: 10_000,
                    currentlyAvailable: 0,
                    restoreRate: 500,
                  },
                },
              },
            });
          }
          return jsonResponse({
            data: {
              client: {
                jobs: {
                  nodes: [
                    {
                      title: 'Service Call',
                      property: { address: { street1: '123 Well Rd', city: 'Ramona' } },
                      visits: {
                        nodes: [
                          {
                            startAt: '2026-08-31T18:00:00.000Z',
                            endAt: '2026-08-31T19:00:00.000Z',
                            allDay: false,
                            assignedUsers: { nodes: [{ name: { full: 'Travis C Sego' } }] },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          });
        }
        return jsonResponse({ errors: [{ message: 'unexpected query' }] });
      },
    });

    assert.match(visitsQuery, /jobs\(first: 8\)/);
    assert.match(visitsQuery, /visits\(first: 5, filter: \{ startAt: \{ after: \$startAfter, before: \$startBefore \} \}/);
    assert.match(visitsQuery, /assignedUsers\(first: 3\)/);
    assert.equal(visitsQuery.includes('assignedUsers {'), false);
    const window = upcomingVisitWindow(INCIDENT_NOW);
    assert.equal(visitsVariables.startAfter, window.startAfter);
    assert.equal(visitsVariables.startBefore, window.startBefore);
    assert.deepEqual(sleeps, [1_000]);
    assert.equal(visitAttempts, 2);
    assert.equal(result.lookupStatus, 'ok');
    assert.equal(result.canConfirm, true);
    assert.match(result.message, /Travis C Sego/);
  });

  it('does not retry a query Jobber can never run, and falls back to the office', async () => {
    let visitAttempts = 0;
    const { result } = await handleCheckSchedule(GUY_PHONE, {
      accessToken: 'test-token',
      now: INCIDENT_NOW,
      sleep: async () => {
        throw new Error('should not sleep');
      },
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body || '{}')) as GraphqlBody;
        const query = body.query || '';
        if (query.includes('SearchClients')) {
          return jsonResponse({ data: { clients: { nodes: [guyClient] } } });
        }
        visitAttempts += 1;
        return jsonResponse({
          errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }],
          extensions: {
            cost: {
              requestedQueryCost: 10_001,
              actualQueryCost: 0,
              throttleStatus: {
                maximumAvailable: 10_000,
                currentlyAvailable: 10_000,
                restoreRate: 500,
              },
            },
          },
        });
      },
    });

    assert.equal(visitAttempts, 1);
    assert.equal(result.lookupStatus, 'error');
    assert.equal(result.canConfirm, false);
    assert.equal(result.hasAppointments, false);
    assert.match(result.message, /office verify/i);
    assert.equal(speechConfirmsAppointment(result.message), false);
  });
});

describe('scheduleLookupError', () => {
  it('never produces confirmation speech', () => {
    const result: ScheduleLookupResult = scheduleLookupError('down');
    assert.equal(result.canConfirm, false);
    assert.equal(speechConfirmsAppointment(result.message), false);
  });
});

describe('isOnOrAfterTodayPt', () => {
  it('includes a same-day PT visit and drops earlier calendar days', () => {
    assert.equal(isOnOrAfterTodayPt('2026-08-31T18:00:00.000Z', INCIDENT_NOW), true);
    assert.equal(isOnOrAfterTodayPt('2026-08-04T16:19:12.000Z', INCIDENT_NOW), false);
  });
});

describe('internal visits (Oct 17 "Shop Meeting - Anza" incident)', () => {
  const visit = (startAt: string, endAt: string, tech: string) => ({
    nodes: [{ startAt, endAt, allDay: false, assignedUsers: { nodes: [{ name: { full: tech } }] } }],
  });

  it('flags shop meetings and other internal titles, but not customer work', () => {
    for (const t of ['Shop Meeting - Anza', 'shop meeting', 'Staff Meeting', 'Safety meeting', 'Safety meeting Ramona', 'Meeting - Anza', 'Internal: yard cleanup', 'Tech training', 'Training: new hire', 'PTO - Cowin', 'Shop day']) {
      assert.equal(isInternalVisitTitle(t), true, t);
    }
    for (const t of ['Service Call', 'No water - pump', 'Pump replacement', 'Pressure tank swap', 'Well inspection', 'Meeting with client re: tank', null, '']) {
      assert.equal(isInternalVisitTitle(t), false, String(t));
    }
  });

  it('drops shop meetings, safety meetings, PTO and training, and keeps a client meeting', async () => {
    const dropped = ['Shop Meeting - Anza', 'Safety meeting', 'PTO - Cowin', 'Training: new hire'];
    const { result } = await handleCheckSchedule(GUY_PHONE, {
      accessToken: 'test-token',
      now: INCIDENT_NOW,
      fetchFn: mockJobber({
        client: guyClient,
        jobs: [
          ...dropped.map((title) => ({
            title,
            property: { address: { street1: '57174 Highway 371', city: 'Anza' } },
            visits: visit('2026-09-01T14:00:00.000Z', '2026-09-01T15:00:00.000Z', 'Cowin'),
          })),
          {
            title: 'Meeting with client re: tank',
            property: { address: { street1: '123 Well Rd', city: 'Ramona' } },
            visits: visit('2026-09-02T16:00:00.000Z', '2026-09-02T17:00:00.000Z', 'Brian Eads'),
          },
          {
            title: 'Service Call',
            property: { address: { street1: '9 Oak', city: 'Ramona' } },
            visits: {
              nodes: [{
                title: 'Shop Meeting - Anza',
                startAt: '2026-09-03T16:00:00.000Z',
                endAt: '2026-09-03T17:00:00.000Z',
                allDay: false,
                assignedUsers: { nodes: [{ name: { full: 'Cowin' } }] },
              }],
            },
          },
        ],
      }),
    });
    assert.equal(result.visits.length, 1);
    assert.equal(result.nextAppointment?.service, 'Meeting with client re: tank');
    assert.equal(/shop meeting|safety meeting|pto|training/i.test(JSON.stringify(result.visits)), false);
  });

  it('never returns a shop meeting as the caller\'s appointment', async () => {
    const { result } = await handleCheckSchedule(GUY_PHONE, {
      accessToken: 'test-token',
      now: INCIDENT_NOW,
      fetchFn: mockJobber({
        client: guyClient,
        jobs: [
          {
            title: 'Shop Meeting - Anza',
            createdAt: '2026-08-30T18:00:00.000Z',
            property: { address: { street1: '57174 Highway 371', city: 'Anza' } },
            visits: visit('2026-09-01T14:00:00.000Z', '2026-09-01T15:00:00.000Z', 'Cowin'),
          },
        ],
      }),
    });
    assert.equal(result.hasAppointments, false);
    assert.equal(result.canConfirm, false);
    assert.deepEqual(result.visits, []);
    assert.equal(/shop meeting/i.test(JSON.stringify(result)), false);
  });

  it('keeps the real visit when a shop meeting is also on the account', async () => {
    const { result } = await handleCheckSchedule(GUY_PHONE, {
      accessToken: 'test-token',
      now: INCIDENT_NOW,
      fetchFn: mockJobber({
        client: guyClient,
        jobs: [
          {
            title: 'Shop Meeting - Anza',
            property: { address: { street1: '57174 Highway 371', city: 'Anza' } },
            visits: visit('2026-09-01T14:00:00.000Z', '2026-09-01T15:00:00.000Z', 'Cowin'),
          },
          {
            title: 'Service Call',
            property: { address: { street1: '123 Well Rd', city: 'Ramona' } },
            visits: visit('2026-09-02T16:00:00.000Z', '2026-09-02T17:00:00.000Z', 'Brian Eads'),
          },
        ],
      }),
    });
    assert.equal(result.canConfirm, true);
    assert.equal(result.visits.length, 1);
    assert.equal(result.nextAppointment?.service, 'Service Call');
    assert.match(result.message, /September 2/);
  });
});

describe('earlierSlotsThan', () => {
  it('keeps only slots before the existing visit, earliest first, max 3', () => {
    const visit = { startAt: '2026-10-19T14:00:00.000Z' };
    const slots = [
      { startAt: '2026-10-20T15:00:00.000Z' },
      { startAt: '2026-10-19T13:00:00.000Z' },
      { startAt: '2026-10-19T12:00:00.000Z' },
      { startAt: 'bad' },
    ];
    assert.deepEqual(earlierSlotsThan(slots, visit).map((s) => s.startAt), [
      '2026-10-19T12:00:00.000Z',
      '2026-10-19T13:00:00.000Z',
    ]);
    assert.deepEqual(earlierSlotsThan(slots, { startAt: 'x' }), []);
  });
});

describe('well certification schedule guard', () => {
  it('does not look up or offer slots for an escrow well certification', async () => {
    let called = false;
    const { result } = await handleCheckSchedule(
      {
        phone: '7605550100',
        city: 'Ramona',
        address: '100 Well Rd',
        intent: 'book',
        notes: 'escrow well certification',
      },
      {
        accessToken: 'test-token',
        fetchFn: async () => {
          called = true;
          throw new Error('should not call Jobber');
        },
      },
    );
    assert.equal(called, false);
    assert.equal(result.mayBook, false);
    assert.equal(result.bookingBlockReason, 'well_certification');
    assert.deepEqual(result.openSlots, []);
    assert.match(result.bookingMessage || '', /\(760\) 496-4882/);
    assert.match(result.bookingMessage || '', /Oasisutilityservices@outlook.com/);
  });

  it('still looks up the board for a no-water repair', async () => {
    let called = false;
    const { result } = await handleCheckSchedule(
      { phone: GUY_PHONE, city: 'Ramona', intent: 'book', notes: 'no water' },
      {
        now: INCIDENT_NOW,
        accessToken: 'test-token',
        fetchFn: async (url, init) => {
          called = true;
          return mockJobber({ client: null })(url, init);
        },
      },
    );
    assert.equal(called, true);
    assert.notEqual(result.bookingBlockReason, 'well_certification');
  });
});
