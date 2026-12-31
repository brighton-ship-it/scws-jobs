import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allowedTechsForLocation, primaryServiceTechs } from './tech-assignment.ts';
import { lookupOpenSlots } from './open-slots.ts';

const here = dirname(fileURLToPath(import.meta.url));
const bookingRoute = readFileSync(join(here, '../../app/api/booking/route.ts'), 'utf8');

const DAVID = {
  id: 'Z2lkOi8vSm9iYmVyL1VzZXIvNDQ1ODAxNQ==',
  name: { full: 'David Tucker' },
  email: { raw: 'david@scwellservice.com' },
};
const MARSHALL = {
  id: 'Z2lkOi8vSm9iYmVyL1VzZXIvMjkxMTA4Mg==',
  name: { full: 'Marshall Car' },
  email: { raw: 'marshall@scwellservice.com' },
};
const COWIN = { id: 'user-cowin', name: { full: 'Cowin' }, email: { raw: 'cowin@scwellservice.com' } };
const JEREMIAH = {
  id: 'Z2lkOi8vSm9iYmVyL1VzZXIvNDQzODgyOQ==',
  name: { full: 'Jeremiah Biliunas' },
  email: { raw: 'jeremiah@scwellservice.com' },
};
const BRIAN = { id: 'user-brian', name: { full: 'Brian Eads' }, email: { raw: 'brian@scwellservice.com' } };
const CHRIS = { id: 'user-chris', name: { full: 'Chris Glass' }, email: { raw: 'christopher@scwellservice.com' } };
const DOUG = { id: 'user-doug', name: { full: 'Doug Pollack' } };

describe('online booking path and shared service-call pool', () => {
  it('the public /api/booking intake stores a request and does not assign a technician', () => {
    assert.equal(/lookupOpenSlots|tech-assignment|assignedUsers|David Tucker|Brian Eads/.test(bookingRoute), false);
    assert.match(bookingRoute, /booking_requests/);
  });

  it('the shared slot lookup used by AI booking offers David Tucker first for online-origin cities', async () => {
    assert.deepEqual(
      primaryServiceTechs().map((tech) => tech.name),
      ['David Tucker', 'Marshall Car', 'Cowin', 'Jeremiah Biliunas', 'Brian Eads']
    );
    assert.equal(allowedTechsForLocation({ city: 'Ramona' })[0].email, 'david@scwellservice.com');

    const result = await lookupOpenSlots(
      { city: 'Ramona', address: '100 Well Rd' },
      {
        now: new Date('2026-09-04T00:30:00.000Z'),
        accessToken: 'test-token',
        fetchFn: async (_url, init) => {
          const query = JSON.parse(String(init?.body || '{}')).query || '';
          if (String(query).includes('ShopUsers')) {
            return new Response(JSON.stringify({ data: { users: { nodes: [DAVID, MARSHALL, COWIN, JEREMIAH, BRIAN, CHRIS, DOUG] } } }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ data: { visits: { nodes: [] } } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      }
    );
    assert.equal(result.openSlots[0]?.technician, 'David Tucker');
    assert.equal(result.openSlots[0]?.technicianId, DAVID.id);
    assert.equal(result.openSlots.some((slot) => slot.technician === 'Chris Glass'), false);
    assert.equal(result.openSlots.some((slot) => /doug|pollack/i.test(slot.technician)), false);
  });
});
