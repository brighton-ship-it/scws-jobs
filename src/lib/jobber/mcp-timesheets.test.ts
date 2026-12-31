import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  LIST_TIMESHEET_ENTRIES_QUERY,
  LIST_TIMESHEET_PAGE_SIZE,
  LIST_TIMESHEET_SORT,
  aggregateTimesheetEmployees,
  assertReadOnlyTimesheetQuery,
  buildTimesheetFilter,
  listTimesheetEntries,
  resolveTimesheetWindow,
  summarizeTimesheetEntry,
  timesheetBoundToIso,
  timesheetUserId,
  type TimesheetEntrySummary,
} from './mcp-timesheets.ts';

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function entry(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ts-1',
    startAt: '2026-12-26T16:00:00Z',
    endAt: '2026-12-27T00:00:00Z',
    duration: 28800,
    finalDuration: 28800,
    ticking: false,
    approved: true,
    label: 'Job',
    note: 'Pump swap',
    user: { id: 'user-1', name: { full: 'Brighton Scala', first: 'Brighton', last: 'Scala' } },
    job: { id: 'job-1', jobNumber: 3599, title: 'Well inspection' },
    approvedBy: { id: 'user-admin', name: { full: 'Office Admin' } },
    paidBy: null,
    ...overrides,
  };
}

function page(
  nodes: unknown[],
  pageInfo: { hasNextPage: boolean; endCursor: string | null } = { hasNextPage: false, endCursor: null },
  totalCount = nodes.length
) {
  return jsonResponse({
    data: { timeSheetEntries: { nodes, pageInfo, totalCount } },
  });
}

describe('timesheet query', () => {
  it('selects payroll fields and no mutation', () => {
    assertReadOnlyTimesheetQuery(LIST_TIMESHEET_ENTRIES_QUERY);
    assert.match(LIST_TIMESHEET_ENTRIES_QUERY, /timeSheetEntries\(first: \$first, after: \$after, filter: \$filter, sort: \$sort\)/);
    assert.match(LIST_TIMESHEET_ENTRIES_QUERY, /finalDuration/);
    assert.match(LIST_TIMESHEET_ENTRIES_QUERY, /approvedBy/);
    assert.match(LIST_TIMESHEET_ENTRIES_QUERY, /paidBy/);
    assert.match(LIST_TIMESHEET_ENTRIES_QUERY, /job \{ id jobNumber title \}/);
    assert.doesNotMatch(LIST_TIMESHEET_ENTRIES_QUERY, /\bmutation\b/);
    assert.doesNotMatch(LIST_TIMESHEET_ENTRIES_QUERY, /payable/);
    assert.throws(() => assertReadOnlyTimesheetQuery('mutation { timeSheetEntryCreate }'), /read-only/);
  });
});

describe('timesheet date window', () => {
  it('reads a Saturday-Friday pay period as America/Los_Angeles midnights', () => {
    const window = resolveTimesheetWindow({ startDate: '2026-12-26', endDate: '2027-01-01' });
    assert.equal(window.timezone, 'America/Los_Angeles');
    assert.equal(window.after, '2026-12-26T08:00:00.000Z');
    assert.equal(window.before, '2027-01-02T08:00:00.000Z');
    assert.equal(window.startDate, '2026-12-26');
    assert.equal(window.endDate, '2027-01-01');
  });

  it('treats date-only after/before the same way, with before exclusive of the next midnight', () => {
    const window = resolveTimesheetWindow({ after: '2026-12-26', before: '2027-01-01' });
    assert.equal(window.after, '2026-12-26T08:00:00.000Z');
    assert.equal(window.before, '2027-01-02T08:00:00.000Z');
  });

  it('keeps an explicit ISO window and reports the Los Angeles dates it covers', () => {
    const window = resolveTimesheetWindow({
      after: '2026-12-26T08:00:00Z',
      before: '2027-01-02T08:00:00Z',
    });
    assert.equal(window.after, '2026-12-26T08:00:00.000Z');
    assert.equal(window.before, '2027-01-02T08:00:00.000Z');
    assert.equal(window.startDate, '2026-12-26');
    assert.equal(window.endDate, '2027-01-01');
  });

  it('reads a zone-less datetime as Los Angeles wall time', () => {
    assert.equal(timesheetBoundToIso('2026-12-26T09:30', 'after'), '2026-12-26T09:30:00-08:00');
  });

  it('rejects a mixed or inverted window', () => {
    assert.throws(() => resolveTimesheetWindow({ startDate: '2026-12-26' }), /both required/);
    assert.throws(
      () => resolveTimesheetWindow({ startDate: '2026-12-26', endDate: '2027-01-01', after: '2026-12-26T08:00:00Z' }),
      /not both/
    );
    assert.throws(
      () => resolveTimesheetWindow({ after: '2027-01-02T08:00:00Z', before: '2026-12-26T08:00:00Z' }),
      /before must be after/
    );
  });
});

