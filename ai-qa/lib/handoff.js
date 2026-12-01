'use strict';

const path = require('node:path');
const { validate } = require('./schemas');
const { writeJson } = require('./util');

/** The pipeline, not the model, writes agent-handoff.json from the validated structured answer. */
function writeHandoff({ result, dir, runContext, fromAgent, toAgent, defaults }) {
  const structured = result.structured && typeof result.structured === 'object' ? result.structured : null;
  const handoff = {
    meta: runContext.meta,
    fromAgent,
    toAgent,
    status: structured?.status || 'BLOCKED',
    summary: structured?.summary || result.reason || 'The agent did not return a structured summary.',
    outputs: structured?.outputs?.length ? structured.outputs : defaults.outputs,
    openQuestions: structured?.openQuestions || [],
    blockers: structured?.blockers || (result.status === 'OK' ? [] : [result.reason || result.status]),
    ...(structured?.nextStepInstructions ? { nextStepInstructions: structured.nextStepInstructions } : {})
  };
  if (result.status !== 'OK' && handoff.status !== 'BLOCKED') handoff.status = 'BLOCKED';
  const verdict = validate('agent-handoff', handoff);
  if (!verdict.valid) {
    // Never persist an invalid handoff; degrade to a minimal, valid BLOCKED one.
    handoff.status = 'BLOCKED';
    handoff.summary = 'The agent handoff failed schema validation.';
    handoff.outputs = defaults.outputs;
    handoff.openQuestions = [];
    handoff.blockers = verdict.errors.slice(0, 5);
    delete handoff.nextStepInstructions;
  }
  writeJson(path.join(dir, 'agent-handoff.json'), handoff);
  return handoff;
}

module.exports = { writeHandoff };
