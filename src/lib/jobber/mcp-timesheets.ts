/**
 * Read-only Jobber timesheet list for weekly payroll prep.
 *
 * Schema (public introspection, hightreequency/jobberschema,
 * extensions.versioning.version 2025-01-20). The gateway still sends
 * X-JOBBER-GRAPHQL-VERSION 2025-04-16. The 2025-04-16 changelog does not
 * add, remove, or retype timeSheetEntries or TimeSheetEntry. This module
 * does not introspect production and does not refresh OAuth tokens.
 *
 * Query.timeSheetEntries(first, after, filter, sort) is the account-wide
 * list. Query.timeSheetEntry(id) loads one entry. There is no timesheet
 * mutation on the 2025-01-20 Mutation type.
 *
 * TimeSheetEntriesFilterAttributes on that schema:
 * - startAt / createdAt / updatedAt: Iso8601DateTimeRangeInput { after, before, eq }
 * - assignedTo: EncodedId (the employee filter; there is no userId field)
 * - isApproved, currentUserOnly, activeOnDate
 *
 * TimeSheetEntry fields used: id, startAt, endAt, duration, finalDuration,
 * ticking, approved, approvedBy, paidBy, label, note, user { id name },
 * job { id jobNumber title }. finalDuration and duration are Seconds.
 * payable and timeSheetCategory are on later public docs and are not on
 * the 2025-01-20 TimeSheetEntry, so they are not selected. Paid status is
 * paidBy: a present user means Jobber recorded who marked the entry paid.
 *
 * Date-only bounds and zone-less datetimes are America/Los_Angeles.
 * A date-only end is the next Los Angeles midnight, and the returned
 * window is [after, before). Sort is START_AT ascending.
 *
 * This module does not create, edit, approve, or mark timesheets paid.
 */

import {
  assertNoJobberErrors,
  jobberGraphql,
  type JobberGraphqlResult,
} from './client.ts';
import {
  SHOP_TIMEZONE,
  instantInTimeZone,
  shopWallTimeToIso8601,
  toShopLocalDateTime,
} from './mcp-schedule.ts';
import type { JobberDeps } from './quotes.ts';

export const LIST_TIMESHEET_PAGE_SIZE = 50;
export const LIST_TIMESHEET_MAX_PAGE_SIZE = 100;
export const LIST_TIMESHEET_DEFAULT_MAX_PAGES = 20;
export const LIST_TIMESHEET_MAX_PAGES = 40;
export const TIMESHEET_WEEKLY_REGULAR_HOURS = 40;
export const TIMESHEET_DAILY_REGULAR_HOURS = 8;

const DATE_ONLY = /^(\d{4}-\d{2}-\d{2})$/;
const READ_ONLY_TIMESHEET_QUERY =
  /\bmutation\b|timeSheetEntryCreate|timeSheetEntryEdit|timeSheetEntryDelete|timesheetCreate|timesheetEdit|timesheetDelete/i;

export const LIST_TIMESHEET_ENTRIES_QUERY = `
  query McpListTimesheetEntries(
    $first: Int!
    $after: String
    $filter: TimeSheetEntriesFilterAttributes
    $sort: [TimeSheetEntriesSortAttributes!]
  ) {
    timeSheetEntries(first: $first, after: $after, filter: $filter, sort: $sort) {
      nodes {
        id
        startAt
        endAt
        duration
        finalDuration
        ticking
        approved
        label
        note
        user { id name { full first last } }
        job { id jobNumber title }
        approvedBy { id name { full first last } }
        paidBy { id name { full first last } }
      }
      pageInfo { hasNextPage endCursor }
      totalCount
    }
  }
`;

export const LIST_TIMESHEET_SORT = [{ field: 'START_AT', direction: 'ASCENDING' }] as const;

export type TimesheetRangeInput = {
  after?: string | null;
  before?: string | null;
  startDate?: string | null;
  endDate?: string | null;
};

export type TimesheetWindow = {
  after: string;
  before: string;
  timezone: typeof SHOP_TIMEZONE;
  startDate: string;
  endDate: string;
};