describe('timesheet filter', () => {
  it('sends startAt range and assignedTo for the employee filter', () => {
    const window = resolveTimesheetWindow({ startDate: '2026-12-26', endDate: '2027-01-01' });
    assert.deepEqual(buildTimesheetFilter({ window, userId: 'user-1', isApproved: true }), {
      startAt: { after: window.after, before: window.before },
      assignedTo: 'user-1',
      isApproved: true,
    });
    assert.equal(timesheetUserId({ userId: 'user-1' }), 'user-1');
    assert.equal(timesheetUserId({ assignedTo: 'user-2' }), 'user-2');
    assert.throws(() => timesheetUserId({ userId: 'user-1', assignedTo: 'user-2' }), /same user id/);
  });
});

describe('timesheet aggregation', () => {
  it('totals hours per employee with a Los Angeles daily breakdown and a 40-hour split', () => {
    const saturday = summarizeTimesheetEntry(
      entry({
        id: 'ts-sat',
        startAt: '2026-12-26T16:00:00Z',
        finalDuration: 8 * 3600,
      })
    );
    const mondayLong = summarizeTimesheetEntry(
      entry({
        id: 'ts-mon',
        startAt: '2026-12-28T16:00:00Z',
        finalDuration: 10 * 3600,
      })
    );
    const overnight = summarizeTimesheetEntry(
      entry({
        id: 'ts-night',
        startAt: '2026-12-30T06:00:00Z',
        endAt: '2026-12-30T10:00:00Z',
        finalDuration: 4 * 3600,
      })
    );
    const other = summarizeTimesheetEntry(
      entry({
        id: 'ts-other',
        startAt: '2026-12-27T17:00:00Z',
        finalDuration: 6 * 3600,
        user: { id: 'user-2', name: { full: 'Damien Crew' } },
        approved: false,
        paidBy: { id: 'user-admin', name: { full: 'Office Admin' } },
      })
    );
    assert.ok(saturday && mondayLong && overnight && other);
    assert.equal(saturday.startDate, '2026-12-26');
    assert.equal(overnight.startDate, '2026-12-29');
    assert.equal(other.paid, true);
    assert.equal(saturday.durationHours, 8);
    assert.equal(saturday.durationMinutes, 480);

    const employees = aggregateTimesheetEmployees([saturday, mondayLong, overnight, other]);
    assert.equal(employees.length, 2);
    const brighton = employees.find((row) => row.userId === 'user-1');
    const damien = employees.find((row) => row.userId === 'user-2');
    assert.ok(brighton && damien);
    assert.equal(brighton.entryCount, 3);
    assert.equal(brighton.totalHours, 22);
    assert.equal(brighton.regularHours, 22);
    assert.equal(brighton.overtimeHours, 0);
    assert.deepEqual(
      brighton.days.map((day) => [day.date, day.hours, day.hoursOver8]),
      [
        ['2026-12-26', 8, 0],
        ['2026-12-28', 10, 2],
        ['2026-12-29', 4, 0],
      ]
    );
    assert.equal(damien.totalHours, 6);
    assert.equal(damien.days[0]?.date, '2026-12-27');
  });

  it('splits weekly hours over 40 into overtime for review', () => {
    const entries: TimesheetEntrySummary[] = [];
    for (let day = 0; day < 5; day += 1) {
      const summary = summarizeTimesheetEntry(
        entry({
          id: `ts-${day}`,
          startAt: `2026-12-${26 + day}T16:00:00Z`,
          finalDuration: 9 * 3600,
        })
      );
      assert.ok(summary);
      entries.push(summary);
    }
    const [brighton] = aggregateTimesheetEmployees(entries);
    assert.equal(brighton.totalHours, 45);
    assert.equal(brighton.regularHours, 40);
    assert.equal(brighton.overtimeHours, 5);
  });
});

