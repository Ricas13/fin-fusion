-- Tell admins when their sign-in page is being attacked.
INSERT INTO notification_preferences(
    event_type,telegram_enabled,email_enabled,discord_enabled,event_scope,customer_opt_in_allowed,display_name,description
) VALUES (
    'security.login.attack',TRUE,TRUE,TRUE,'admin',FALSE,'Admin sign-in attack',
    'Someone is guessing admin passwords or sending attack code to the admin sign-in page.'
)
ON CONFLICT(event_type) DO NOTHING;

-- Direct messages Discord will never accept are not failures anyone can act on.
UPDATE notification_outbox
SET status='cancelled',updated_at=NOW(),
    last_error='Not delivered: this person no longer shares a Discord server with the bot, or does not accept its messages.'
WHERE channel='discord' AND status='dead' AND last_error ~ '"code": ?(50278|50007)'
  AND NOT EXISTS (
      SELECT 1 FROM admin_communication_preferences a WHERE a.discord_user_id=notification_outbox.destination
  );