export type TimeSheetEntriesFilter = {
  startAt: { after: string; before: string };
  assignedTo?: string;
  isApproved?: boolean;
};

export type ListTimesheetEntriesInput = TimesheetRangeInput & {
  userId?: string | null;
  assignedTo?: string | null;
  isApproved?: boolean | null;
  first?: number | null;
  cursor?: string | null;
  afterCursor?: string | null;
  maxPages?: number | null;
};

type PersonName = {
  full?: string | null;
  first?: string | null;
  last?: string | null;
};

type RawUser = {
  id?: string | null;
  name?: string | PersonName | null;
};

type RawTimesheetNode = {
  id?: string | null;
  startAt?: string | null;
  endAt?: string | null;
  duration?: number | null;
  finalDuration?: number | null;
  ticking?: boolean | null;
  approved?: boolean | null;
  label?: string | null;
  note?: string | null;
  user?: RawUser | null;
  job?: { id?: string | null; jobNumber?: string | number | null; title?: string | null } | null;
  approvedBy?: RawUser | null;
  paidBy?: RawUser | null;
};

type TimesheetConnection = {
  nodes?: Array<RawTimesheetNode | null> | null;
  pageInfo?: { hasNextPage?: boolean | null; endCursor?: string | null } | null;
  totalCount?: number | null;
};

export type TimesheetPerson = {
  id: string;
  name: string | null;
};

export type TimesheetEntrySummary = {
  id: string;
  userId: string | null;
  userName: string | null;
  startAt: string;
  endAt: string | null;
  startDate: string;
  durationSeconds: number;
  durationMinutes: number;
  durationHours: number;
  liveDurationSeconds: number | null;
  ticking: boolean;
  label: string | null;
  note: string | null;
  approved: boolean;
  approvedBy: TimesheetPerson | null;
  paid: boolean;
  paidBy: TimesheetPerson | null;
  job: { id: string | null; jobNumber: string | number | null; title: string | null } | null;
};

export type TimesheetDayBreakdown = {
  date: string;
  hours: number;
  minutes: number;
  entryCount: number;
  hoursOver8: number;
};

export type TimesheetEmployeeSummary = {
  userId: string | null;
  userName: string | null;
  entryCount: number;
  tickingCount: number;
  totalSeconds: number;
  totalMinutes: number;
  totalHours: number;
  regularHours: number;
  overtimeHours: number;
  days: TimesheetDayBreakdown[];
};

export type ListTimesheetEntriesResult = {
  timezone: typeof SHOP_TIMEZONE;
  window: TimesheetWindow;
  userId: string | null;
  isApproved: boolean | null;
  count: number;
  totalCount: number | null;
  truncated: boolean;
  nextCursor: string | null;
  pages: number;
  entries: TimesheetEntrySummary[];
  employees: TimesheetEmployeeSummary[];
  totals: {
    entryCount: number;
    tickingCount: number;
    totalSeconds: number;
    totalMinutes: number;
    totalHours: number;
    employeeCount: number;
  };
};

function graphql(
  query: string,
  variables: Record<string, unknown>,
  deps?: JobberDeps
): Promise<JobberGraphqlResult> {
  assertReadOnlyTimesheetQuery(query);
  return jobberGraphql(query, variables, {
    token: deps?.token,
    fetchImpl: deps?.fetchImpl,
    env: deps?.env,
  });
}

