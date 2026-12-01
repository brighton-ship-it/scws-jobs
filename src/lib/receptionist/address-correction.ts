/**
 * After a job is booked, a corrected street has to land on the Jobber
 * property. A callback note alone leaves the tech with the transcribed address.
 */

import { editProperty } from '../jobber/mcp-property-edit.ts';
import type { JobberDeps } from '../jobber/quotes.ts';
import { bookedJobRefFromNotes } from './booked-job-record.ts';
import { parseServiceStreet, sameServiceStreet, type ServiceStreet } from './service-street.ts';

export type AddressUpdate = {
  propertyId: string;
  clientId: string;
  street1: string;
  street2?: string;
  city?: string;
  postalCode?: string;
  jobId: string | null;
  vapiCallId: string;
};

export type BookedJobForCorrection = {
  vapiCallId: string | null;
  notes?: string | null;
  address?: string | null;
  city?: string | null;
};

export type AddressCorrectionDecision =
  | { action: 'none' }
  | { action: 'read_back'; street: string; message: string }
  | { action: 'update'; plan: AddressUpdate }
  | { action: 'refuse'; reason: 'invalid_street' | 'multiple_properties' | 'missing_ids' | 'wrong_call'; message: string };

const YES = /^(?:yes|yeah|yep|yup|correct|that'?s right|that is right|that'?s the one)$/i;

function isYes(value: string | null | undefined): boolean {
  const text = String(value || '').trim().replace(/[.!]+$/g, '');
  return YES.test(text) || /\b(?:yes|yeah|yep|yup)\b/i.test(text);
}

export type ReadBackTurn = { role: string; text: string };

function mentionsStreet(text: string, street: ServiceStreet): boolean {
  const hay = text.toLowerCase();
  if (!hay.includes(street.houseNumber.toLowerCase())) return false;
  const word = street.streetName.split(/\s+/).find((token) => token.length >= 3);
  return !word || hay.includes(word.toLowerCase());
}

/** Mike already read this street and the caller said yes. A bare addressConfirmed is not this. */
export function readBackConfirmed(turns: ReadBackTurn[] | null | undefined, street: ServiceStreet): boolean {
  const list = turns || [];
  for (let i = 0; i < list.length; i++) {
    if (list[i].role !== 'bot' || !mentionsStreet(list[i].text, street)) continue;
    const reply: string[] = [];
    for (let j = i + 1; j < list.length && list[j].role === 'user'; j++) reply.push(list[j].text);
    if (reply.some((text) => isYes(text))) return true;
  }
  return false;
}

/**
 * A correction is only the street Mike put in correctedAddress (or a later
 * book_job address) for the Job row of this Vapi call. Caller lines are ignored.
 * The street is not written until addressConfirmed is a yes, so Mike reads it back first.
 */
export function decideAddressCorrection(input: {
  vapiCallId: string | null;
  row: BookedJobForCorrection | null;
  correctedAddress: string | null;
  addressConfirmed?: string | null;
  city?: string | null;
  postalCode?: string | null;
  /** This call already returned a read-back for this street, or the transcript shows one. */
  readBackSeen?: boolean;
  turns?: ReadBackTurn[] | null;
}): AddressCorrectionDecision {
  const streetRaw = (input.correctedAddress || '').trim();
  if (!streetRaw) return { action: 'none' };
  if (!input.vapiCallId || !input.row || input.row.vapiCallId !== input.vapiCallId) {
    return {
      action: 'refuse',
      reason: 'wrong_call',
      message: 'NOT UPDATED. There is no job from this call to correct. Do not change another job.',
    };
  }
  const parsed = parseServiceStreet(streetRaw);
  if (!parsed) {
    return {
      action: 'refuse',
      reason: 'invalid_street',
      message: 'NOT UPDATED. That is not a house number and a street. Ask again and spell the street name back.',
    };
  }
  if (sameServiceStreet(parsed.streetLine, input.row.address || '')) return { action: 'none' };
  const ref = bookedJobRefFromNotes(input.row.notes);
  if (!ref.propertyId || !ref.clientId || ref.propertyCount !== 1) {
    const reason = ref.propertyCount != null && ref.propertyCount !== 1 ? 'multiple_properties' : 'missing_ids';
    return {
      action: 'refuse',
      reason,
      message: reason === 'multiple_properties'
        ? 'NOT UPDATED. This client has more than one property. Call createCallback with the corrected street and let the office change it.'
        : 'NOT UPDATED. This call does not have one property to correct. Call createCallback with the corrected street.',
    };
  }
  const heardYes = readBackConfirmed(input.turns, parsed) || (input.readBackSeen === true && isYes(input.addressConfirmed));
  const spoken = parsed.street2 ? `${parsed.streetLine}, ${parsed.street2}` : parsed.streetLine;
  if (!heardYes) {
    return {
      action: 'read_back',
      street: spoken,
      message: `NOT UPDATED. Read this back and wait for a yes: "Just to confirm, the well is at ${spoken}?" Then call again with correctedAddress set to that street and addressConfirmed set to their yes.`,
    };
  }
  const city = (input.city || '').trim() || (input.row.city || '').trim() || undefined;
  return {
    action: 'update',
    plan: {
      propertyId: ref.propertyId,
      clientId: ref.clientId,
      jobId: ref.jobId,
      vapiCallId: input.vapiCallId,
      street1: parsed.streetLine,
      ...(parsed.street2 ? { street2: parsed.street2 } : {}),
      ...(city ? { city } : {}),
      ...(input.postalCode ? { postalCode: input.postalCode } : {}),
    },
  };
}

export type AddressAudit = {
  action: 'mike_address_correction';
  vapiCallId: string;
  jobId: string | null;
  propertyId: string;
  clientId: string;
  before: { street1: string | null; city: string | null; postalCode: string | null };
  after: { street1: string | null; street2?: string | null; city: string | null; postalCode: string | null };
};

/** Writes the street onto that client's one property. A client mismatch throws and does not write. */
export async function updateBookedPropertyAddress(
  plan: AddressUpdate,
  deps?: JobberDeps,
): Promise<AddressAudit> {
  const result = await editProperty(
    {
      propertyId: plan.propertyId,
      clientId: plan.clientId,
      dryRun: false,
      address: {
        street1: plan.street1,
        ...(plan.street2 ? { street2: plan.street2 } : {}),
        ...(plan.city ? { city: plan.city } : {}),
        ...(plan.postalCode ? { postalCode: plan.postalCode } : {}),
      },
    },
    deps,
  );
  return {
    action: 'mike_address_correction',
    vapiCallId: plan.vapiCallId,
    jobId: plan.jobId,
    propertyId: result.propertyId,
    clientId: plan.clientId,
    before: {
      street1: result.before.street1,
      city: result.before.city,
      postalCode: result.before.postalCode,
    },
    after: {
      street1: result.after.street1,
      street2: result.after.street2,
      city: result.after.city,
      postalCode: result.after.postalCode,
    },
  };
}
