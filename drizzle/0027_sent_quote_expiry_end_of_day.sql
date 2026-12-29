-- One-time repair of expiry dates typed in by staff on sent quotes. They were
-- saved as midnight UTC, which is the evening before in the shop's time zone.
-- Moves each to the last millisecond of the day that was typed, as
-- endOfAppCalendarDay (app/lib/business-days.ts) now does. Dates set on send
-- carry the time of sending, or already end the day, so they do not match.
UPDATE "quotes"
SET "valid_until" = (("valid_until" + interval '1 day') AT TIME ZONE 'America/New_York') AT TIME ZONE 'UTC' - interval '1 millisecond'
WHERE "status" = 'Sent'
  AND "valid_until" = date_trunc('day', "valid_until");
