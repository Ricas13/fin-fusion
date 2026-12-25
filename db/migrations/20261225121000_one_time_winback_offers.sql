BEGIN;

-- Win-back offers for customers who pay term by term. Discovery only looked at auto-renewing subscriptions, so a one-time payer
-- whose term lapsed was never invited back.
ALTER TABLE winback_offers DROP CONSTRAINT IF EXISTS winback_offers_trigger_reason_check;
ALTER TABLE winback_offers ADD CONSTRAINT winback_offers_trigger_reason_check
    CHECK (trigger_reason IN ('voluntary_cancel','payment_failed','term_ended'));

-- Only terms ending after this ships qualify, so deploying it does not email everyone who lapsed earlier.
ALTER TABLE winback_runtime ADD COLUMN IF NOT EXISTS one_time_activated_at timestamptz NOT NULL DEFAULT NOW();

COMMIT;
