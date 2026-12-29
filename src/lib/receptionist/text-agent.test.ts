import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runTextAgent, scrubReply, offeredStarts, textAgentSystemPrompt, FALLBACK_REPLY, type ChatModel } from './text-agent.ts';

const NOW = new Date('2026-10-19T17:00:00Z');
function scripted(steps: Array<any>): ChatModel {
  let i = 0;
  return { complete: async () => steps[Math.min(i++, steps.length - 1)] };
}
const SLOT = '2026-10-20T15:00:00.000Z';
function tools(log: string[]) {
  return {
    lookupCustomer: async () => { log.push('lookup'); return { result: { found: false } }; },
    checkServiceArea: async () => { log.push('area'); return { result: { inServiceArea: true } }; },
    checkSchedule: async () => { log.push('schedule'); return { result: { openSlots: [{ startAt: SLOT, date: 'Tuesday, October 20', time: '8–10 AM', technician: 'Brian Eads' }] } }; },
    bookJob: async (i: any) => { log.push(`book:${i.startAt}`); return { result: { booked: true, canConfirm: true } }; },
    handOff: async (i: any) => { log.push(`handoff:${i.urgent}`); return { ok: true }; },
  };
}
const tc = (id: string, name: string, args: object) => ({ id, function: { name, arguments: JSON.stringify(args) } });

describe('runTextAgent', () => {
  it('refuses to book a slot that check_schedule never offered', async () => {
    const log: string[] = [];
    const model = scripted([
      { tool_calls: [tc('1', 'book_job', { name: 'A B', address: '1 Main', town: 'Ramona', startAt: '2026-10-19T18:00:00Z', problem: 'no water' })] },
      { content: 'Let me check the schedule first.' },
    ]);
    const r = await runTextAgent({ phone: '+16195550142', inbound: 'book me today', thread: [], now: NOW, model, tools: tools(log) });
    assert.equal(r.booked, false);
    assert.ok(!log.some((l) => l.startsWith('book:')));
    assert.match(r.thread.find((m) => m.name === 'book_job')!.content, /slot_not_offered/);
  });
  it('books only an offered slot, once', async () => {
    const log: string[] = [];
    const model = scripted([
      { tool_calls: [tc('1', 'check_schedule', { address: '1 Main', town: 'Ramona' })] },
      { tool_calls: [tc('2', 'book_job', { name: 'A B', address: '1 Main', town: 'Ramona', startAt: SLOT, problem: 'no water' }), tc('3', 'book_job', { name: 'A B', address: '1 Main', town: 'Ramona', startAt: SLOT, problem: 'again' })] },
      { content: "You're all set for Tuesday 8–10 AM with Brian. That's the $200 service call." },
    ]);
    const r = await runTextAgent({ phone: '+16195550142', inbound: 'yes tuesday works', thread: [], now: NOW, model, tools: tools(log) });
    assert.equal(r.booked, true);
    assert.equal(log.filter((l) => l.startsWith('book:')).length, 1);
    assert.match(r.reply, /\$200/);
  });
  it('falls back to the office when the model fails', async () => {
    const log: string[] = [];
    const model: ChatModel = { complete: async () => { throw new Error('down'); } };
    const r = await runTextAgent({ phone: '+16195550142', inbound: 'hello?', thread: [], now: NOW, model, tools: tools(log) });
    assert.equal(r.reply, FALLBACK_REPLY);
    assert.equal(r.handedOff, true);
    assert.deepEqual(log, ['handoff:false']);
  });
  it('scrubs prices other than $100/$200/$300 and caps length', () => {
    assert.equal(scrubReply('A pump is $2,500 and the visit is $200.'), 'A pump is a price and the visit is $200.');
    assert.equal(scrubReply('The first visit adds $100 for the drive.'), 'The first visit adds $100 for the drive.');
    assert.ok(scrubReply('x'.repeat(500)).length <= 320);
  });
  it('does not check the schedule or book a well certification', async () => {
    const log: string[] = [];
    const model = scripted([
      { tool_calls: [tc('1', 'check_schedule', { address: '1 Main', town: 'Ramona' })] },
      { tool_calls: [tc('2', 'book_job', { name: 'A B', address: '1 Main', town: 'Ramona', startAt: SLOT, problem: 'escrow well certification' })] },
      { content: 'We refer well certifications to Liam at Oasis Utility Services, (760) 496-4882, Oasisutilityservices@outlook.com.' },
    ]);
    const r = await runTextAgent({
      phone: '+16195550142',
      inbound: 'I need an escrow well certification',
      thread: [],
      now: NOW,
      model,
      tools: tools(log),
    });
    assert.equal(r.booked, false);
    assert.deepEqual(log, []);
    assert.match(r.thread.find((m) => m.name === 'check_schedule')!.content, /496-4882/);
    assert.match(r.thread.find((m) => m.name === 'book_job')!.content, /well_certification/);
    assert.match(r.reply, /Oasisutilityservices@outlook.com/);
  });
  it('still blocks a certification when the tool problem is labeled no water', async () => {
    const log: string[] = [];
    const model = scripted([
      { tool_calls: [tc('1', 'check_schedule', { address: '1 Main', town: 'Ramona' }), tc('2', 'book_job', { name: 'A B', address: '1 Main', town: 'Ramona', startAt: SLOT, problem: 'no water' })] },
      { content: 'Liam at Oasis can help with that certification.' },
    ]);
    const r = await runTextAgent({
      phone: '+16195550142',
      inbound: 'lender well certification please',
      thread: [],
      now: NOW,
      model,
      tools: tools(log),
    });
    assert.equal(r.booked, false);
    assert.deepEqual(log, []);
    assert.match(r.thread.find((m) => m.name === 'book_job')!.content, /well_certification/);
  });
  it('tells the texter not to book after 4:00 PM and to refer certifications to Liam', () => {
    const prompt = textAgentSystemPrompt(NOW, '+16195550142');
    assert.match(prompt, /4:00 PM Pacific/);
    assert.match(prompt, /no 4:00–6:00 PM window/);
    assert.match(prompt, /\(760\) 496-4882/);
    assert.match(prompt, /Oasisutilityservices@outlook.com/);
    assert.match(prompt, /do not call checkSchedule or book_job/i);
  });
  it('uses a known name from the Mike call and does not ask for it again', () => {
    const prompt = textAgentSystemPrompt(NOW, '+19515634527', 'Gabriel Serna');
    assert.match(prompt, /Their name is Gabriel Serna/);
    assert.match(prompt, /do not ask for their name again/);
    assert.match(prompt, /name only if you do not already know it/);
  });
  it('offeredStarts reads earlier check_schedule results in the thread', () => {
    const s = offeredStarts([{ role: 'tool', name: 'check_schedule', content: JSON.stringify({ openSlots: [{ startAt: SLOT }] }), at: '' }]);
    assert.ok(s.has(SLOT));
  });
});
