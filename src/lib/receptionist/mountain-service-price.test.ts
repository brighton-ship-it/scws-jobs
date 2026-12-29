import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MOUNTAIN_SERVICE_CALL_USD,
  MOUNTAIN_SERVICE_CITIES,
  MOUNTAIN_SERVICE_ZIPS,
  STANDARD_SERVICE_CALL_USD,
  isMountainServiceZone,
  matchedMountainCity,
  serviceCallPriceSpoken,
  serviceCallPriceUsd,
} from './mountain-service-price.ts';
import {
  MIKE_MOUNTAIN_SERVICE_PRICE_RULE,
  MOUNTAIN_SERVICE_PRICE_HEADING,
  applyMountainServicePriceRule,
} from './mountain-service-price-prompt.ts';
import { applyMikeCallFixes, MIKE_CALL_RULES } from './mike-call-fixes.ts';
import { checkServiceArea, decideBookingArea } from './service-area.ts';
import { textAgentSystemPrompt, scrubReply } from './text-agent.ts';
import { SARAH_AFTER_HOURS_BOOKING } from './booking-prompt.ts';

const PROMPT = `Hey, this is Mike with Southern California Well Service. Just a heads up, this call's recorded. What's going on with your well?
Voice stays on the current assistant voice. Routing stays on the shop leg, then Mike.
MIKE_CALLBACKS_ENABLED stays off.

## NEVER GO SILENT (hard rule)
After EVERY tool result you must speak in the same turn.
`;

