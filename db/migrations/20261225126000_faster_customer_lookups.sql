-- Pages that list customers look up each one's media accounts. Without this the whole accounts table was read again for every customer.
CREATE INDEX IF NOT EXISTS jellyfin_accounts_customer_idx
    ON public.jellyfin_accounts(customer_id);

-- Removing a media account clears it from the watch history, which otherwise means reading the entire history.
CREATE INDEX IF NOT EXISTS playback_history_account_idx
    ON public.playback_history(jellyfin_account_id)
    WHERE jellyfin_account_id IS NOT NULL;
