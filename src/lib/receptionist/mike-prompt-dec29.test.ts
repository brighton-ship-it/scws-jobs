import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  LOOKUP_CUSTOMER_START_MESSAGE,
  LOOKUP_CUSTOMER_TOOL_MESSAGES,
  MIKE_LOOKUP_FILLER_RULE,
  MIKE_SPEAK_TO_PERSON_RULE,
  applyMikeDec29Fixes,
} from './mike-prompt-dec29.ts';
import { MIKE_CALL_RULES } from './mike-call-fixes.ts';
import { MIKE_EQUIPMENT_SALE_PRICE, applyEquipmentSalePriceRule } from './equipment-price-prompt.ts';

const PROMPT = `Hey, this is Mike with Southern California Well Service. Just a heads up, this call's recorded. What's going on with your well?
Voice stays on the current assistant voice. Routing stays on the shop leg, then Mike.
MIKE_CALLBACKS_ENABLED stays off.

## NEVER GO SILENT (hard rule)
After EVERY tool result you must speak in the same turn.
`;

describe('Dec 29 Mike prompt fixes', () => {
  it('adds a lookupCustomer filler and a speak-to-a-person rule without changing the greeting', () => {
    const once = applyMikeDec29Fixes(PROMPT);
    const twice = applyMikeDec29Fixes(once);
    assert.equal(twice, once);
    assert.match(once, /One sec, let me pull that up/);
    assert.match(once, /lookupCustomer filler/);
    assert.match(once, /speak to a person, a human, the office, or someone real/);
    assert.match(once, /immediately ask for their name and what's going on/);
    assert.match(once, /Hey, this is Mike with Southern California Well Service/);
    assert.match(once, /Routing stays on the shop leg, then Mike/);
    assert.equal(LOOKUP_CUSTOMER_START_MESSAGE, 'One sec, let me pull that up.');
    assert.equal(LOOKUP_CUSTOMER_TOOL_MESSAGES[0].type, 'request-start');
    assert.equal(LOOKUP_CUSTOMER_TOOL_MESSAGES[0].content, LOOKUP_CUSTOMER_START_MESSAGE);
    assert.match(MIKE_CALL_RULES, /One sec, let me pull that up/);
    assert.match(MIKE_CALL_RULES, /Speak to a person/);
    assert.equal(MIKE_LOOKUP_FILLER_RULE.includes('firstMessage'), false);
    assert.equal(MIKE_SPEAK_TO_PERSON_RULE.includes('MIKE_CALLBACKS_ENABLED=true'), false);
  });

  it('asks HP and phase before any equipment ballpark, including the half-horse J5S', () => {
    assert.match(MIKE_EQUIPMENT_SALE_PRICE, /first ask horsepower \(HP\) and phase/);
    assert.match(MIKE_EQUIPMENT_SALE_PRICE, /Do not give any ballpark price until HP and phase are known/);
    assert.match(MIKE_EQUIPMENT_SALE_PRICE, /do not quote the half-horse J5S/);
    const prior = [
      'Say the two hundred dollar fee once per call, when you offer a service slot, and never repeat it unless the caller asks. If they are only asking the price of equipment they want to buy, do not say the fee (see Equipment sale price).',
      'PRICE FIRST: if the caller\'s first question is the price of a service visit or a repair, answer briefly in one sentence, then go straight to the problem: "It\'s a two hundred dollar service call, and that covers the first hour. What\'s going on with it?" Say it exactly that short; don\'t add "that\'s the service-call fee" or list other rates unless they ask. If they ask the price of a pump, booster, tank, or other equipment they want to buy, follow Equipment sale price and do not answer with the service call.',
      '## PRICE OBJECTION (hard rule)\nThis push is only for the service-call fee. If they hesitate at an equipment ballpark, do not pivot them into a diagnostic visit; offer once to have the office confirm the equipment price.\nIf the caller says the service-call price is too much or hesitates',
      'asks what a repair would cost, or wants to talk about water test results',
      'Pure new-well drilling quotes, billing/invoice questions, and vendor sales calls are still callbacks. A customer who only wants the price of a pump, booster, tank, or other equipment to buy is not this pitch: follow Equipment sale price, and do not require a diagnostic visit to hear that price.',
      '- Never invent anything: no appointments, dates, times, technician names, account details, or "I see your appointment." Do not invent an installed repair price. Equipment-only ballparks in Equipment sale price, and the listed ranges under The $200 service call, are allowed. Any other price only if a tool result returned it.',
      'answer their question (the two hundred dollar service call, or the equipment ballpark if they asked to buy equipment), and keep going.',
      'Never mention payment plans or financing. Never give an exact installed repair quote. An equipment-only ballpark under Equipment sale price is allowed.',
      'if the caller asks what an inspection costs, don\'t ask extra questions about it; say "The office handles inspection pricing.',
      'Repair pricing questions and water test result questions DO get the diagnostic visit pitch first (see DIAGNOSTIC VISIT PITCH). A caller who wants to buy a pump, booster, tank, or other equipment is Equipment sale price, not this pitch.',
      '  - Never invent a price that is not a catalog street price, a known range, or an equipment-only ballpark under Equipment sale price. A pump, booster, tank, or other equipment the caller wants to buy follows Equipment sale price: give that ballpark and do not withhold it. For a service that is not on this list and is not an equipment purchase, give no made-up number and offer to have the office confirm.',
      '## Equipment sale price (HARD RULE)',
      'When a caller asks the price of a pump, booster, tank, motor, filter, control, or other equipment they want to buy (direct sale, pickup, or shipping), give an equipment-only ballpark in that same turn. Do not require a service call first. Do not open with the two hundred dollar visit. Do not say you cannot give a number and then pitch a diagnostic.',
      '## NEVER GO SILENT (hard rule)',
    ].join('\n');
    const next = applyEquipmentSalePriceRule(prior);
    assert.match(next, /first ask horsepower \(HP\) and phase/);
    assert.equal(next.includes('shipping), give an equipment-only ballpark in that same turn.'), false);
  });

  it('does not call Vapi or turn callbacks on', () => {
    const src = readFileSync(new URL('./mike-prompt-dec29.ts', import.meta.url), 'utf8');
    assert.equal(src.includes('api.vapi.ai'), false);
    assert.equal(src.includes('MIKE_CALLBACKS_ENABLED=true'), false);
    assert.match(src, /Deploying this repo does not sync Vapi/);
  });
});
