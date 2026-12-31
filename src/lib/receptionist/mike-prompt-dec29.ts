/**
 * Mike prompt and lookupCustomer tool-message paste for the Dec 28–29 review.
 *
 * Source of truth for:
 * - spoken filler when lookupCustomer starts
 * - ask HP and phase before an equipment ballpark
 * - "speak to a person" asks name and what's going on immediately
 *
 * applyMikeDec29Fixes edits those sentences. It does not change the greeting,
 * voice, call routing, or MIKE_CALLBACKS_ENABLED. This file does not call Vapi.
 * After merge, paste the updated prompt and lookupCustomer tool messages onto
 * the live "SCWS Receptionist" assistant. Deploying this repo does not sync Vapi.
 */

export const LOOKUP_FILLER_HEADING = '## lookupCustomer filler (HARD RULE)';
export const SPEAK_TO_PERSON_HEADING = '## Speak to a person (HARD RULE)';
export const LOOKUP_CUSTOMER_START_MESSAGE = 'One sec, let me pull that up.';

export const MIKE_LOOKUP_FILLER_RULE = `${LOOKUP_FILLER_HEADING}
When you are about to call lookupCustomer, say exactly "${LOOKUP_CUSTOMER_START_MESSAGE}" in that same turn, then call the tool. Do not go silent while it runs. After the result, keep going with the caller's problem.`;

export const MIKE_SPEAK_TO_PERSON_RULE = `${SPEAK_TO_PERSON_HEADING}
If the caller asks to speak to a person, a human, the office, or someone real: immediately ask for their name and what's going on, in one turn. Do not explain that you are an assistant first, and do not add extra back-and-forth. After they give a name and the issue, call createCallback once with that name and reason. If they already gave a name or the problem, do not ask for that piece again.`;

export const LOOKUP_CUSTOMER_TOOL_MESSAGES = [
  {
    type: 'request-start',
    content: LOOKUP_CUSTOMER_START_MESSAGE,
  },
] as const;

const INSERT_BEFORE = '## NEVER GO SILENT (hard rule)';

const RULES = [MIKE_LOOKUP_FILLER_RULE, MIKE_SPEAK_TO_PERSON_RULE] as const;

function headingOf(section: string): string {
  return section.split('\n')[0];
}

/** Insert the Dec 29 speech rules. Idempotent. Leaves greeting and routing alone. */
export function applyMikeDec29Fixes(prompt: string): string {
  let next = prompt;
  for (let i = RULES.length - 1; i >= 0; i--) {
    const section = RULES[i];
    if (next.includes(headingOf(section))) continue;
    if (!next.includes(INSERT_BEFORE)) {
      throw new Error('Mike prompt is missing the NEVER GO SILENT anchor');
    }
    next = next.replace(INSERT_BEFORE, `${section}\n\n${INSERT_BEFORE}`);
  }
  return next;
}
