-- The playback worker keeps ten years of history for yearly reports, but the clean-up job was seeded with 180 days and deleted it
-- first. Align the seeded value once; the marker means a shorter period chosen later is left alone on the next deployment.
UPDATE platform_settings
SET setting_value=jsonb_set(
        CASE WHEN setting_value#>>'{classes,playbackHistoryDays}'='180'
             THEN jsonb_set(setting_value,'{classes,playbackHistoryDays}','3650'::jsonb)
             ELSE setting_value END,
        '{playbackHistoryAligned}','true'::jsonb),
    updated_at=NOW()
WHERE setting_key='data_retention_v1' AND NOT setting_value ? 'playbackHistoryAligned';
