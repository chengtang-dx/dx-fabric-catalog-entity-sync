-- Delete confirmation: for orphaned entities, look the issue up WITHOUT the deleted_at filter.
-- An orphan is deletable only if its row is missing here or has deleted_at set.
-- $issue_ids is supplied by src/index.js as a query variable (array of jira_issues.id).
SELECT id, key, deleted_at
FROM jira_issues
WHERE id IN ($issue_ids)
