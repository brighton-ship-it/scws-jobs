import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handleCheckSchedule, type ScheduleLookupResult } from './check-schedule.ts';
import {
  LATE_TECH_ETA_PHRASE,
  LATE_TECH_REASON,
  LATE_TECH_SPOKEN,
  applyLateArrival,
  callerSaysTechNotHere,
  etaCallbackOwner,
  etaTaskPlan,
  lateTechCallbackAlert,
  mikeCallIsDamianWork,
  mikeCallTaskPlan,
  taskAssigneeEmail,
  withLateTechCallback,
} from './late-tech.ts';
import { alertSubject, bookingRowForOfficeRequest, isSafeSarahMessage, officeRequestFromTool } from './office-callback.ts';
import { buildCallEmail } from './call-email.ts';

const JUDY_NOW = new Date('2026-11-29T23:37:00.000Z'); // Sunday 3:37 PM PT
const WINDOW_START = '2026-11-29T21:00:00.000Z'; // 1:00 PM PT
const WINDOW_END = '2026-11-29T23:00:00.000Z'; // 3:00 PM PT

function visitResult(over: Partial<ScheduleLookupResult> = {}): ScheduleLookupResult {
  return {
    lookupStatus: 'ok',
    found: true,
    hasAppointments: true,
    canConfirm: true,
    message: "Yes! I see you're scheduled for service on Sunday, November 29, between 1:00 PM and 3:00 PM.",
    confirmationRule: 'You may confirm only the date, time, and technician names in visits / nextAppointment.',
    visits: [{
      startAt: WINDOW_START,
      endAt: WINDOW_END,
      allDay: false,
      service: 'Service Call',
      address: '20382 Circle B Dr, Desert Hot Springs',
      technicians: ['Jeremiah Billionas'],
      date: 'Sunday, November 29',
      time: 'between 1:00 PM and 3:00 PM',
    }],
    nextAppointment: {
      date: 'Sunday, November 29',
      time: 'between 1:00 PM and 3:00 PM',
      service: 'Service Call',
      address: '20382 Circle B Dr, Desert Hot Springs',
      technicians: ['Jeremiah Billionas'],
    },
    ...over,
  };
}

