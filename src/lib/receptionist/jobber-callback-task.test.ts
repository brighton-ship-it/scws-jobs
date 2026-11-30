import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { CreateTaskInput, CreateTaskResult } from '../jobber/mcp-task-create.ts';
import {
  callbackTaskSchedule,
  callbackTaskTitle,
  jobberIdsFromMessages,
  matchCallerJobberLink,
  notesHaveCallbackTask,
  pickCallbackAssignee,
  runJobberCallback,
  type JobberCallbackInput,
} from './jobber-callback-task.ts';

const BRIAN = { id: 'user-brian', name: 'Brian Schroeder', email: 'bschroeder@scwellservice.com' };
const DAMIAN = { id: 'user-damian', name: 'Damian Famania', email: 'damian@scwellservice.com' };
const TRAVIS = { id: 'user-travis', name: 'Travis C Sego', email: 'travis@scwellservice.com' };
const DOUG = { id: 'Z2lkOi8vSm9iYmVyL1VzZXIvMjg5NzE4Mg==', name: 'Doug Pollack', email: 'doug@example.com' };
const USERS = [TRAVIS, DOUG, BRIAN, DAMIAN];

const TUE_3PM = new Date('2026-12-01T23:00:00.000Z');
const TUE_630PM = new Date('2026-12-02T02:30:00.000Z');
const SAT_10AM = new Date('2026-11-28T18:00:00.000Z');
const FRI_5PM = new Date('2026-11-28T01:00:00.000Z');
const MON_630AM = new Date('2026-11-30T14:30:00.000Z');
const MON_7AM = new Date('2026-11-30T15:00:00.000Z');

function input(over: Partial<JobberCallbackInput> = {}): JobberCallbackInput {
  return {
    vapiCallId: 'call-judy',
    phone: '7604642824',
    name: 'Judy Moon',
    city: 'Desert Hot Springs',
    reason: 'no water',
    summary: 'No water at the house.',
    workText: 'Service Call',
    emergency: false,
    lateTech: false,
    needsFollowUp: true,
    booked: false,
    testCall: false,
    now: TUE_3PM,
    clientId: 'client-judy',
    propertyId: 'prop-judy',
    notes: null,
    ...over,
  };
}

function harness(users = USERS) {
  const calls: CreateTaskInput[] = [];
  const createTask = async (task: CreateTaskInput): Promise<CreateTaskResult> => {
    calls.push(task);
    return {
      status: 'created',
      dryRun: false,
      notified: false,
      emailAssignments: false,
      mutation: 'taskCreate',
      id: `task-${calls.length}`,
      title: task.title,
      instructions: task.instructions,
      assignees: [{ id: task.assigneeIds[0], name: null }],
      client: null,
      property: null,
      startAt: task.startAt,
      endAt: task.endAt,
      userErrors: [],
      readError: null,
      audit: { console: true, supabase: false },
    };
  };
  return {
    calls,
    deps: {
      listUsers: async () => ({ users, truncated: false }),
      createTask,
    },
  };
}

describe('jobber callback schedule', () => {
  it('uses the current time on a business day between 7 AM and 5 PM Pacific', () => {
    const open = callbackTaskSchedule(TUE_3PM);
    assert.equal(open.startAt, '2026-12-01T15:00:00');
    assert.equal(open.endAt, '2026-12-01T15:30:00');
    assert.equal(callbackTaskSchedule(MON_7AM).startAt, '2026-11-30T07:00:00');
  });

  it('waits until 8:00 AM on the next business morning after hours and on weekends', async () => {
    assert.equal(callbackTaskSchedule(TUE_630PM).startAt, '2026-12-02T08:00:00');
    assert.equal(callbackTaskSchedule(TUE_630PM).endAt, '2026-12-02T08:30:00');
    assert.equal(callbackTaskSchedule(SAT_10AM).startAt, '2026-11-30T08:00:00');
    assert.equal(callbackTaskSchedule(FRI_5PM).startAt, '2026-11-30T08:00:00');
    assert.equal(callbackTaskSchedule(MON_630AM).startAt, '2026-11-30T08:00:00');
    const { calls, deps } = harness();
    const result = await runJobberCallback(input({ now: SAT_10AM, vapiCallId: 'call-weekend' }), deps);
    assert.equal(result.status, 'created');
    assert.equal(calls[0]?.startAt, '2026-11-30T08:00:00');
    assert.equal(calls[0]?.endAt, '2026-11-30T08:30:00');
  });
});

describe('jobber callback assignee', () => {
  it('sends pump, certification, and WCR work to Brian, and new drill, deepen, or abandon to Damian', async () => {
    const cases: Array<[string, string]> = [
      ['pump and piping install on a new well', BRIAN.id],
      ['pump install on a new well', BRIAN.id],
      ['wiring on a new well', BRIAN.id],
      ['well certification', BRIAN.id],
      ['WCR request', BRIAN.id],
      ['New Well Drilling', DAMIAN.id],
      ['Deepen Existing Well', DAMIAN.id],
      ['Abandon well', DAMIAN.id],
    ];
    for (const [workText, assigneeId] of cases) {
      const { calls, deps } = harness();
      const result = await runJobberCallback(input({ workText, reason: workText, city: 'Ramona' }), deps);
      assert.equal(result.status, 'created', workText);
      assert.equal(calls[0]?.assigneeIds[0], assigneeId, workText);
      assert.equal(calls[0]?.dryRun, false);
      assert.deepEqual(calls[0]?.assigneeIds, [assigneeId]);
    }
  });

  it('never assigns Travis or Doug Pollack', () => {
    const refused = pickCallbackAssignee(
      [{ id: DOUG.id, name: 'Brian Schroeder', email: 'bschroeder@scwellservice.com' }],
      { name: 'Brian Schroeder', email: 'bschroeder@scwellservice.com' },
    );
    assert.ok('error' in refused);
    const missing = pickCallbackAssignee([TRAVIS, DOUG], { name: 'Brian Schroeder', email: 'bschroeder@scwellservice.com' });
    assert.ok('error' in missing);
    assert.equal(pickCallbackAssignee(USERS, { name: 'Damian Famania', email: 'damian@scwellservice.com' }).id, DAMIAN.id);
  });
});

