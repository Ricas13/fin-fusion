-- Recent sign-in and audit history cannot be expired early.
CREATE OR REPLACE FUNCTION public.run_data_retention_batch(p_class text, p_cutoff timestamp with time zone, p_limit integer DEFAULT 500)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog'
AS $function$
DECLARE
    v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit,500),1),1000);
    v_deleted INTEGER := 0;
BEGIN
    IF p_cutoff IS NULL THEN
        RAISE EXCEPTION 'retention cutoff is required';
    END IF;
    -- Recent security history is never eligible, whatever cutoff is requested.
    IF p_class IN ('audit_log','auth_events') THEN
        p_cutoff := LEAST(p_cutoff, NOW() - INTERVAL '30 days');
    END IF;

    CASE p_class
        WHEN 'playback_history' THEN
            WITH doomed AS (
                SELECT id FROM playback_history
                WHERE ended_at IS NOT NULL AND ended_at < p_cutoff
                ORDER BY ended_at,id LIMIT v_limit
                FOR UPDATE SKIP LOCKED
            )
            DELETE FROM playback_history t USING doomed d WHERE t.id=d.id;

        WHEN 'auth_events' THEN
            WITH doomed AS (
                SELECT id FROM auth_events
                WHERE created_at < p_cutoff
                ORDER BY created_at,id LIMIT v_limit
                FOR UPDATE SKIP LOCKED
            )
            DELETE FROM auth_events t USING doomed d WHERE t.id=d.id;

        WHEN 'audit_log' THEN
            PERFORM set_config('steamfusion.allow_audit_mutation','on',true);
            WITH doomed AS (
                SELECT id FROM audit_log
                WHERE created_at < p_cutoff
                  AND action !~* '^(payment|billing|affiliate|subscription|refund|provider)[._]'
                  AND COALESCE(entity_type,'') !~* '^(payment|billing|affiliate|subscription|provider)'
                ORDER BY created_at,id LIMIT v_limit
                FOR UPDATE SKIP LOCKED
            )
            DELETE FROM audit_log t USING doomed d WHERE t.id=d.id;

        WHEN 'payment_events' THEN
            WITH doomed AS (
                SELECT id FROM payment_events
                WHERE processed_at IS NOT NULL
                  AND processing_error IS NULL
                  AND processed_at < p_cutoff
                ORDER BY processed_at,id LIMIT v_limit
                FOR UPDATE SKIP LOCKED
            )
            DELETE FROM payment_events t USING doomed d WHERE t.id=d.id;

        WHEN 'provider_operations' THEN
            WITH doomed AS (
                SELECT id FROM provider_operations
                WHERE state IN ('reconciled','compensated')
                  AND updated_at < p_cutoff
                ORDER BY updated_at,id LIMIT v_limit
                FOR UPDATE SKIP LOCKED
            )
            DELETE FROM provider_operations t USING doomed d WHERE t.id=d.id;

        WHEN 'notification_outbox' THEN
            WITH doomed AS (
                SELECT id FROM notification_outbox
                WHERE status IN ('sent','cancelled')
                  AND updated_at < p_cutoff
                ORDER BY updated_at,id LIMIT v_limit
                FOR UPDATE SKIP LOCKED
            )
            DELETE FROM notification_outbox t USING doomed d WHERE t.id=d.id;

        WHEN 'access_network_events' THEN
            WITH doomed AS (
                SELECT id FROM access_network_events
                WHERE created_at < p_cutoff
                ORDER BY created_at,id LIMIT v_limit
                FOR UPDATE SKIP LOCKED
            )
            DELETE FROM access_network_events t USING doomed d WHERE t.id=d.id;

        WHEN 'stream_policy_events' THEN
            WITH doomed AS (
                SELECT id FROM stream_policy_events
                WHERE created_at < p_cutoff
                ORDER BY created_at,id LIMIT v_limit
                FOR UPDATE SKIP LOCKED
            )
            DELETE FROM stream_policy_events t USING doomed d WHERE t.id=d.id;

        WHEN 'provisioning_runs' THEN
            WITH doomed AS (
                SELECT id FROM provisioning_runs
                WHERE status='succeeded' AND completed_at IS NOT NULL AND completed_at < p_cutoff
                ORDER BY completed_at,id LIMIT v_limit
                FOR UPDATE SKIP LOCKED
            )
            DELETE FROM provisioning_runs t USING doomed d WHERE t.id=d.id;

        WHEN 'customer_download_events' THEN
            WITH doomed AS (
                SELECT id FROM customer_download_events
                WHERE created_at < p_cutoff
                ORDER BY created_at,id LIMIT v_limit
                FOR UPDATE SKIP LOCKED
            )
            DELETE FROM customer_download_events t USING doomed d WHERE t.id=d.id;

        WHEN 'stremio_stream_attribution' THEN
            WITH doomed AS (
                SELECT id FROM stremio_stream_attribution
                WHERE requested_at < p_cutoff
                ORDER BY requested_at,id LIMIT v_limit
                FOR UPDATE SKIP LOCKED
            )
            DELETE FROM stremio_stream_attribution t USING doomed d WHERE t.id=d.id;

        ELSE
            RAISE EXCEPTION 'unsupported retention class: %', p_class;
    END CASE;

    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    IF v_deleted > 0 THEN
        INSERT INTO audit_log(actor_user_id,action,entity_type,entity_id,metadata)
        VALUES(NULL,'data.retention.batch','data_retention',p_class,
            jsonb_build_object('class',p_class,'cutoff',p_cutoff,'batchLimit',v_limit,'deleted',v_deleted));
    END IF;
    RETURN v_deleted;
END;
$function$;
