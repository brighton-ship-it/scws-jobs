import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  inboundSmsFromConversations,
  lookupKnownCallerName,
  readReceptionistCallsForText,
} from './missed-call-text-run.ts';
import { isMissingCutoffColumn, omitCutoffColumns, receptionistPhoneForms } from './cutoff-sms.ts';

const NOW = new Date('2026-12-28T18:00:00Z');

function chain(result: { data: unknown; error: { message: string } | null }, capture?: { forms?: string[]; since?: string; select?: string }) {
  const q: any = {
    select(cols: string) { if (capture) capture.select = cols; return q; },
    in(_col: string, forms: string[]) { if (capture) capture.forms = forms; return q; },
    gte(_col: string, since: string) { if (capture) capture.since = since; return q; },
    order() { return q; },
    limit() { return Promise.resolve(result); },
  };
  return q;
}

describe('missed-call text run fallbacks', () => {
  it('retries the Mike call read without ended_reason when that column is missing', async () => {
    const selects: string[] = [];
    const db = {
      from() {
        return {
          select(cols: string) {
            selects.push(cols);
            return {
              gte() { return this; },
              limit() {
                if (cols.includes('ended_reason')) {
                  return Promise.resolve({ data: null, error: { message: 'column receptionist_calls.ended_reason does not exist' } });
                }
                return Promise.resolve({ data: [{ vapi_call_id: 'v-legacy', phone: '16195550142' }], error: null });
              },
            };
          },
        };
      },
    };
    const result = await readReceptionistCallsForText(db, '2026-12-28T06:00:00Z');
    assert.equal(result.usedLegacy, true);
    assert.equal(result.error, null);
    assert.equal(result.rows[0].vapi_call_id, 'v-legacy');
    assert.equal(selects.length, 2);
    assert.match(selects[0], /ended_reason/);
    assert.equal(selects[1].includes('ended_reason'), false);
  });

  it('strips cutoff columns on a missing-column write', () => {
    assert.equal(isMissingCutoffColumn({ message: "Could not find the 'call_outcome' column of 'receptionist_calls' in the schema cache", code: 'PGRST204' }), true);
    assert.deepEqual(
      omitCutoffColumns({ phone: '16195550142', ended_reason: 'assistant-ended-call', call_outcome: 'callback', status: 'pending' }),
      { phone: '16195550142', status: 'pending' },
    );
  });

  it('looks up a recent caller name stored as 10-digit or 1+10-digit', async () => {
    assert.deepEqual(receptionistPhoneForms('+16195550142'), ['6195550142', '16195550142', '+16195550142']);
    const capture: { forms?: string[]; since?: string } = {};
    const db = {
      from() {
        return chain({ data: [{ customer_name: 'Gabriel Serna', called_at: '2026-12-28T17:30:00Z', phone: '16195550142' }], error: null }, capture);
      },
    };
    assert.equal(await lookupKnownCallerName(db, '+16195550142', NOW), 'Gabriel Serna');
    assert.deepEqual(capture.forms, ['6195550142', '16195550142', '+16195550142']);
    assert.equal(capture.since, new Date(NOW.getTime() - 72 * 3600_000).toISOString());

    const ten = {
      from() {
        return chain({ data: [{ customer_name: 'Laurie Roberts', called_at: '2026-12-28T16:00:00Z', phone: '6195550142' }], error: null });
      },
    };
    assert.equal(await lookupKnownCallerName(ten, '6195550142', NOW), 'Laurie Roberts');
  });

  it('ignores a stale name row and placeholder names', async () => {
    const stale = {
      from() {
        const q: any = {
          select() { return q; },
          in() { return q; },
          gte(_col: string, since: string) { q.since = since; return q; },
          order() { return q; },
          limit() {
            const rows = [{ customer_name: 'Old Caller', called_at: '2026-12-20T17:00:00Z', phone: '16195550142' }]
              .filter((row) => row.called_at >= q.since);
            return Promise.resolve({ data: rows, error: null });
          },
        };
        return q;
      },
    };
    assert.equal(await lookupKnownCallerName(stale, '+16195550142', NOW), null);
    const placeholder = {
      from() {
        return chain({ data: [{ customer_name: 'Unknown', called_at: '2026-12-28T17:00:00Z', phone: '16195550142' }], error: null });
      },
    };
    assert.equal(await lookupKnownCallerName(placeholder, '+16195550142', NOW), null);
  });

  it('uses conversation updated_at when an inbound SMS has no timestamp', () => {
    const rows = inboundSmsFromConversations([{
      phone_number: '+16195550142',
      updated_at: '2026-12-28T15:53:00Z',
      messages: [{ role: 'user', content: 'Need a booster pump replacement' }],
    }]);
    assert.deepEqual(rows, [{ phone: '+16195550142', at: '2026-12-28T15:53:00Z' }]);
  });
});