describe('late tech', () => {
  it('does not treat ordinary speech as the tech being late', () => {
    assert.equal(callerSaysTechNotHere('Jeremiah has not arrived'), true);
    assert.equal(callerSaysTechNotHere('the tech has not arrived'), true);
    assert.equal(callerSaysTechNotHere('still waiting on a quote'), false);
    assert.equal(callerSaysTechNotHere('im still waiting on a quote'), false);
    assert.equal(callerSaysTechNotHere('he showed up early'), false);
    assert.equal(callerSaysTechNotHere('the guy showed up and fixed it last month'), false);
    assert.equal(callerSaysTechNotHere('I was still waiting for the water to come back'), false);
    assert.equal(callerSaysTechNotHere('we still have no water'), false);
  });

  it('apologizes once the 1-3 window has passed and does not repeat it or invent an ETA', () => {
    const late = applyLateArrival(visitResult(), JUDY_NOW, 'Jeremiah has not arrived. We have no water.');
    assert.equal(late.techRunningLate, true);
    assert.equal(late.canConfirm, false);
    assert.equal(late.sayExactly, LATE_TECH_SPOKEN);
    assert.equal(late.nextTool, 'createCallback');
    assert.equal(late.message, LATE_TECH_SPOKEN);
    assert.match(late.bookingMessage || '', /createCallback/);
    assert.match(late.instruction || '', new RegExp(LATE_TECH_REASON));
    assert.doesNotMatch(late.message, /1:00|3:00|between/i);
    assert.doesNotMatch(late.sayExactly || '', /\d{1,2}:\d{2}|\b(?:AM|PM)\b/);
    assert.match(late.message, /sorry/i);
    assert.match(late.message, /running late/i);
    assert.equal(isSafeSarahMessage(late.message), true);

    const during = applyLateArrival(visitResult(), new Date('2026-11-29T22:00:00.000Z'), 'Jeremiah has not arrived');
    assert.equal(during.techRunningLate, undefined);
    assert.match(during.message, /1:00 PM/);

    const quote = applyLateArrival(visitResult(), JUDY_NOW, 'im still waiting on a quote');
    assert.equal(quote.techRunningLate, true);
    assert.equal(quote.mayBook, undefined);

    const tomorrow = visitResult();
    tomorrow.visits[0].startAt = '2026-11-30T21:00:00.000Z';
    tomorrow.visits[0].endAt = '2026-11-30T23:00:00.000Z';
    const later = applyLateArrival(tomorrow, JUDY_NOW, 'the tech has not arrived');
    assert.equal(later.techRunningLate, undefined);

    const done = visitResult();
    done.visits[0].completed = true;
    done.visits[0].startAt = '2026-11-29T16:00:00.000Z';
    done.visits[0].endAt = '2026-11-29T18:00:00.000Z';
    const pam = applyLateArrival(done, JUDY_NOW, '');
    assert.equal(pam.techRunningLate, undefined);
    assert.match(pam.message, /1:00 PM|between/);
  });

  it('logs an urgent callback for an ETA and does not turn an emergency into a callback', () => {
    const params = withLateTechCallback({ name: 'Judy Moon', phone: '7604642824', reason: 'no water' }, 'Service Call');
    const callback = officeRequestFromTool('createCallback', params, '7604642824');
    assert.equal(callback.kind, 'callback');
    assert.match(callback.reason, new RegExp(LATE_TECH_REASON));
    assert.match(callback.reason, new RegExp(LATE_TECH_ETA_PHRASE));
    assert.match(callback.reason, /eta_owner: brian/);
    assert.equal(params.etaOwnerEmail, 'bschroeder@scwellservice.com');
    assert.doesNotMatch(callback.reason, /travis@/);
    assert.doesNotMatch(callback.reason, /\d{1,2}:\d{2}|\b(?:AM|PM)\b|\bin \d+ (?:minutes|hours)/i);
    const row = bookingRowForOfficeRequest(callback);
    assert.equal(row.service_type, 'Callback');
    assert.match(alertSubject(callback), /^URGENT Mike callback:/);
    assert.match(alertSubject(callback), /tech running late, needs ETA/);
    const alert = lateTechCallbackAlert({ late: true, issue: callback.reason, callback: true });
    const mail = buildCallEmail({
      outcome: {
        kind: 'callback',
        emergency: false,
        callback: alert.callback,
        booked: false,
        name: 'Judy Moon',
        phone: '7604642824',
        email: '',
        address: '',
        city: 'Desert Hot Springs',
        issue: alert.issue,
        window: '',
        windowShort: '',
        technician: '',
        jobberUrl: '',
        jobId: '',
      },
      urgent: alert.urgent,
      callSid: 'CA085fc32751c1bc4408f34a05ce7503cb',
      vapiCallId: 'vapi-judy',
    });
    assert.match(mail.subject, /URGENT/);
    assert.match(mail.text, /tech running late, needs ETA/);
    assert.match(mail.text, /https:\/\/scws-jobs\.vercel\.app\/ops\/calls\?call=CA085fc32751c1bc4408f34a05ce7503cb/);
    assert.match(mail.text, /Twilio CallSid: CA085fc32751c1bc4408f34a05ce7503cb/);
    assert.match(mail.text, /Vapi call id: vapi-judy/);
    assert.equal(mail.subject.includes('EMERGENCY'), false);

    const emergency = officeRequestFromTool('flagEmergency', params, '7604642824');
    assert.equal(emergency.kind, 'emergency');
    assert.match(emergency.reason, /tech running late/);
    assert.match(alertSubject(emergency), /EMERGENCY/);
    assert.equal(bookingRowForOfficeRequest(emergency).service_type, 'Emergency');

    const drilling = withLateTechCallback({ reason: 'no water' }, 'New Well Drilling');
    assert.match(String(drilling.reason), /eta_owner: damian/);
    assert.equal(drilling.etaOwnerEmail, 'damian@scwellservice.com');
    assert.doesNotMatch(String(drilling.reason), /travis@|bschroeder@/);
  });
});

