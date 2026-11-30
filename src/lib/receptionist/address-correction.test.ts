import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  addressCorrectionPlan,
  correctionPlanFromBookedRow,
  jobCreatedThisCall,
  updateBookedPropertyAddress,
} from './address-correction.ts';
import { bookingRowForBookedJob } from './booked-job-record.ts';

const PROPERTY = 'Z2lkOi8vSm9iYmVyL1Byb3BlcnR5LzE2MzI1NTUyMQ==';

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('address correction plan', () => {
  it('updates a garbled booking when the callback has the real street', () => {
    const row = bookingRowForBookedJob({
      phone: '4157358236',
      name: 'David',
      address: 'Vienna Vienna Ortata',
      city: 'Temecula',
      vapiCallId: 'v-david',
      jobId: 'job-3909',
      propertyId: PROPERTY,
    });
    const plan = correctionPlanFromBookedRow(row, [
      'Caller corrected the address to 42253 Via Nortada in Temecula.',
    ]);
    assert.deepEqual(plan, { propertyId: PROPERTY, street1: '42253 Via Nortada', city: 'Temecula' });
  });

  it('leaves the property alone when the note repeats the booked street or has no street', () => {
    const same = addressCorrectionPlan({
      propertyId: PROPERTY,
      bookedStreet: '42253 Via Nortada',
      texts: ['Please call me about 42253 Via Nortada'],
      city: 'Temecula',
    });
    assert.equal(same, null);
    const vendor = addressCorrectionPlan({
      propertyId: PROPERTY,
      bookedStreet: '100 Wrong Rd',
      texts: ['Vendor wants to buy surplus wire and motors'],
    });
    assert.equal(vendor, null);
    assert.equal(addressCorrectionPlan({ propertyId: null, bookedStreet: '100 Wrong Rd', texts: ['42253 Via Nortada'] }), null);
  });

  it('keeps a zip that is not the house number', () => {
    const plan = addressCorrectionPlan({
      propertyId: PROPERTY,
      bookedStreet: 'Out In',
      texts: ['The street is 42253 Via Nortada, Temecula 92592'],
    });
    assert.equal(plan?.street1, '42253 Via Nortada');
    assert.equal(plan?.postalCode, '92592');
  });

  it('only treats a job from this call as a same-call correction', () => {
    const now = new Date('2026-11-29T17:00:00.000Z');
    assert.equal(jobCreatedThisCall(new Date(now.getTime() - 5 * 60_000).toISOString(), now), true);
    assert.equal(jobCreatedThisCall('2026-11-28T17:00:00.000Z', now), false);
  });
});

describe('updateBookedPropertyAddress', () => {
  it('calls propertyEdit with the corrected street and does not email', async () => {
    const bodies: Array<{ query: string; variables: Record<string, unknown> }> = [];
    let address = {
      street1: 'Vienna Vienna Ortata',
      street2: null,
      city: 'Temecula',
      province: 'CA',
      postalCode: null,
      country: 'US',
    };
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}')) as { query?: string; variables?: Record<string, unknown> };
      const query = body.query || '';
      const variables = body.variables || {};
      bodies.push({ query, variables });
      if (query.includes('propertyEdit')) {
        const patch = (variables.input as { address?: Record<string, string> } | undefined)?.address || {};
        address = { ...address, ...patch };
        return jsonResponse({ data: { propertyEdit: { property: { id: PROPERTY }, userErrors: [] } } });
      }
      if (query.includes('McpPropertyForEdit')) {
        return jsonResponse({
          data: { property: { id: PROPERTY, isBillingAddress: false, client: { id: 'client-david' }, address } },
        });
      }
      return jsonResponse({ errors: [{ message: 'unexpected' }] });
    };
    const updated = await updateBookedPropertyAddress(
      { propertyId: PROPERTY, street1: '42253 Via Nortada', city: 'Temecula' },
      { token: 'test', fetchImpl },
    );
    assert.equal(updated.street1, '42253 Via Nortada');
    const edit = bodies.find((body) => body.query.includes('propertyEdit'));
    assert.ok(edit);
    const input = edit?.variables.input as { address?: { street1?: string } };
    assert.equal(input.address?.street1, '42253 Via Nortada');
    assert.doesNotMatch(edit?.query || '', /email|sms|notify/i);
  });
});

describe('address-correction wiring', () => {
  it('a callback after book_job updates the Jobber property', () => {
    const route = readFileSync(new URL('../../app/api/receptionist/webhook/route.ts', import.meta.url), 'utf8');
    assert.match(route, /correctBookedAddressFromCallback/);
    assert.match(route, /updateBookedPropertyAddress/);
    assert.match(route, /addressUpdated: true/);
  });
});
