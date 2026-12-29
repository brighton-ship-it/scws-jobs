-- Store Vapi endedReason and Mike's call outcome so the missed-call text
-- cron can skip "Looks like we got cut off" after a normal ending, callback,
-- emergency, or booking. Does not text or dial. MIKE_CALLBACKS_ENABLED stays off.
-- Until this is applied, the webhook retries the call update without these
-- columns, and the text cron falls back to booking_requests, duration, and transcript.

ALTER TABLE receptionist_calls
  ADD COLUMN IF NOT EXISTS ended_reason TEXT,
  ADD COLUMN IF NOT EXISTS call_outcome TEXT;

COMMENT ON COLUMN receptionist_calls.ended_reason IS
  'Vapi endedReason from the end-of-call report, for example assistant-ended-call or customer-ended-call.';

COMMENT ON COLUMN receptionist_calls.call_outcome IS
  'Mike outcome for this call: booked, emergency, callback, or none.';
