# Organizer calendar time changes

Google sync imports start/end changes for protected onboarding bookings from
only the verified organizer calendar and bound event identity. An audit event
preserves the booking ID and invitation receipt, updates the follow-up occurrence
as an exception, and invalidates stale schedule previews. It does not send an
invitation or write back to Google. Cadence and attendees are unchanged.

A provider version watermark includes unchanged observations, preventing stale
sync results from undoing a newer observation. Workspace/host/booking locks
serialize this with normal schedule edits and delivery claims. Pending Calpaca
operations retain ownership of their next calendar version; in-flight reminders
block importing a changed time until their outcome is settled. Unsent reminders
for the old time are superseded. New reminders use the current booking event as
their idempotency key and retain the existing 24-hour eligibility rules.

Existing uncompleted, unleased meeting-notes jobs are made eligible to recheck
on a time change; the worker still applies the meeting-end gate. Completed
reviews are not regenerated. Cancellations, recurrence replacement and attendee
changes are outside this importer. Reconciliation failures prevent cursor
advancement and flag the calendar unhealthy through the sync worker.

Migration 0066 adds booking_calendar_observations. Rollback can keep this additive
table; already imported times remain valid. Recover a blocked identity/version
only after checking the organizer event and delivery history; do not manufacture
email receipts. An existing organizer connection can be queued with
`enqueueSync(connectionId, {forceFull:true})` to replay its current sync window.

## Standard bookings

`importBookingTimeChanges` (`src/db/booking-time-import.ts`) does the same for
every other booking with a Google event: when the organizer moves the event in
their own calendar, the next sync records a `rescheduled` event marked
`calendarObserved` and moves the booking. Reminders, the dashboard and
availability then follow the new time; the 24-hour reminder re-arms for it
under the usual rules. No email or Google write is sent.

Only the organizer's copy counts: the event's organizer must be the synced
calendar and the booking's first host must own it, so attendee copies (which
share the event id) are ignored. Cancellations and all-day conversions are not
imported.

A move made in Calpaca must reach Google before Google is trusted again. The
invite job records each successful insert or patch in
`booking_calendar_observations`; until a write newer than the last Calpaca
move is recorded, the old Google time is never imported back. If that patch
fails, Google moves for the booking stay ignored until a later Calpaca write
succeeds.