describe('mountain service-call price', () => {
  it('returns $400 for every listed Big Bear / mountain city', () => {
    for (const city of MOUNTAIN_SERVICE_CITIES) {
      assert.equal(isMountainServiceZone(city), true, city);
      assert.equal(serviceCallPriceUsd(city), MOUNTAIN_SERVICE_CALL_USD, city);
      assert.equal(serviceCallPriceUsd({ city }), MOUNTAIN_SERVICE_CALL_USD, city);
    }
  });

  it('returns $400 for every listed mountain ZIP', () => {
    for (const zip of MOUNTAIN_SERVICE_ZIPS) {
      assert.equal(isMountainServiceZone(zip), true, zip);
      assert.equal(serviceCallPriceUsd({ zip }), MOUNTAIN_SERVICE_CALL_USD, zip);
      assert.equal(serviceCallPriceUsd(`100 Main St, CA ${zip}`), MOUNTAIN_SERVICE_CALL_USD, zip);
      assert.equal(serviceCallPriceUsd({ zip: `${zip}-1234` }), MOUNTAIN_SERVICE_CALL_USD, zip);
    }
  });

  it('keeps normal service areas at $200', () => {
    for (const city of ['Ramona', 'Temecula', 'Valley Center', 'Escondido', 'Anza', 'Barstow', 'Wrightwood', 'Yucaipa', 'Idyllwild']) {
      assert.equal(isMountainServiceZone(city), false, city);
      assert.equal(serviceCallPriceUsd({ city }), STANDARD_SERVICE_CALL_USD, city);
    }
    assert.equal(serviceCallPriceUsd({ zip: '92065' }), STANDARD_SERVICE_CALL_USD);
    assert.equal(serviceCallPriceUsd({ zip: '92311' }), STANDARD_SERVICE_CALL_USD);
    assert.equal(serviceCallPriceUsd({ city: 'San Bernardino' }), STANDARD_SERVICE_CALL_USD);
  });

  it('matches case-insensitively and ignores extra whitespace', () => {
    assert.equal(serviceCallPriceUsd('  BIG BEAR LAKE  '), MOUNTAIN_SERVICE_CALL_USD);
    assert.equal(serviceCallPriceUsd({ city: 'big bear city' }), MOUNTAIN_SERVICE_CALL_USD);
    assert.equal(serviceCallPriceUsd({ town: '  Lake   Arrowhead ' }), MOUNTAIN_SERVICE_CALL_USD);
    assert.equal(serviceCallPriceUsd({ city: 'TWIN PEAKS' }), MOUNTAIN_SERVICE_CALL_USD);
    assert.equal(matchedMountainCity('  green valley lake, ca '), 'Green Valley Lake');
    assert.equal(serviceCallPriceUsd({ address: '12 Pine Rd', city: '  crestline  ', zip: ' 92325 ' }), MOUNTAIN_SERVICE_CALL_USD);
    assert.equal(serviceCallPriceUsd('  ramona  '), STANDARD_SERVICE_CALL_USD);
  });

  it('does not treat a partial or unrelated name as the mountain zone', () => {
    assert.equal(isMountainServiceZone('Bear'), false);
    assert.equal(isMountainServiceZone('Green Valley'), false);
    assert.equal(isMountainServiceZone('Lake'), false);
    assert.equal(serviceCallPriceUsd({ city: 'Ramona', zip: '92065' }), STANDARD_SERVICE_CALL_USD);
  });

  it('does not price mountain-named streets as $400', () => {
    const streets = [
      '456 Big Bear Blvd, Ramona',
      '789 Lake Arrowhead Dr, Escondido',
      '12 Twin Peaks Ln, Julian',
      '123 Sugarloaf Mountain Rd, Ramona',
      'Moonridge Dr, Temecula',
    ];
    for (const address of streets) {
      assert.equal(serviceCallPriceUsd(address), STANDARD_SERVICE_CALL_USD, address);
      assert.equal(decideBookingArea(address).serviceCallPriceUsd, STANDARD_SERVICE_CALL_USD, address);
      assert.equal(checkServiceArea(address).result.serviceCallPriceUsd, STANDARD_SERVICE_CALL_USD, address);
    }
    assert.equal(serviceCallPriceUsd({ address: '456 Big Bear Blvd', city: 'Ramona' }), STANDARD_SERVICE_CALL_USD);
    assert.equal(serviceCallPriceUsd({ address: '789 Lake Arrowhead Dr', city: 'Escondido' }), STANDARD_SERVICE_CALL_USD);
    assert.equal(serviceCallPriceUsd({ address: '12 Twin Peaks Ln', city: 'Julian' }), STANDARD_SERVICE_CALL_USD);
    assert.equal(serviceCallPriceUsd({ address: '123 Sugarloaf Mountain Rd', city: 'Ramona' }), STANDARD_SERVICE_CALL_USD);
    assert.equal(serviceCallPriceUsd({ address: 'Moonridge Dr', city: 'Temecula' }), STANDARD_SERVICE_CALL_USD);
    assert.equal(serviceCallPriceUsd('Ramona, 456 Big Bear Blvd'), STANDARD_SERVICE_CALL_USD);
  });

  it('does not treat a street number that looks like a ZIP as a mountain ZIP', () => {
    assert.equal(serviceCallPriceUsd('92315 Main St, Ramona'), STANDARD_SERVICE_CALL_USD);
    assert.equal(serviceCallPriceUsd({ address: '92315 Main St', city: 'Ramona' }), STANDARD_SERVICE_CALL_USD);
    assert.equal(decideBookingArea('92315 Main St, Ramona').serviceCallPriceUsd, STANDARD_SERVICE_CALL_USD);
  });

  it('lets an explicit non-mountain city win over a mountain ZIP', () => {
    assert.equal(serviceCallPriceUsd({ city: 'Ramona', zip: '92315' }), STANDARD_SERVICE_CALL_USD);
    assert.equal(serviceCallPriceUsd({ city: 'Ramona', postalCode: '92315' }), STANDARD_SERVICE_CALL_USD);
    assert.equal(
      decideBookingArea({ city: 'Ramona', address: '100 Main St', zip: '92315' }).serviceCallPriceUsd,
      STANDARD_SERVICE_CALL_USD,
    );
    assert.equal(serviceCallPriceUsd({ zip: '92315' }), MOUNTAIN_SERVICE_CALL_USD);
    assert.equal(serviceCallPriceUsd({ city: 'Big Bear Lake', zip: '92315' }), MOUNTAIN_SERVICE_CALL_USD);
  });

  it('recognizes Bigbear spellings and nearby mountain hamlets', () => {
    for (const city of ['Bigbear', 'Bigbear Lake', 'Bigbear City', 'Crest Park', 'Cedar Pines Park', 'Lake Gregory']) {
      assert.equal(serviceCallPriceUsd(city), MOUNTAIN_SERVICE_CALL_USD, city);
      assert.equal(serviceCallPriceUsd({ city }), MOUNTAIN_SERVICE_CALL_USD, city);
    }
    assert.equal(serviceCallPriceUsd('Crest'), STANDARD_SERVICE_CALL_USD);
    assert.equal(serviceCallPriceUsd({ city: 'Crest' }), STANDARD_SERVICE_CALL_USD);
  });

  it('prices comma-less street addresses from the town after the street suffix', () => {
    assert.equal(serviceCallPriceUsd('123 Pine St Big Bear Lake'), MOUNTAIN_SERVICE_CALL_USD);
    assert.equal(serviceCallPriceUsd('123 Pine St Big Bear Lake CA 92315'), MOUNTAIN_SERVICE_CALL_USD);
    assert.equal(serviceCallPriceUsd('123 Pine St. Big Bear Lake'), MOUNTAIN_SERVICE_CALL_USD);
    assert.equal(serviceCallPriceUsd({ address: '123 Pine St Big Bear Lake' }), MOUNTAIN_SERVICE_CALL_USD);
    assert.equal(decideBookingArea('123 Pine St Big Bear Lake').serviceCallPriceUsd, MOUNTAIN_SERVICE_CALL_USD);
    assert.equal(checkServiceArea('123 Pine St Big Bear Lake CA 92315').result.serviceCallPriceUsd, MOUNTAIN_SERVICE_CALL_USD);

    assert.equal(serviceCallPriceUsd('456 Big Bear Blvd Ramona'), STANDARD_SERVICE_CALL_USD);
    assert.equal(serviceCallPriceUsd('92315 Main St Ramona'), STANDARD_SERVICE_CALL_USD);
    assert.equal(decideBookingArea('456 Big Bear Blvd Ramona').serviceCallPriceUsd, STANDARD_SERVICE_CALL_USD);
    assert.equal(decideBookingArea('92315 Main St Ramona').serviceCallPriceUsd, STANDARD_SERVICE_CALL_USD);
    assert.equal(serviceCallPriceUsd({ address: '456 Big Bear Blvd Ramona' }), STANDARD_SERVICE_CALL_USD);
    assert.equal(serviceCallPriceUsd({ address: '92315 Main St Ramona' }), STANDARD_SERVICE_CALL_USD);
  });

  it('spoken mountain quote covers travel and the first hour', () => {
    assert.match(serviceCallPriceSpoken(400), /four hundred dollar service call/);
    assert.match(serviceCallPriceSpoken(400), /travel and the first hour/);
    assert.match(serviceCallPriceSpoken(200), /two hundred dollar service call/);
    assert.match(serviceCallPriceSpoken(200), /covers the first hour/);
  });
});

