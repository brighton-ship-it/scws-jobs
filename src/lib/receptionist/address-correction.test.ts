import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decideAddressCorrection, updateBookedPropertyAddress } from './address-correction.ts';
import { bookingRowForBookedJob } from './booked-job-record.ts';

const PROPERTY = 'Z2lkOi8vSm9iYmVyL1Byb3BlcnR5LzE2MzI1NTUyMQ==';
const CLIENT = 'Z2lkOi8vSm9iYmVyL0NsaWVudC8xNTczNjgwOTg=';
const CALL = 'v-david';

function row(over: { address?: string; propertyCount?: number | null; clientId?: string | null; vapiCallId?: string | null } = {}) {
  const saved = bookingRowForBookedJob({
    phone: '4157358236',
    name: 'David',
    address: over.address ?? '100 Wrong Rd',
    city: 'Temecula',
    vapiCallId: CALL,
    jobId: 'job-3909',
    propertyId: PROPERTY,
    clientId: over.clientId === undefined ? CLIENT : over.clientId,
    propertyCount: over.propertyCount === undefined ? 1 : over.propertyCount,
  });
  return {
    vapiCallId: over.vapiCallId === undefined ? CALL : over.vapiCallId,
    notes: saved.notes,
    address: saved.address,
    city: saved.city,
  };
}

describe('address correction', () => {
  it('updates only an explicit confirmed street on this call', () => {
    const decision = decideAddressCorrection({
      vapiCallId: CALL,
      row: row(),
      correctedAddress: '42253 Via Nortada',
      addressConfirmed: 'yes',
      readBackSeen: true,
      city: 'Temecula',
    });
    assert.equal(decision.action, 'update');
    if (decision.action === 'update') {
      assert.equal(decision.plan.street1, '42253 Via Nortada');
      assert.equal(decision.plan.clientId, CLIENT);
      assert.equal(decision.plan.propertyId, PROPERTY);
      assert.equal(decision.plan.vapiCallId, CALL);
    }
  });

  it('does not write on a bare yes before the street was read back', () => {
    const decision = decideAddressCorrection({
      vapiCallId: CALL,
      row: row(),
      correctedAddress: '42253 Via Nortada',
      addressConfirmed: 'yes',
    });
    assert.equal(decision.action, 'read_back');
  });

  it('writes after Mike read the street and the caller said yes', () => {
    const decision = decideAddressCorrection({
      vapiCallId: CALL,
      row: row(),
      correctedAddress: '42 Elm St Apt 4',
      turns: [
        { role: 'bot', text: 'Just to confirm, the well is at 42 Elm St, Apt 4?' },
        { role: 'user', text: 'Yes.' },
      ],
    });
    assert.equal(decision.action, 'update');
    if (decision.action === 'update') {
      assert.equal(decision.plan.street1, '42 Elm St');
      assert.equal(decision.plan.street2, 'Apt 4');
      assert.notEqual(decision.plan.street1, '42 Elm');
    }
  });

  it('reads the street back before writing', () => {
    const decision = decideAddressCorrection({
      vapiCallId: CALL,
      row: row(),
      correctedAddress: '42253 Via Nortada',
    });
    assert.equal(decision.action, 'read_back');
    if (decision.action === 'read_back') {
      assert.match(decision.message, /42253 Via Nortada/);
      assert.match(decision.message, /Read this back/);
      assert.match(decision.message, /addressConfirmed/);
    }
  });

  it('does not take a street from ordinary caller speech', () => {
    for (const correctedAddress of ['', 'it quit 2 days ago', '2 days', '300 feet', '2 dogs', 'we have 2 dogs', 'my neighbor at 555 Elm']) {
      const decision = decideAddressCorrection({
        vapiCallId: CALL,
        row: row({ address: '123 Main St' }),
        correctedAddress,
        addressConfirmed: 'yes',
        readBackSeen: true,
      });
      assert.notEqual(decision.action, 'update', correctedAddress);
    }
    const absent = decideAddressCorrection({
      vapiCallId: CALL,
      row: row(),
      correctedAddress: null,
      addressConfirmed: 'yes',
    });
    assert.equal(absent.action, 'none');
  });

  it('refuses a different call, a missing client, and a client with several properties', () => {
    const otherCall = decideAddressCorrection({
      vapiCallId: 'v-other',
      row: row(),
      correctedAddress: '42253 Via Nortada',
      addressConfirmed: 'yes',
      readBackSeen: true,
    });
    assert.equal(otherCall.action, 'refuse');
    if (otherCall.action === 'refuse') assert.equal(otherCall.reason, 'wrong_call');

    const noRow = decideAddressCorrection({
      vapiCallId: CALL,
      row: null,
      correctedAddress: '42253 Via Nortada',
      addressConfirmed: 'yes',
      readBackSeen: true,
    });
    assert.equal(noRow.action, 'refuse');

    const many = decideAddressCorrection({
      vapiCallId: CALL,
      row: row({ propertyCount: 2 }),
      correctedAddress: '42253 Via Nortada',
      addressConfirmed: 'yes',
      readBackSeen: true,
    });
    assert.equal(many.action, 'refuse');
    if (many.action === 'refuse') {
      assert.equal(many.reason, 'multiple_properties');
      assert.match(many.message, /createCallback/);
    }

    const noClient = decideAddressCorrection({
      vapiCallId: CALL,
      row: row({ clientId: null }),
      correctedAddress: '42253 Via Nortada',
      addressConfirmed: 'yes',
      readBackSeen: true,
    });
    assert.equal(noClient.action, 'refuse');
    if (noClient.action === 'refuse') assert.equal(noClient.reason, 'missing_ids');
  });
});

