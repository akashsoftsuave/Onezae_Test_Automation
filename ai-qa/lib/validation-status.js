'use strict';

/**
 * Issue-validation verdicts. ONE vocabulary used by the parser (lib/issue.js), the verdict script
 * (scripts/issue-verdict.js), the job summary, the workflow annotations, the validation artifact and the
 * issue comment, so a run that did not test anything can never look like one that did.
 *
 *   ACCEPTED                       the issue was accepted; the testing stages run
 *   UNSUPPORTED_MODULE             the target module is not registered (or is registered but disabled)
 *   INVALID_REQUIREMENTS           the form is incomplete / malformed, or a reference is not allowed
 *   MISSING_REQUIREMENT_DOCUMENT   a referenced repository/issue document does not exist or cannot be read
 *   DUPLICATE                      another run for the same issue already handles this trigger
 *   UNAUTHORIZED                   the triggering user may not start the workflow
 *   BLOCKED_CONFIGURATION          a platform/repository setting prevents the run (environment policy, module
 *                                  registry, issue not open/labelled, parser did not run)
 */

const STATUS = Object.freeze({
  ACCEPTED: 'ACCEPTED',
  UNSUPPORTED_MODULE: 'UNSUPPORTED_MODULE',
  INVALID_REQUIREMENTS: 'INVALID_REQUIREMENTS',
  MISSING_REQUIREMENT_DOCUMENT: 'MISSING_REQUIREMENT_DOCUMENT',
  DUPLICATE: 'DUPLICATE',
  UNAUTHORIZED: 'UNAUTHORIZED',
  BLOCKED_CONFIGURATION: 'BLOCKED_CONFIGURATION'
});

/** Which finding wins when an issue has several (all findings are still listed). */
const PRECEDENCE = [STATUS.BLOCKED_CONFIGURATION, STATUS.UNSUPPORTED_MODULE, STATUS.INVALID_REQUIREMENTS, STATUS.MISSING_REQUIREMENT_DOCUMENT];

/** What the requester / maintainer should do next. Static text: never contains issue content. */
const GUIDANCE = Object.freeze({
  ACCEPTED: 'The issue was accepted. Testing stages follow; see the workflow status table.',
  UNSUPPORTED_MODULE: 'A maintainer must register and enable the module in ai-qa/config/modules.json (reviewed pull request; see docs/ai-qa/MODULES.md), then re-run with workflow_dispatch or re-apply the ai-qa label.',
  INVALID_REQUIREMENTS: 'Edit the issue so it follows the "AI QA task" form (docs/ai-qa/MODULES.md), then re-run with workflow_dispatch or re-apply the ai-qa label.',
  MISSING_REQUIREMENT_DOCUMENT: 'Commit the referenced document to the default branch (or fix the path), or move the requirements inline into the issue, then re-run.',
  DUPLICATE: 'No action needed: an earlier run for this issue is handling it. Use workflow_dispatch for an intentional re-run.',
  UNAUTHORIZED: 'Only users with write access (and, when configured, listed in AI_QA_ALLOWED_USERS) can start this workflow. Ask a maintainer to run it.',
  BLOCKED_CONFIGURATION: 'A platform or repository setting blocks this run; see the reason above and docs/ai-qa/TROUBLESHOOTING.md.'
});

function pickStatus(findings) {
  const codes = new Set((findings || []).map((f) => f.code));
  for (const code of PRECEDENCE) if (codes.has(code)) return code;
  return STATUS.ACCEPTED;
}

/** One line, no control characters, no workflow-command prefix: safe for logs, annotations and Markdown tables. */
function oneLine(value, max = 240) {
  return String(value ?? '')
    .replace(/[\u0000-\u001F\u007F​-‏‪-‮⁦-⁩﻿]/g, ' ')
    .replace(/::/g, ': :')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

module.exports = { STATUS, PRECEDENCE, GUIDANCE, pickStatus, oneLine };