export function assertReadOnlyTimesheetQuery(query: string): void {
  if (READ_ONLY_TIMESHEET_QUERY.test(query)) {
    throw new Error('Timesheet list is read-only');
  }
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function personName(name: RawUser['name']): string | null {
  if (!name) return null;
  if (typeof name === 'string') return name.trim() || null;
  if (typeof name.full === 'string' && name.full.trim()) return name.full;
  const joined = [name.first, name.last]
    .filter((part): part is string => Boolean(part && part.trim()))
    .join(' ');
  return joined || null;
}

function summarizePerson(user: RawUser | null | undefined): TimesheetPerson | null {
  if (!user?.id) return null;
  return { id: user.id, name: personName(user.name) };
}

function roundHours(seconds: number): number {
  return Math.round((seconds / 3600) * 10000) / 10000;
}

function roundMinutes(seconds: number): number {
  return Math.round((seconds / 60) * 100) / 100;
}

function addCalendarDays(ymd: string, days: number): string {
  const [year, month, day] = ymd.split('-').map((part) => Number(part));
  const next = new Date(Date.UTC(year, month - 1, day + days));
  return next.toISOString().slice(0, 10);
}

function laMidnightIso(ymd: string): string {
  return shopWallTimeToIso8601({ date: ymd, time: '00:00:00', timezone: SHOP_TIMEZONE });
}

/**
 * Convert one bound to an ISO instant.
 * YYYY-MM-DD is that America/Los_Angeles calendar day's midnight.
 * A zone-less datetime is America/Los_Angeles wall time.
 */
export function timesheetBoundToIso(value: string, field: string, endOfDate = false): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${field} is required`);
  const dateOnly = DATE_ONLY.exec(trimmed);
  if (dateOnly) {
    const ymd = endOfDate ? addCalendarDays(dateOnly[1], 1) : dateOnly[1];
    return laMidnightIso(ymd);
  }
  const local = toShopLocalDateTime(trimmed, field);
  return shopWallTimeToIso8601(local);
}

export function resolveTimesheetWindow(input: TimesheetRangeInput): TimesheetWindow {
  const startDate = input.startDate?.trim() || '';
  const endDate = input.endDate?.trim() || '';
  const afterRaw = input.after?.trim() || '';
  const beforeRaw = input.before?.trim() || '';

  let after: string;
  let before: string;

  if (startDate || endDate) {
    if (!startDate || !endDate) {
      throw new Error('startDate and endDate are both required for a Los Angeles calendar window');
    }
    if (!DATE_ONLY.test(startDate) || !DATE_ONLY.test(endDate)) {
      throw new Error('startDate and endDate must be YYYY-MM-DD');
    }
    if (afterRaw || beforeRaw) {
      throw new Error('Pass startDate/endDate or after/before, not both');
    }
    after = timesheetBoundToIso(startDate, 'startDate');
    before = timesheetBoundToIso(endDate, 'endDate', true);
  } else {
    if (!afterRaw || !beforeRaw) {
      throw new Error('after and before are required (ISO timestamps or YYYY-MM-DD), or pass startDate and endDate');
    }
    after = timesheetBoundToIso(afterRaw, 'after');
    before = DATE_ONLY.test(beforeRaw)
      ? timesheetBoundToIso(beforeRaw, 'before', true)
      : timesheetBoundToIso(beforeRaw, 'before');
  }

  const afterMs = Date.parse(after);
  const beforeMs = Date.parse(before);
  if (!Number.isFinite(afterMs) || !Number.isFinite(beforeMs)) {
    throw new Error('Timesheet window bounds must be valid datetimes');
  }
  if (beforeMs <= afterMs) {
    throw new Error('before must be after after');
  }

  const startLocal = instantInTimeZone(new Date(afterMs), SHOP_TIMEZONE);
  const endInclusive = instantInTimeZone(new Date(beforeMs - 1), SHOP_TIMEZONE);
  return {
    after: new Date(afterMs).toISOString(),
    before: new Date(beforeMs).toISOString(),
    timezone: SHOP_TIMEZONE,
    startDate: startLocal.date,
    endDate: endInclusive.date,
  };
}

export function timesheetUserId(input: { userId?: string | null; assignedTo?: string | null }): string | null {
  const userId = input.userId?.trim() || '';
  const assignedTo = input.assignedTo?.trim() || '';
  if (userId && assignedTo && userId !== assignedTo) {
    throw new Error('userId and assignedTo must be the same user id when both are passed');
  }
  return userId || assignedTo || null;
}

export function buildTimesheetFilter(input: {
  window: TimesheetWindow;
  userId?: string | null;
  isApproved?: boolean | null;
}): TimeSheetEntriesFilter {
  const filter: TimeSheetEntriesFilter = {
    startAt: { after: input.window.after, before: input.window.before },
  };
  const userId = input.userId?.trim() || '';
  if (userId) filter.assignedTo = userId;
  if (typeof input.isApproved === 'boolean') filter.isApproved = input.isApproved;
  return filter;
}

export function timesheetPageSize(first?: number | null): number {
  if (first == null || !Number.isFinite(first) || first < 1) return LIST_TIMESHEET_PAGE_SIZE;
  return Math.min(Math.floor(first), LIST_TIMESHEET_MAX_PAGE_SIZE);
}

export function timesheetMaxPages(maxPages?: number | null): number {
  if (maxPages == null || !Number.isFinite(maxPages) || maxPages < 1) {
    return LIST_TIMESHEET_DEFAULT_MAX_PAGES;
  }
  return Math.min(Math.floor(maxPages), LIST_TIMESHEET_MAX_PAGES);
}

function inWindow(startAt: string, window: TimesheetWindow): boolean {
  const startMs = Date.parse(startAt);
  if (!Number.isFinite(startMs)) return false;
  return startMs >= Date.parse(window.after) && startMs < Date.parse(window.before);
}

export function summarizeTimesheetEntry(node: RawTimesheetNode | null | undefined): TimesheetEntrySummary | null {
  if (!node?.id || !node.startAt) return null;
  const seconds =
    typeof node.finalDuration === 'number' && Number.isFinite(node.finalDuration)
      ? Math.max(0, node.finalDuration)
      : 0;
  const live =
    typeof node.duration === 'number' && Number.isFinite(node.duration) ? Math.max(0, node.duration) : null;
  const user = summarizePerson(node.user);
  const paidBy = summarizePerson(node.paidBy);
  const startLocal = instantInTimeZone(new Date(node.startAt), SHOP_TIMEZONE);
  return {
    id: node.id,
    userId: user?.id ?? null,
    userName: user?.name ?? null,
    startAt: node.startAt,
    endAt: nullableString(node.endAt),
    startDate: startLocal.date,
    durationSeconds: seconds,
    durationMinutes: roundMinutes(seconds),
    durationHours: roundHours(seconds),
    liveDurationSeconds: live,
    ticking: node.ticking === true,
    label: nullableString(node.label),
    note: nullableString(node.note),
    approved: node.approved === true,
    approvedBy: summarizePerson(node.approvedBy),
    paid: Boolean(paidBy),
    paidBy,
    job: node.job
      ? {
          id: nullableString(node.job.id),
          jobNumber: node.job.jobNumber ?? null,
          title: nullableString(node.job.title),
        }
      : null,
  };
}

export function aggregateTimesheetEmployees(entries: TimesheetEntrySummary[]): TimesheetEmployeeSummary[] {
  type DayAcc = { date: string; seconds: number; entryCount: number };
  type EmployeeAcc = {
    userId: string | null;
    userName: string | null;
    entryCount: number;
    tickingCount: number;
    totalSeconds: number;
    dayMap: Map<string, DayAcc>;
  };
  const byUser = new Map<string, EmployeeAcc>();

  for (const entry of entries) {
    const key = entry.userId || `unknown:${entry.userName || 'unassigned'}`;
    let row = byUser.get(key);
    if (!row) {
      row = {
        userId: entry.userId,
        userName: entry.userName,
        entryCount: 0,
        tickingCount: 0,
        totalSeconds: 0,
        dayMap: new Map(),
      };
      byUser.set(key, row);
    }
    if (!row.userName && entry.userName) row.userName = entry.userName;
    row.entryCount += 1;
    if (entry.ticking) row.tickingCount += 1;
    row.totalSeconds += entry.durationSeconds;

    let day = row.dayMap.get(entry.startDate);
    if (!day) {
      day = { date: entry.startDate, seconds: 0, entryCount: 0 };
      row.dayMap.set(entry.startDate, day);
    }
    day.entryCount += 1;
    day.seconds += entry.durationSeconds;
  }

  return Array.from(byUser.values())
    .map((row) => {
      const days = Array.from(row.dayMap.values())
        .sort((a, b) => a.date.localeCompare(b.date))
        .map((day) => {
          const hours = roundHours(day.seconds);
          return {
            date: day.date,
            hours,
            minutes: roundMinutes(day.seconds),
            entryCount: day.entryCount,
            hoursOver8: Math.max(0, Math.round((hours - TIMESHEET_DAILY_REGULAR_HOURS) * 10000) / 10000),
          };
        });
      const totalHours = roundHours(row.totalSeconds);
      return {
        userId: row.userId,
        userName: row.userName,
        entryCount: row.entryCount,
        tickingCount: row.tickingCount,
        totalSeconds: row.totalSeconds,
        totalMinutes: roundMinutes(row.totalSeconds),
        totalHours,
        regularHours: Math.min(totalHours, TIMESHEET_WEEKLY_REGULAR_HOURS),
        overtimeHours: Math.max(0, Math.round((totalHours - TIMESHEET_WEEKLY_REGULAR_HOURS) * 10000) / 10000),
        days,
      };
    })
    .sort((a, b) => (a.userName || '').localeCompare(b.userName || '') || (a.userId || '').localeCompare(b.userId || ''));
}

function permissionHint(message: string): string {
  if (/permission|hidden/i.test(message)) {
    return `${message} The Jobber app needs the Timesheets read scope, then a re-authorization. This gateway does not change OAuth scopes.`;
  }
  return message;
}

export async function listTimesheetEntries(
  input: ListTimesheetEntriesInput,
  deps?: JobberDeps
): Promise<ListTimesheetEntriesResult> {
  const window = resolveTimesheetWindow(input);
  const userId = timesheetUserId(input);
  const isApproved = typeof input.isApproved === 'boolean' ? input.isApproved : null;
  const filter = buildTimesheetFilter({ window, userId, isApproved });
  const pageSize = timesheetPageSize(input.first);
  const maxPages = timesheetMaxPages(input.maxPages);
  const entries: TimesheetEntrySummary[] = [];
  const seen = new Set<string>();
  let cursor = input.cursor?.trim() || input.afterCursor?.trim() || null;
  let truncated = false;
  let nextCursor: string | null = null;
  let pages = 0;
  let totalCount: number | null = null;

  try {
    for (let page = 0; page < maxPages; page += 1) {
      const result = await graphql(
        LIST_TIMESHEET_ENTRIES_QUERY,
        { first: pageSize, after: cursor, filter, sort: LIST_TIMESHEET_SORT },
        deps
      );
      assertNoJobberErrors(result, 'timeSheetEntries');
      pages += 1;
      const connection = result.data?.timeSheetEntries as TimesheetConnection | undefined;
      if (typeof connection?.totalCount === 'number') totalCount = connection.totalCount;
      for (const node of connection?.nodes ?? []) {
        const summary = summarizeTimesheetEntry(node);
        if (!summary) continue;
        if (!inWindow(summary.startAt, window)) continue;
        if (userId && summary.userId && summary.userId !== userId) continue;
        if (isApproved != null && summary.approved !== isApproved) continue;
        if (seen.has(summary.id)) continue;
        seen.add(summary.id);
        entries.push(summary);
      }
      const pageInfo = connection?.pageInfo;
      const hasNext = Boolean(pageInfo?.hasNextPage && pageInfo.endCursor);
      if (!hasNext) {
        truncated = false;
        nextCursor = null;
        break;
      }
      cursor = pageInfo?.endCursor ?? null;
      nextCursor = cursor;
      if (page === maxPages - 1) {
        truncated = true;
        break;
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(permissionHint(message));
  }

  const employees = aggregateTimesheetEmployees(entries);
  const totalSeconds = entries.reduce((sum, entry) => sum + entry.durationSeconds, 0);
  const tickingCount = entries.reduce((sum, entry) => sum + (entry.ticking ? 1 : 0), 0);

  return {
    timezone: SHOP_TIMEZONE,
    window,
    userId,
    isApproved,
    count: entries.length,
    totalCount,
    truncated,
    nextCursor: truncated ? nextCursor : null,
    pages,
    entries,
    employees,
    totals: {
      entryCount: entries.length,
      tickingCount,
      totalSeconds,
      totalMinutes: roundMinutes(totalSeconds),
      totalHours: roundHours(totalSeconds),
      employeeCount: employees.length,
    },
  };
}
