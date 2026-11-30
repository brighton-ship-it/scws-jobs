/**
 * After a job is booked, a corrected street has to land on the Jobber
 * property. A callback note alone leaves the tech with the transcribed address.
 */

import { editProperty } from '../jobber/mcp-property-edit.ts';
import type { JobberDeps } from '../jobber/quotes.ts';
import { bookedJobRefFromNotes } from './booked-job-record.ts';
import {
  cityNearStreet,
  postalNear,
  sameServiceStreet,
  streetsInText,
  type ServiceStreet,
} from './service-street.ts';

/** A job created during this call. Older jobs with a different street stay a second job. */
export const SAME_CALL_ADDRESS_MS = 6 * 60 * 60 * 1000;

export function jobCreatedThisCall(createdAt: string | null | undefined, now: Date): boolean {
  const created = Date.parse(createdAt || '');
  return Number.isFinite(created) && created <= now.getTime() && now.getTime() - created <= SAME_CALL_ADDRESS_MS;
}

export type AddressUpdate = {
  propertyId: string;
  street1: string;
  city?: string;
  postalCode?: string;
};

export type BookedJobAddressRow = {
  notes?: string | null;
  address?: string | null;
  city?: string | null;
};

/** A new house-number street that is not the one already on the job. */
export function addressCorrectionPlan(input: {
  propertyId?: string | null;
  bookedStreet?: string | null;
  texts: Array<string | null | undefined>;
  city?: string | null;
}): AddressUpdate | null {
  if (!input.propertyId) return null;
  const blob = input.texts.filter((text) => typeof text === 'string' && text.trim()).join('\n');
  const streets = streetsInText(blob);
  const next = [...streets].reverse().find((street) => !sameServiceStreet(street.streetLine, input.bookedStreet || ''));
  if (!next) return null;
  const heardCity = cityNearStreet(blob, next);
  const city = heardCity || usableCity(input.city, next);
  const postalCode = postalNear(blob, next.houseNumber);
  return {
    propertyId: input.propertyId,
    street1: next.streetLine,
    ...(city ? { city } : {}),
    ...(postalCode ? { postalCode } : {}),
  };
}

function usableCity(city: string | null | undefined, street: ServiceStreet): string | undefined {
  const trimmed = (city || '').trim();
  if (!trimmed) return undefined;
  if (sameServiceStreet(trimmed, street.streetLine)) return undefined;
  if (/^\d/.test(trimmed)) return undefined;
  return trimmed;
}

export function correctionPlanFromBookedRow(
  row: BookedJobAddressRow | null | undefined,
  texts: Array<string | null | undefined>,
): AddressUpdate | null {
  if (!row) return null;
  const ref = bookedJobRefFromNotes(row.notes);
  return addressCorrectionPlan({
    propertyId: ref.propertyId,
    bookedStreet: row.address,
    texts,
    city: row.city,
  });
}

/** Writes the street onto the existing Jobber property. Does not email or text. */
export async function updateBookedPropertyAddress(
  plan: AddressUpdate,
  deps?: JobberDeps,
): Promise<{ street1: string; city: string | null; postalCode: string | null }> {
  const result = await editProperty(
    {
      propertyId: plan.propertyId,
      clientId: null,
      dryRun: false,
      address: {
        street1: plan.street1,
        ...(plan.city ? { city: plan.city } : {}),
        ...(plan.postalCode ? { postalCode: plan.postalCode } : {}),
      },
    },
    deps,
  );
  return {
    street1: result.after.street1 || plan.street1,
    city: result.after.city,
    postalCode: result.after.postalCode,
  };
}
