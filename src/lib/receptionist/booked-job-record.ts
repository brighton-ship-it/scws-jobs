/**
 * The missed-call texter skips a caller only when mikeCallFinished sees a real
 * booking. book_job creates the Jobber job and does not write that row, so a
 * finished booking was invisible and the cut-off text still went out.
 * Callback, emergency, and phone-inquiry rows do not count.
 */

import type { BookingRequestInsert } from './office-callback.ts';
import { storedPhoneFor } from './office-callback.ts';

export const BOOKED_JOB_SERVICE_TYPE = 'Job';

export function shouldRecordBookedJob(input: { testCall?: boolean; result: unknown }): boolean {
  if (input.testCall) return false;
  const result = input.result && typeof input.result === 'object' ? input.result as Record<string, unknown> : null;
  if (!result || result.booked !== true) return false;
  if (result.testMode === true) return false;
  if (result.addressUpdated === true) return false;
  return true;
}

export function bookingRowForBookedJob(input: {
  phone: string;
  name?: string | null;
  address?: string | null;
  city?: string | null;
  vapiCallId?: string | null;
  toolCallId?: string | null;
  jobId?: string | null;
  propertyId?: string | null;
  clientId?: string | null;
  propertyCount?: number | null;
}): BookingRequestInsert {
  const notes = [
    'Mike booked a service call.',
    input.jobId ? `jobber_job_id: ${input.jobId}` : '',
    input.propertyId ? `jobber_property_id: ${input.propertyId}` : '',
    input.clientId ? `jobber_client_id: ${input.clientId}` : '',
    input.propertyCount != null ? `jobber_property_count: ${input.propertyCount}` : '',
  ].filter(Boolean).join('\n');
  const row: BookingRequestInsert = {
    service_type: BOOKED_JOB_SERVICE_TYPE,
    customer_name: (input.name || 'Caller').slice(0, 255),
    phone: storedPhoneFor(input.phone || ''),
    email: null,
    address: (input.address || '').slice(0, 500),
    city: (input.city || '').slice(0, 100),
    notes,
    status: 'pending',
    source: 'phone',
  };
  if (input.vapiCallId) row.vapi_call_id = input.vapiCallId;
  if (input.toolCallId) row.tool_call_id = input.toolCallId;
  return row;
}

export function bookedJobRefFromNotes(notes: string | null | undefined): {
  jobId: string | null;
  propertyId: string | null;
  clientId: string | null;
  propertyCount: number | null;
} {
  const text = String(notes || '');
  const jobId = text.match(/jobber_job_id:\s*(\S+)/)?.[1] ?? null;
  const propertyId = text.match(/jobber_property_id:\s*(\S+)/)?.[1] ?? null;
  const clientId = text.match(/jobber_client_id:\s*(\S+)/)?.[1] ?? null;
  const count = text.match(/jobber_property_count:\s*(\d+)/)?.[1];
  return { jobId, propertyId, clientId, propertyCount: count == null ? null : Number(count) };
}

/** A booked call already has its Job row. Do not insert a second lead row. */
export function endOfCallLeadAction(hasJobRowForThisCall: boolean): 'update' | 'insert' {
  return hasJobRowForThisCall ? 'update' : 'insert';
}
