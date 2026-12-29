/**
 * Mike prompt rule: Big Bear / San Bernardino Mountain service calls are $400.
 *
 * applyMountainServicePriceRule pastes the hard rule into the SCWS Receptionist
 * system prompt. It does not change the greeting, voice, routing, or
 * MIKE_CALLBACKS_ENABLED. This file does not call Vapi.
 */

import {
  MOUNTAIN_SERVICE_CALL_USD,
  MOUNTAIN_SERVICE_CITIES,
  MOUNTAIN_SERVICE_ZIPS,
  STANDARD_SERVICE_CALL_USD,
} from './mountain-service-price.ts';

export const MOUNTAIN_SERVICE_PRICE_HEADING = '## Big Bear mountain service call (HARD RULE)';

const CITY_LIST = MOUNTAIN_SERVICE_CITIES.join(', ');
const ZIP_LIST = MOUNTAIN_SERVICE_ZIPS.join(', ');

export const MIKE_MOUNTAIN_SERVICE_PRICE_RULE = `${MOUNTAIN_SERVICE_PRICE_HEADING}
A service call in Big Bear and the surrounding San Bernardino Mountain area is ${MOUNTAIN_SERVICE_CALL_USD} dollars, not ${STANDARD_SERVICE_CALL_USD}. That ${MOUNTAIN_SERVICE_CALL_USD} dollar service call covers travel and the first hour of diagnostics or service. This applies to ${CITY_LIST}, and ZIP codes ${ZIP_LIST}.
- If the caller has not given a city or ZIP yet, the standing quote stays a two hundred dollar service call that covers the first hour. Once the well city or ZIP is one of those mountain places, quote the four hundred dollar service call instead.
- When the well is in that mountain area, say: "It's a four hundred dollar service call, and that covers travel and the first hour." Do not quote two hundred dollars for those places. Do not add a separate drive surcharge on top of the four hundred dollars.
- Everywhere else, the service call stays two hundred dollars for the first hour, then two hundred an hour. A drive surcharge still applies only outside this mountain zone, and only when a tool result includes one.
- This overrides PRICE FIRST, DIAGNOSTIC VISIT PITCH, PRICE OBJECTION, Equipment sale price standing rates, and the other two-hundred-dollar service-call lines when the well is in that mountain area.
- After-hours labor after the first hour stays two hundred an hour for a one-man crew, and a two-man crew stays three hundred an hour.`;

const INSERT_BEFORE = '## NEVER GO SILENT (hard rule)';

/** Insert the mountain $400 rule. Idempotent. Leaves every other line as it was. */
export function applyMountainServicePriceRule(prompt: string): string {
  if (prompt.includes(MOUNTAIN_SERVICE_PRICE_HEADING)) return prompt;
  if (!prompt.includes(INSERT_BEFORE)) {
    throw new Error('Mike prompt is missing the NEVER GO SILENT anchor');
  }
  return prompt.replace(INSERT_BEFORE, `${MIKE_MOUNTAIN_SERVICE_PRICE_RULE}\n\n${INSERT_BEFORE}`);
}