describe('jobber callback task', () => {
  it('titles a callback and prefixes URGENT for a late tech or an emergency', async () => {
    const { calls, deps } = harness();
    const ordinary = await runJobberCallback(input(), deps);
    assert.equal(ordinary.status, 'created');
    assert.equal(calls[0]?.title, 'Callback \u2014 Judy Moon \u2014 Desert Hot Springs \u2014 no water');
    assert.match(calls[0]?.instructions || '', /Phone: \(760\) 464-2824/);
    assert.match(calls[0]?.instructions || '', /Summary: No water at the house\./);
    assert.equal(calls[0]?.clientId, 'client-judy');
    assert.equal(calls[0]?.propertyId, 'prop-judy');

    const late = await runJobberCallback(input({
      lateTech: true,
      emergency: false,
      reason: 'tech running late, need an ETA',
      vapiCallId: 'call-late',
    }), deps);
    assert.equal(late.status, 'created');
    assert.equal(callbackTaskTitle({
      name: 'Judy Moon',
      city: 'Desert Hot Springs',
      reason: 'tech running late, need an ETA',
      urgent: true,
    }), calls[1]?.title);
    assert.match(calls[1]?.title || '', /^URGENT Callback /);

    const emergency = await runJobberCallback(input({ emergency: true, vapiCallId: 'call-emergency' }), deps);
    assert.match(calls[2]?.title || '', /^URGENT Callback /);
    assert.equal(emergency.status, 'created');
  });

  it('dedupes a second webhook for the same Vapi call', async () => {
    const { calls, deps } = harness();
    const first = await runJobberCallback(input(), deps);
    assert.equal(first.status, 'created');
    assert.equal(notesHaveCallbackTask(first.status === 'created' ? first.notes : ''), true);
    const second = await runJobberCallback(input({ notes: first.status === 'created' ? first.notes : null }), deps);
    assert.equal(second.status, 'skipped');
    if (second.status === 'skipped') assert.equal(second.reason, 'duplicate');
    assert.equal(calls.length, 1);
  });

  it('does not task a clean booking or a test call from 760-823-7963', async () => {
    const { calls, deps } = harness();
    const booked = await runJobberCallback(input({ booked: true, needsFollowUp: false }), deps);
    assert.deepEqual(booked, { status: 'skipped', reason: 'booked_only', notes: null });
    const testCall = await runJobberCallback(input({ phone: '760-823-7963', needsFollowUp: true }), deps);
    assert.equal(testCall.status, 'skipped');
    if (testCall.status === 'skipped') assert.equal(testCall.reason, 'test_call');
    const stillOpen = await runJobberCallback(input({
      vapiCallId: 'call-booked-emergency',
      booked: true,
      emergency: true,
      needsFollowUp: true,
    }), deps);
    assert.equal(stillOpen.status, 'created');
    assert.match(calls[0]?.title || '', /^URGENT Callback /);
    assert.equal(calls.length, 1);
  });

  it('logs a Jobber failure and does not throw, so the app task and email can still stand', async () => {
    const { deps } = harness();
    deps.createTask = async () => {
      throw new Error('Jobber down');
    };
    const thrown = await runJobberCallback(input(), deps);
    assert.equal(thrown.status, 'failed');
    if (thrown.status === 'failed') assert.match(thrown.error, /Jobber down/);
    assert.equal(thrown.notes, null);

    deps.createTask = async () => ({
      status: 'failed',
      dryRun: false,
      notified: false,
      emailAssignments: false,
      mutation: 'taskCreate',
      id: null,
      userErrors: [{ message: 'Assigned user was not found', path: ['input', 'assignedTo'] }],
      task: null,
      audit: { console: true, supabase: false },
    });
    const failed = await runJobberCallback(input({ vapiCallId: 'call-again' }), deps);
    assert.equal(failed.status, 'failed');
    if (failed.status === 'failed') assert.match(failed.error, /Assigned user was not found/);
  });

  it('links the client from a tool result, and one matching property', () => {
    const fromTools = jobberIdsFromMessages([
      { role: 'tool_call_result', name: 'book_job', result: JSON.stringify({ booked: true, clientId: 'client-1', propertyId: 'prop-1' }) },
    ]);
    assert.deepEqual(fromTools, { clientId: 'client-1', propertyId: 'prop-1' });
    const one = matchCallerJobberLink(
      [{ id: 'client-1', phones: [{ number: '7604642824' }], properties: [{ id: 'prop-1', address: { street1: '20382 Circle B Dr' } }] }],
      '7604642824',
    );
    assert.deepEqual(one, { clientId: 'client-1', propertyId: 'prop-1' });
    const many = matchCallerJobberLink(
      [{
        id: 'client-1',
        phones: [{ number: '7604642824' }],
        properties: [
          { id: 'prop-1', address: { street1: '1 First St' } },
          { id: 'prop-2', address: { street1: '2 Second St' } },
        ],
      }],
      '7604642824',
    );
    assert.deepEqual(many, { clientId: 'client-1', propertyId: null });
  });
});
