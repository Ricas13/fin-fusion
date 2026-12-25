INSERT INTO notification_preferences(event_type,telegram_enabled,email_enabled,discord_enabled,event_scope,customer_opt_in_allowed,display_name,description)
VALUES('operations.watchdog',TRUE,TRUE,TRUE,'admin',FALSE,'Site stopped, restarted or recovered','The watchdog on the server had to step in, for example to restart the website, or found something it must not repair by itself.')
ON CONFLICT(event_type) DO NOTHING;
