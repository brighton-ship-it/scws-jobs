import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkServiceAddressConfirmation } from './mike-call-fixes.ts';
import {
  cityNearStreet,
  parseServiceStreet,
  postalNear,
  sameServiceStreet,
  streetsInText,
} from './service-street.ts';

describe('parseServiceStreet', () => {
  it('accepts a house number and a street name', () => {
    for (const raw of [
      '42253 Via Nortada', '20382 Circle B Dr', '14000 Highway 78', '14000 Hwy 78', '10 CA-371',
      '100 Well Rd', '200 E Main St', '12 Main Street', '1234-A Main St', '0 Winding Canyon Rd',
      '12345 1/2 Oak Ln', '31666 Calle Ensenada', '4500 County Road 12', '123 Main St Apt 4',
      '123 Broadway', '2500 Camino Del Rio', '1550 Paseo Delicias', '3100 Avenida Del Sol',
      '1200 Sunset Loop', '777 Banner Grade', '31000 Rancho Vista', '900 Oak Ridge',
      '1400 Pine Hills', '28000 Mesa Grande', '4400 Deer Canyon', '1500 Elm Pt', '17 Sky Ranch',
    ]) {
      const parsed = parseServiceStreet(raw);
      assert.ok(parsed, raw);
      assert.match(parsed.houseNumber, /^\d/);
    }
    assert.equal(sameServiceStreet('20382 Circle B Drive', '20382 Circle B Dr'), true);
    assert.equal(sameServiceStreet('14000 Highway 78', '14000 Hwy 78'), true);
    assert.equal(sameServiceStreet('100 S Citrus Ave', '100 South Citrus Avenue'), true);
    assert.equal(sameServiceStreet('42253 Via Nortada', '100 Wrong Rd'), false);
  });

  it('rejects a garbled street with no house number', () => {
    for (const raw of ['Vienna Vienna Ortata', 'Out In', 'S Citrus Ave', 'Temecula', '123 St', '2 days', '300 feet', '1 Mile Marker', '2 dogs', 'Hwy 79', 'PO Box 123', 'Star Route 2 Box 5', '', '   ']) {
      assert.equal(parseServiceStreet(raw), null, raw);
    }
  });

  it('pulls the corrected street out of a callback note', () => {
    const text = 'Caller corrected the street from Vienna Vienna Ortata to 42253 Via Nortada in Temecula.';
    const streets = streetsInText(text);
    assert.equal(streets.length, 1);
    assert.equal(streets[0].streetLine, '42253 Via Nortada');
    assert.equal(cityNearStreet(text, streets[0]), 'Temecula');
    assert.equal(postalNear(text, streets[0].houseNumber), null);
    assert.equal(postalNear('42253 Via Nortada, 92592', '42253'), '92592');
    const apt = parseServiceStreet('42 Elm St Apt 4');
    assert.equal(apt?.streetLine, '42 Elm St');
    assert.equal(apt?.street2, 'Apt 4');
    assert.match(`${apt?.streetLine} ${apt?.street2}`, /Apt 4/);
    const half = parseServiceStreet('12345 1/2 Oak Ln');
    assert.match(half?.streetLine || '', /1\/2/);
    assert.match(half?.streetLine || '', /Oak Ln/);
  });
});

describe('book_job address gate', () => {
  it('tells Mike to ask again and spell the street back', () => {
    for (const address of ['Vienna Vienna Ortata', 'Out In']) {
      const decision = checkServiceAddressConfirmation(
        { address, city: 'Temecula', addressConfirmed: 'yes' },
        [
          { role: 'bot', text: `Just to confirm, the well is at ${address} in Temecula?` },
          { role: 'user', text: 'Yes.' },
        ],
      );
      assert.equal(decision.ok, false, address);
      if (!decision.ok) {
        assert.equal(decision.result.booked, false);
        assert.match(String(decision.result.message), /house number/i);
        assert.match(String(decision.result.message), /spell/i);
        assert.match(String(decision.result.message), /book_job again/i);
        assert.doesNotMatch(String(decision.result.message), /Do not call book_job again/);
      }
    }
  });

  it('still accepts a read-back that uses the short street form', () => {
    const decision = checkServiceAddressConfirmation(
      { address: '42253 Via Nortada', city: 'Temecula' },
      [
        { role: 'bot', text: 'Just to confirm, the well is at 42253 Via Nortada in Temecula?' },
        { role: 'user', text: 'Yes, that is the one.' },
      ],
    );
    assert.equal(decision.ok, true);
  });
});
