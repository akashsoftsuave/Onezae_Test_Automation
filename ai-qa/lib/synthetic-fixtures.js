'use strict';

const { createSyntheticData, fixtureRequirementsFromTags } = require('../../support/syntheticData');

/**
 * Pipeline-side view of the approved synthetic fixtures (the trusted registry lives in support/syntheticData.js).
 *
 * `preflightFixtures` answers, BEFORE the scoped run starts, which of the scenarios about to run need an approved
 * fixture that is not provisioned. It only reports (names and reasons, never values). The authoritative enforcement is
 * the Before hook in support/hooks.js: that is what actually blocks a scenario. This preflight makes the situation
 * visible up front and in the execution summary notes.
 */

/** Gherkin text -> `[{ scenario, tags }]`, where tags = Feature-level tags + the scenario's own tags. */
function scenariosWithTags(featureText) {
  const out = [];
  let pending = [];
  let featureTags = [];
  let seenFeature = false;
  for (const raw of String(featureText).split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    if (line.startsWith('@')) {
      pending.push(...line.split(/\s+/).filter((t) => t.startsWith('@')));
      continue;
    }
    if (/^Feature:/i.test(line)) {
      featureTags = pending;
      seenFeature = true;
    } else if (seenFeature && /^(?:Scenario Outline|Scenario Template|Scenario|Example):/i.test(line)) {
      out.push({ scenario: line.replace(/^[^:]+:\s*/, '').slice(0, 200), tags: [...new Set([...featureTags, ...pending])] });
    }
    pending = [];
  }
  return out;
}

/**
 * @param {{ features: Array<{ file: string, text: string }>, executionTags: string[], env?: Record<string,string|undefined> }} input
 * @returns {{ blocked: Array<{ file: string, scenario: string, fixtures: Array<{ module: string, field: string, variable: string|null, reason: string }> }>, notes: string[] }}
 */
function preflightFixtures({ features, executionTags, env = process.env }) {
  const selected = new Set(executionTags);
  const data = createSyntheticData({ env });
  const blocked = [];
  for (const { file, text } of features) {
    for (const { scenario, tags } of scenariosWithTags(text)) {
      if (!tags.some((t) => selected.has(t)) || fixtureRequirementsFromTags(tags).length === 0) continue;
      try {
        data.assertScenarioFixtures(tags);
      } catch (error) {
        if (error.code !== 'SYNTHETIC_FIXTURE_UNAVAILABLE') throw error;
        blocked.push({ file, scenario, fixtures: error.fixtures });
      }
    }
  }
  const notes = blocked.map((b) => `Fixture preflight: "${b.scenario}" (${b.file}) needs ${b.fixtures.map((f) => `${f.module}.${f.field}${f.variable ? ` [${f.variable}]` : ''}: ${f.reason}`).join(', ')}; it will be BLOCKED.`.slice(0, 500));
  return { blocked, notes };
}

module.exports = { preflightFixtures, scenariosWithTags };
