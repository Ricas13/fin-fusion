BEGIN;

-- Waiting list for the Free Server. Places used to go to whoever refreshed at the right moment; now a freed place goes to the
-- customer who has waited longest. One open entry per customer; closed entries are kept as history.
CREATE TABLE IF NOT EXISTS free_server_waitlist (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_id uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    joined_at timestamptz NOT NULL DEFAULT NOW(),
    closed_at timestamptz,
    outcome text CHECK (outcome IS NULL OR outcome IN ('placed','left','not_eligible')),
    next_attempt_at timestamptz NOT NULL DEFAULT NOW(),
    last_error text,
    CONSTRAINT free_server_waitlist_closed_check CHECK ((closed_at IS NULL) = (outcome IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS free_server_waitlist_one_open_idx ON free_server_waitlist(customer_id) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS free_server_waitlist_queue_idx ON free_server_waitlist(joined_at,id) WHERE closed_at IS NULL;

-- Customer emails about their own Free Server place. They are service messages, always sent.
INSERT INTO notification_preferences(event_type,telegram_enabled,email_enabled,discord_enabled,event_scope,customer_opt_in_allowed,display_name,description)
VALUES
    ('customer.free_server.warning',FALSE,TRUE,FALSE,'customer',FALSE,'Free Server place at risk','Tells a customer how much more to watch, and by when, to keep their Free Server place.'),
    ('customer.free_server.removed',FALSE,TRUE,FALSE,'customer',FALSE,'Free Server place ended','Tells a customer that their Free Server place ended for inactivity and how to come back.'),
    ('customer.free_server.place_ready',FALSE,TRUE,FALSE,'customer',FALSE,'Free Server place ready','Tells a customer on the waiting list that they now have a place.')
ON CONFLICT(event_type) DO NOTHING;

COMMIT;