describe('mountain price on service-area and prompt builders', () => {
  it('checkServiceArea quotes $400 in the mountain zone and $200 elsewhere', () => {
    for (const location of ['Big Bear Lake', 'Sugarloaf', 'Twin Peaks', '92315', 'Lake Arrowhead, CA 92352']) {
      const { result } = checkServiceArea(location);
      assert.equal(result.bookable, true, location);
      assert.equal(result.serviceCallPriceUsd, 400, location);
      assert.equal(result.driveSurchargeUsd, 0, location);
      assert.equal(result.driveLine, null, location);
      assert.match(result.message, /four hundred dollar service call/);
      assert.match(result.bookingRule, /\$400/);
    }
    for (const location of ['Ramona', 'Temecula', 'Valley Center', 'Escondido']) {
      const result = decideBookingArea(location);
      assert.equal(result.serviceCallPriceUsd, 200, location);
      assert.doesNotMatch(result.message, /four hundred/);
    }
    const barstow = decideBookingArea('Barstow');
    assert.equal(barstow.serviceCallPriceUsd, 200);
    assert.ok(barstow.driveSurchargeUsd > 0);
  });

  it('prompt rule names the mountain cities, ZIPs, and $400 rate', () => {
    assert.match(MIKE_MOUNTAIN_SERVICE_PRICE_RULE, /Big Bear mountain service call \(HARD RULE\)/);
    assert.match(MIKE_MOUNTAIN_SERVICE_PRICE_RULE, /four hundred dollar service call/);
    assert.match(MIKE_MOUNTAIN_SERVICE_PRICE_RULE, /covers travel and the first hour/);
    for (const city of MOUNTAIN_SERVICE_CITIES) {
      assert.match(MIKE_MOUNTAIN_SERVICE_PRICE_RULE, new RegExp(city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
    for (const zip of MOUNTAIN_SERVICE_ZIPS) {
      assert.match(MIKE_MOUNTAIN_SERVICE_PRICE_RULE, new RegExp(zip));
    }
    assert.match(MIKE_CALL_RULES, /Big Bear mountain service call/);
    assert.match(SARAH_AFTER_HOURS_BOOKING, /\$400/);
    assert.match(textAgentSystemPrompt(new Date('2026-12-29T17:00:00Z'), '+19095550100'), /\$400 service call/);
  });

  it('prompt patch inserts the rule once and leaves greeting, voice, and routing alone', () => {
    const once = applyMountainServicePriceRule(PROMPT);
    const twice = applyMountainServicePriceRule(once);
    assert.equal(twice, once);
    assert.match(once, new RegExp(MOUNTAIN_SERVICE_PRICE_HEADING.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(once, /Hey, this is Mike with Southern California Well Service\. Just a heads up, this call's recorded\./);
    assert.match(once, /Routing stays on the shop leg, then Mike\./);
    assert.match(once, /MIKE_CALLBACKS_ENABLED stays off/);
    assert.equal(once.includes('MIKE_CALLBACKS_ENABLED=true'), false);

    const withFixes = applyMikeCallFixes(PROMPT);
    assert.match(withFixes, /Big Bear mountain service call \(HARD RULE\)/);
    assert.equal(applyMikeCallFixes(withFixes), withFixes);
  });

  it('does not enable callbacks or call Vapi', () => {
    const priceSrc = readFileSync(new URL('./mountain-service-price.ts', import.meta.url), 'utf8');
    const promptSrc = readFileSync(new URL('./mountain-service-price-prompt.ts', import.meta.url), 'utf8');
    for (const src of [priceSrc, promptSrc]) {
      assert.equal(src.includes('MIKE_CALLBACKS_ENABLED=true'), false);
      assert.equal(src.includes('firstMessage'), false);
      assert.equal(src.includes('api.vapi.ai'), false);
    }
  });

  it('SMS scrub keeps the $400 mountain service call', () => {
    assert.equal(scrubReply('That is a $400 service call.'), 'That is a $400 service call.');
    assert.equal(scrubReply('A pump is $2,500 and the visit is $400.'), 'A pump is a price and the visit is $400.');
  });
});
