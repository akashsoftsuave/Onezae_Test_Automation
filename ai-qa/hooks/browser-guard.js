#!/usr/bin/env node
'use strict';

/**
 * Claude Code hook entry point: `node ai-qa/hooks/browser-guard.js <pre|post|post-failure>`.
 * Reads the hook payload from stdin and answers with the documented JSON contract.
 * Any unexpected error denies a PreToolUse call (fail closed) and is silent for Post hooks.
 */

const { pre, post } = require('../lib/guard');

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
  });
}

function emit(object) {
  process.stdout.write(`${JSON.stringify(object)}\n`);
}

(async () => {
  const phase = process.argv[2];
  let payload;
  try {
    payload = JSON.parse(await readStdin());
  } catch {
    if (phase === 'pre') {
      emit({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Guard could not parse the hook payload' } });
    }
    return;
  }

  try {
    if (phase === 'pre') {
      const result = pre(payload);
      const output = { hookEventName: 'PreToolUse', permissionDecision: result.decision };
      if (result.decision === 'deny') output.permissionDecisionReason = result.reason;
      if (result.updatedInput) output.updatedInput = result.updatedInput;
      emit({ hookSpecificOutput: output });
    } else if (phase === 'post' || phase === 'post-failure') {
      const context = post(payload, process.env, { failed: phase === 'post-failure' });
      if (context) {
        emit({
          hookSpecificOutput: {
            hookEventName: phase === 'post' ? 'PostToolUse' : 'PostToolUseFailure',
            additionalContext: context
          }
        });
      }
    }
  } catch (error) {
    if (phase === 'pre') {
      emit({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `Guard error: ${String(error.message).slice(0, 120)}` } });
    }
  }
})();
