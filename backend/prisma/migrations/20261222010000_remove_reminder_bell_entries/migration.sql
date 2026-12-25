-- Reminders no longer create notification-bell entries (they use the pop-up/push on All Pending only).
-- Remove the entries the first version of the feature left behind. Touches only rows of type REMINDER.
DELETE FROM "app_notifications" WHERE "type" = 'REMINDER';