describe('checkSchedule late window', () => {
  it('tells Mike the 1-3 window is already over', async () => {
    const phone = '7604642824';
    const { result } = await handleCheckSchedule(
      { phone, callerSaid: 'Jeremiah has not arrived', intent: 'book', city: 'Desert Hot Springs' },
      {
        accessToken: 'test-token',
        now: JUDY_NOW,
        fetchFn: async (_url, init) => {
          const body = JSON.parse(String(init?.body || '{}')) as { query?: string };
          const query = body.query || '';
          if (query.includes('SearchClients')) {
            return Response.json({ data: { clients: { nodes: [{ id: 'client-judy', name: 'Judy Moon', phones: [{ number: phone }] }] } } });
          }
          if (query.includes('GetUpcomingVisits')) {
            return Response.json({
              data: {
                client: {
                  jobs: {
                    nodes: [{
                      title: 'Service Call',
                      createdAt: '2026-11-29T16:05:00.000Z',
                      property: { id: 'prop-judy', address: { street1: '20382 Circle B Dr', city: 'Desert Hot Springs' } },
                      visits: {
                        nodes: [{
                          startAt: WINDOW_START,
                          endAt: WINDOW_END,
                          allDay: false,
                          assignedUsers: { nodes: [{ name: { full: 'Jeremiah Billionas' } }] },
                        }],
                      },
                    }],
                  },
                },
              },
            });
          }
          return Response.json({ errors: [{ message: 'unexpected' }] });
        },
      },
    );
    assert.equal(result.techRunningLate, true);
    assert.equal(result.bookingBlockReason, 'tech_running_late');
    assert.equal(result.mayBook, false);
    assert.deepEqual(result.openSlots, []);
    assert.equal(result.message, LATE_TECH_SPOKEN);
    assert.doesNotMatch(result.message, /between 1:00 PM and 3:00 PM/);
    assert.match(result.instruction || '', /createCallback/);
  });

  it('a visit completed earlier today is not a late tech', async () => {
    const phone = '7604642824';
    let sawCompletion = false;
    const { result } = await handleCheckSchedule(
      { phone, intent: 'book', city: 'Desert Hot Springs' },
      {
        accessToken: 'test-token',
        now: JUDY_NOW,
        fetchFn: async (_url, init) => {
          const body = JSON.parse(String(init?.body || '{}')) as { query?: string };
          const query = body.query || '';
          if (query.includes('isComplete')) sawCompletion = true;
          if (query.includes('SearchClients')) {
            return Response.json({ data: { clients: { nodes: [{ id: 'client-pam', name: 'Pam', phones: [{ number: phone }] }] } } });
          }
          if (query.includes('GetUpcomingVisits')) {
            return Response.json({
              data: {
                client: {
                  jobs: {
                    nodes: [{
                      title: 'Service Call',
                      createdAt: '2026-11-29T15:00:00.000Z',
                      property: { id: 'prop-pam', address: { street1: '20382 Circle B Dr', city: 'Desert Hot Springs' } },
                      visits: {
                        nodes: [{
                          startAt: '2026-11-29T16:00:00.000Z',
                          endAt: '2026-11-29T18:00:00.000Z',
                          completedAt: '2026-11-29T19:02:00.000Z',
                          isComplete: true,
                          allDay: false,
                          assignedUsers: { nodes: [{ name: { full: 'Jeremiah' } }] },
                        }],
                      },
                    }],
                  },
                },
              },
            });
          }
          return Response.json({ errors: [{ message: 'unexpected' }] });
        },
      },
    );
    assert.equal(sawCompletion, true);
    assert.notEqual(result.techRunningLate, true);
    assert.notEqual(result.bookingBlockReason, 'tech_running_late');
  });
});

