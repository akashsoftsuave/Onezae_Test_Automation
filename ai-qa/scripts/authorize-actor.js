#!/usr/bin/env node
'use strict';

/**
 * Authorises the actor that triggered the workflow. All inputs arrive through environment variables
 * (never interpolated into a command line):
 *   AI_QA_ACTOR, AI_QA_REPOSITORY, AI_QA_ALLOWED_USERS, GH_TOKEN
 */

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { authorize } = require('../lib/authorize');

const actor = process.env.AI_QA_ACTOR;
const repository = process.env.AI_QA_REPOSITORY;
let permission = 'none';
try {
  if (/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repository || '') && /^[A-Za-z0-9-]+(\[bot\])?$/.test(actor || '')) {
    permission = execFileSync('gh', ['api', `repos/${repository}/collaborators/${actor}/permission`, '--jq', '.permission'], { encoding: 'utf8' }).trim();
  }
} catch {
  permission = 'none'; // not a collaborator (404) or API unavailable: fail closed
}
const verdict = authorize({ actor, permission, allowList: process.env.AI_QA_ALLOWED_USERS });
console.log(`authorization: ${verdict.authorized ? 'GRANTED' : 'DENIED'} (${verdict.reason})`);
if (process.env.GITHUB_OUTPUT) {
  // `reason` is a fixed-vocabulary sentence from lib/authorize.js (never free issue text); flattened to one line anyway.
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `authorized=${verdict.authorized}\nreason=${String(verdict.reason).replace(/[\r\n]+/g, ' ').slice(0, 200)}\n`);
}
