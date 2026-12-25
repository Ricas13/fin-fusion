-- This job stopped doing anything when provider financial reconciliation took over its work, but still ran every five minutes.
DELETE FROM automation_job_state WHERE job_key='paypal_history_reconciliation';