describe('listTimesheetEntries', () => {
  it('pages timeSheetEntries, filters the pay period, and returns employee totals', async () => {
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = String(init?.body || '');
      bodies.push(body);
      const parsed = JSON.parse(body) as {
        query?: string;
        variables?: { first?: number; after?: string | null; filter?: { startAt?: { after?: string; before?: string }; assignedTo?: string } };
      };
      assert.equal(/\bmutation\b/.test(parsed.query || ''), false);
      assert.match(parsed.query || '', /timeSheetEntries/);
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('X-JOBBER-GRAPHQL-VERSION'), '2025-04-16');
      assert.equal(parsed.variables?.first, LIST_TIMESHEET_PAGE_SIZE);
      assert.deepEqual(parsed.variables?.filter?.startAt, {
        after: '2026-12-26T08:00:00.000Z',
        before: '2027-01-02T08:00:00.000Z',
      });
      if (!parsed.variables?.after) {
        return page(
          [
            entry({ id: 'ts-1', startAt: '2026-12-26T16:00:00Z', finalDuration: 8 * 3600 }),
            entry({
              id: 'ts-out',
              startAt: '2027-01-02T08:00:00Z',
              finalDuration: 3600,
            }),
          ],
          { hasNextPage: true, endCursor: 'cursor-2' },
          3
        );
      }
      assert.equal(parsed.variables.after, 'cursor-2');
      return page(
        [
          entry({
            id: 'ts-2',
            startAt: '2026-12-28T16:00:00Z',
            finalDuration: 9 * 3600,
            user: { id: 'user-2', name: { full: 'Damien Crew' } },
          }),
        ],
        { hasNextPage: false, endCursor: null },
        3
      );
    };

    const listed = await listTimesheetEntries(
      { startDate: '2026-12-26', endDate: '2027-01-01' },
      { fetchImpl, token: 'test' }
    );
    assert.equal(bodies.length, 2);
    assert.equal(listed.count, 2);
    assert.equal(listed.truncated, false);
    assert.equal(listed.nextCursor, null);
    assert.equal(listed.pages, 2);
    assert.equal(listed.entries.map((row) => row.id).join(','), 'ts-1,ts-2');
    assert.equal(listed.employees.length, 2);
    assert.equal(listed.totals.totalHours, 17);
    const firstCall = JSON.parse(bodies[0]) as { variables: { sort: unknown } };
    assert.deepEqual(firstCall.variables.sort, LIST_TIMESHEET_SORT);
  });

  it('sends assignedTo and stops with nextCursor when maxPages is reached', async () => {
    const fetchImpl: typeof fetch = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body || '')) as {
        variables?: { filter?: { assignedTo?: string }; after?: string | null };
      };
      assert.equal(parsed.variables?.filter?.assignedTo, 'user-1');
      return page([entry()], { hasNextPage: true, endCursor: 'more' }, 80);
    };
    const listed = await listTimesheetEntries(
      {
        after: '2026-12-26T08:00:00Z',
        before: '2027-01-02T08:00:00Z',
        userId: 'user-1',
        maxPages: 1,
      },
      { fetchImpl, token: 'test' }
    );
    assert.equal(listed.truncated, true);
    assert.equal(listed.nextCursor, 'more');
    assert.equal(listed.userId, 'user-1');
    assert.equal(listed.count, 1);
  });

  it('explains a timesheet permission error', async () => {
    const fetchImpl: typeof fetch = async () =>
      jsonResponse({
        errors: [{ message: 'The field timeSheetEntries on an object of type Query was hidden due to permissions' }],
      });
    await assert.rejects(
      () =>
        listTimesheetEntries(
          { startDate: '2026-12-26', endDate: '2027-01-01' },
          { fetchImpl, token: 'test' }
        ),
      /Timesheets read scope/
    );
  });
});