describe('updateBookedPropertyAddress', () => {
  it('sends the booked client id and returns before and after', async () => {
    const bodies: Array<{ query: string; variables: Record<string, unknown> }> = [];
    let address = {
      street1: '100 Wrong Rd',
      street2: null as string | null,
      city: 'Temecula',
      province: 'CA',
      postalCode: null as string | null,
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
        return Response.json({ data: { propertyEdit: { property: { id: PROPERTY }, userErrors: [] } } });
      }
      if (query.includes('McpPropertyForEdit')) {
        return Response.json({
          data: { property: { id: PROPERTY, isBillingAddress: false, client: { id: CLIENT }, address } },
        });
      }
      return Response.json({ errors: [{ message: 'unexpected' }] });
    };
    const audit = await updateBookedPropertyAddress(
      {
        propertyId: PROPERTY,
        clientId: CLIENT,
        jobId: 'job-3909',
        vapiCallId: CALL,
        street1: '42253 Via Nortada',
        city: 'Temecula',
      },
      { token: 'test', fetchImpl },
    );
    assert.equal(audit.before.street1, '100 Wrong Rd');
    assert.equal(audit.after.street1, '42253 Via Nortada');
    assert.equal(audit.clientId, CLIENT);
    assert.equal(audit.vapiCallId, CALL);
    const edit = bodies.find((body) => body.query.includes('propertyEdit'));
    assert.equal((edit?.variables.input as { address?: { street1?: string } }).address?.street1, '42253 Via Nortada');
  });

  it('does not call propertyEdit when the property belongs to someone else', async () => {
    let edited = false;
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}')) as { query?: string };
      if ((body.query || '').includes('propertyEdit')) edited = true;
      if ((body.query || '').includes('McpPropertyForEdit')) {
        return Response.json({
          data: {
            property: {
              id: PROPERTY,
              isBillingAddress: false,
              client: { id: 'client-other' },
              address: { street1: '100 Wrong Rd', city: 'Temecula', province: 'CA', postalCode: null, country: 'US' },
            },
          },
        });
      }
      return Response.json({ errors: [{ message: 'unexpected' }] });
    };
    await assert.rejects(
      () => updateBookedPropertyAddress(
        { propertyId: PROPERTY, clientId: CLIENT, jobId: 'job-3909', vapiCallId: CALL, street1: '42253 Via Nortada' },
        { token: 'test', fetchImpl },
      ),
      /propertyEdit was not called/,
    );
    assert.equal(edited, false);
  });
});

describe('address-correction wiring', () => {
  it('uses correctedAddress for this call id and does not scan the caller transcript', () => {
    const route = readFileSync(new URL('../../app/api/receptionist/webhook/route.ts', import.meta.url), 'utf8');
    assert.match(route, /decideAddressCorrection/);
    assert.match(route, /correctedAddress/);
    assert.match(route, /correctAddress/);
    assert.match(route, /readBackAlreadyGiven/);
    assert.doesNotMatch(route, /6 \* 60 \* 60/);
    assert.match(route, /storeAddressAudit/);
    const correct = route.slice(
      route.indexOf('async function applyExplicitAddressCorrection'),
      route.indexOf('async function insertOfficeBooking'),
    );
    assert.doesNotMatch(correct, /callerText|streetsInText|params\.reason/);
  });
});
