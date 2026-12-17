-- Sync-health gate for deletes: when did Jira data last change for the projects we sync?
-- If newest_update is older than SYNC_HEALTH_MAX_AGE_DAYS, the delete phase is skipped
-- (the connection may be broken), unless FORCE_DELETE=true.
SELECT MAX(i.updated_at) AS newest_update
FROM jira_issues i
JOIN jira_projects p ON p.id = i.project_id
WHERE p.project_type_key = 'product_discovery'
