'use strict';

/**
 * Duplicate-run guard. Creating an issue that already carries the `ai-qa` label makes GitHub fire both
 * `opened` and `labeled`; the per-issue concurrency group would serialise them but still run the
 * work twice. A run is a duplicate when another run for the SAME issue (matched through the run-name
 * "issue #N") was created earlier, within the window, and is still active or finished normally.
 * Manual `workflow_dispatch` runs are never deduplicated (they are the recovery path).
 */

const ACTIVE = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested']);
const COUNTED_CONCLUSIONS = new Set(['success', 'failure', 'timed_out']);

function isDuplicate({ runs, currentRunId, currentCreatedAt, issueNumber, windowMs = 10 * 60 * 1000 }) {
  const marker = `issue #${issueNumber} `;
  const now = new Date(currentCreatedAt).getTime();
  return (runs || []).some((run) => {
    if (Number(run.id) >= Number(currentRunId)) return false;
    if (!String(run.display_title || '').includes(marker)) return false;
    if (/\(dispatch\)/.test(String(run.display_title))) return false;
    const created = new Date(run.created_at).getTime();
    if (!Number.isFinite(created) || now - created > windowMs) return false;
    return ACTIVE.has(run.status) || (run.status === 'completed' && COUNTED_CONCLUSIONS.has(run.conclusion));
  });
}

module.exports = { isDuplicate };