describe('late-tech routing', () => {
  it('sends pump and service work to Brian Schroeder and drilling to Damian, never Travis', () => {
    assert.equal(etaCallbackOwner('Service Call').email, 'bschroeder@scwellservice.com');
    assert.equal(etaCallbackOwner('Replace pump').name, 'Brian Schroeder');
    assert.equal(etaCallbackOwner('New Well Drilling').email, 'damian@scwellservice.com');
    assert.equal(taskAssigneeEmail({ workText: 'Service Call' }), 'bschroeder@scwellservice.com');
    assert.equal(taskAssigneeEmail({ workText: 'Well Destruction' }), 'damian@scwellservice.com');
    assert.equal(taskAssigneeEmail({ workText: 'Deepen Existing Well' }), 'damian@scwellservice.com');
    assert.equal(taskAssigneeEmail({ workText: 'Abandon well' }), 'damian@scwellservice.com');
    assert.equal(taskAssigneeEmail({ workText: '' }), 'bschroeder@scwellservice.com');
    assert.notEqual(taskAssigneeEmail({ workText: 'Service Call' }), 'travis@scwellservice.com');
    for (const brianWork of [
      'pump and piping install on a new well',
      'pump install on a new well',
      'wiring on a new well',
      'well certification',
      'WCR request',
      'need a WCR for the new well',
      'well completion report',
      'Deepen Pump Setting',
      'pump test',
    ]) {
      assert.equal(mikeCallIsDamianWork(brianWork), false, brianWork);
      assert.equal(etaCallbackOwner(brianWork).email, 'bschroeder@scwellservice.com', brianWork);
    }
    for (const damianWork of ['New Well Drilling', 'Air rotary new well', 'Deepen Existing Well', 'Abandon well', 'Well Destruction', 'test hole', 'pilot hole', 'Pilot holes', 'pump install after the test hole']) {
      assert.equal(mikeCallIsDamianWork(damianWork), true, damianWork);
      assert.equal(etaCallbackOwner(damianWork).email, 'damian@scwellservice.com', damianWork);
    }
    const ordinary = mikeCallTaskPlan({
      owner: etaCallbackOwner('no water'),
      customerLabel: 'Judy Moon',
      userIdByEmail: 'user-brian',
      userIdByName: null,
      late: false,
    });
    assert.equal(ordinary.assignedTo, 'user-brian');
    assert.match(ordinary.title, /Follow up: Judy Moon/);
    assert.doesNotMatch(ordinary.title, /travis/i);
    const missing = etaTaskPlan({
      owner: etaCallbackOwner('Service Call'),
      customerLabel: 'Judy Moon',
      userIdByEmail: null,
      userIdByName: null,
    });
    assert.equal(missing.assignedTo, null);
    assert.match(missing.title, /Brian Schroeder/);
    assert.match(missing.forWhom, /do not assign to Travis/);
    const byName = etaTaskPlan({
      owner: etaCallbackOwner('Service Call'),
      customerLabel: 'Judy Moon',
      userIdByEmail: null,
      userIdByName: 'user-brian',
    });
    assert.equal(byName.assignedTo, 'user-brian');
  });
});

describe('late-tech wiring', () => {
  it('applies the ETA note only after this call recorded a passed window', () => {
    const route = readFileSync(new URL('../../app/api/receptionist/webhook/route.ts', import.meta.url), 'utf8');
    assert.match(route, /lateWindowForCall\(callId\)/);
    assert.match(route, /withLateTechCallback\(params, late\.service\)/);
    assert.doesNotMatch(route, /callerSaysTechNotHere\(callerText\)/);
    assert.match(route, /mikeCallTaskPlan/);
    assert.match(route, /lateTechCallbackAlert/);
    assert.match(route, /Log only/);
    assert.match(route, /eq\('name', owner\.name\)/);
    assert.doesNotMatch(route, /travis@scwellservice\.com/);
    assert.doesNotMatch(route, /taskCreate\(|runJobberCallback|jobber-callback-task/);
  });
});
