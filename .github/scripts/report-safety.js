#!/usr/bin/env node
'use strict';

/**
 * Report sanitisation for the OneZae automation workflow (onezae-playwright.yml).
 * Self-contained (Node built-ins only) so the workflow needs nothing but this file and the existing
 * support/report.js. GitHub Pages sites are PUBLIC by default, so nothing may be published that has not
 * been through `publish` below.
 *
 *   node .github/scripts/report-safety.js publish --report reports/cucumber-report.json \
 *        --stage sanitized --site _site [--note "text shown when there is no report"]
 *
 * publish:
 *   1. copies the Cucumber JSON, REMOVING every embedding except plain text (screenshots, videos, HTML
 *      attachments that point at local files) and redacting configured secret values, QA URLs, tokens,
 *      e-mail addresses and phone numbers from every string;
 *   2. regenerates the HTML report from the sanitised JSON with the existing support/report.js
 *      (the raw reports/html-report is never published or uploaded);
 *   3. refuses to produce a site (exit 1) if the generated pages still embed media or local file URLs;
 *   4. when there is no JSON report, writes a static placeholder page instead.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const ALLOWED_EMBEDDING_TYPES = new Set(['text/plain']);
const SECRET_ENV = ['QA_ADMIN_EMAIL', 'QA_ADMIN_PASSWORD', 'QA_RIDER_PHONE', 'QA_RIDER_OTP', 'QA_DRIVER_PHONE', 'QA_DRIVER_OTP'];
const URL_ENV = ['BASE_URL', 'ONEZAE_API_BASE_URL', 'ONEZAE_ADMIN_URL'];

const PATTERNS = [
  [/sk-ant-[A-Za-z0-9_-]{8,}/g, '[REDACTED_TOKEN]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED_TOKEN]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_TOKEN]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, '[REDACTED_TOKEN]'],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi, 'Bearer [REDACTED_TOKEN]'],
  [/^\s*(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key)\s*:.*$/gim, '[REDACTED_HEADER]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]'],
  [/(?<![\w.])(?:\+\d{1,3}[\s-]?\d{6,12}|[6-9]\d{9})(?![\w.])/g, '[REDACTED_PHONE]']
];

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildRedactor(env = process.env) {
  const literals = new Set();
  for (const name of SECRET_ENV) if (env[name] && env[name].length >= 4) literals.add(env[name]);
  for (const name of URL_ENV) {
    if (!env[name]) continue;
    try {
      const url = new URL(env[name]);
      literals.add(url.origin);
      literals.add(url.host);
    } catch {
      /* not a URL: ignore */
    }
  }
  const ordered = [...literals].sort((a, b) => b.length - a.length);
  let count = 0;
  const redact = (text) => {
    let out = text;
    for (const literal of ordered) {
      if (out.includes(literal)) {
        out = out.replace(new RegExp(escapeRegExp(literal), 'g'), '[REDACTED]');
      }
    }
    for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
    if (out !== text) count += 1;
    return out;
  };
  return { redact, redactedStrings: () => count };
}

/** Recursively sanitises a Cucumber JSON document. */
function sanitizeReport(report, env = process.env) {
  const { redact, redactedStrings } = buildRedactor(env);
  const stats = { removedEmbeddings: 0, keptEmbeddings: 0 };

  const walk = (node) => {
    if (typeof node === 'string') return redact(node);
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const out = {};
      for (const [key, value] of Object.entries(node)) {
        if (key === 'embeddings' && Array.isArray(value)) {
          const kept = value.filter((e) => ALLOWED_EMBEDDING_TYPES.has(String(e && (e.mime_type || e.media_type)).toLowerCase()));
          stats.removedEmbeddings += value.length - kept.length;
          stats.keptEmbeddings += kept.length;
          out[key] = kept.map(walk);
        } else {
          out[walk(key)] = walk(value);
        }
      }
      return out;
    }
    return node;
  };

  const sanitized = walk(report);
  return { sanitized, stats: { ...stats, redactedStrings: redactedStrings() } };
}

function listFiles(dir) {
  const out = [];
  const visit = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  if (fs.existsSync(dir)) visit(dir);
  return out.sort();
}

/**
 * Problems that would make a site unsafe to publish. Template assets (CSS/JS shipped by the reporter) legitimately
 * contain small inline images, so embedded-media checks apply to the generated pages only.
 */
function verifySite(dir, env = process.env) {
  const problems = [];
  const { redact } = buildRedactor(env);
  for (const file of listFiles(dir)) {
    const rel = path.relative(dir, file).split(path.sep).join('/');
    const ext = path.extname(file).toLowerCase();
    if (['.webm', '.mp4', '.mov', '.avi', '.zip', '.har', '.trace', '.pem', '.key'].includes(ext)) problems.push(`${rel}: forbidden file type`);
    if (/(^|\/)(screenshots|videos)(\/|$)/i.test(rel)) problems.push(`${rel}: media directory`);
    if (!['.html', '.htm', '.json', '.js', '.css', '.txt', '.map'].includes(ext)) continue;
    const text = fs.readFileSync(file, 'utf8');
    const isGeneratedPage = ['.html', '.htm', '.json'].includes(ext) && !/(^|\/)assets\//.test(rel);
    if (isGeneratedPage) {
      if (/data:(?:image|video|audio|application)\//i.test(text)) problems.push(`${rel}: embeds binary media as a data URI`);
      // A real local-path link (file:///...); the reporter's own template mentions "file://" in a comment.
      if (/file:\/\/\/[^\s"'<>)]+/i.test(text)) problems.push(`${rel}: contains a local file URL`);
    }
    if (redact(text) !== text && isGeneratedPage) problems.push(`${rel}: contains secret, token, e-mail, phone or QA-URL content`);
  }
  return problems;
}

function placeholderPage(message) {
  const escaped = String(message).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  return `<!DOCTYPE html>\n<html>\n<head>\n  <meta charset="UTF-8">\n  <title>OneZae Automation Report</title>\n</head>\n<body>\n  <h1>OneZae Automation Report</h1>\n  <p>${escaped}</p>\n  <p>Check the GitHub Actions run for details.</p>\n</body>\n</html>\n`;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) throw new Error(`Unexpected argument: ${argv[i]}`);
    args[argv[i].slice(2)] = argv[i + 1];
    i += 1;
  }
  return args;
}

function publish({ report, stage, site, note, env = process.env, cwd = REPO_ROOT }) {
  const reportFile = path.resolve(cwd, report);
  const stageDir = path.resolve(cwd, stage);
  const siteDir = path.resolve(cwd, site);
  for (const dir of [stageDir, siteDir]) {
    if (path.relative(cwd, dir).startsWith('..')) throw new Error('stage and site must be inside the workspace');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  }

  const summary = { hasReport: false, removedEmbeddings: 0, keptEmbeddings: 0, redactedStrings: 0, siteFiles: 0 };
  if (fs.existsSync(reportFile)) {
    const { sanitized, stats } = sanitizeReport(JSON.parse(fs.readFileSync(reportFile, 'utf8')), env);
    Object.assign(summary, stats, { hasReport: true });
    const stagedJson = path.join(stageDir, 'reports', 'cucumber-report.json');
    fs.mkdirSync(path.dirname(stagedJson), { recursive: true });
    fs.writeFileSync(stagedJson, `${JSON.stringify(sanitized, null, 2)}\n`);

    // The EXISTING generator, run against the sanitised JSON only (its path is relative to the working directory).
    const generated = spawnSync(process.execPath, [path.join(REPO_ROOT, 'support', 'report.js')], { cwd: stageDir, env: { ...env }, encoding: 'utf8' });
    if (generated.status !== 0) throw new Error(`support/report.js failed on the sanitised report: ${String(generated.stderr || generated.stdout).slice(0, 300)}`);
    const html = path.join(stageDir, 'reports', 'html-report');
    if (!fs.existsSync(path.join(html, 'index.html'))) throw new Error('the sanitised HTML report has no index.html');
    fs.cpSync(html, siteDir, { recursive: true });
  } else {
    fs.writeFileSync(path.join(siteDir, 'index.html'), placeholderPage(note || 'No HTML automation report was generated by the test framework.'));
  }

  const problems = verifySite(siteDir, env);
  if (problems.length > 0) {
    fs.rmSync(siteDir, { recursive: true, force: true });
    throw new Error(`refusing to publish an unsafe site:\n - ${problems.slice(0, 10).join('\n - ')}`);
  }
  summary.siteFiles = listFiles(siteDir).length;
  fs.writeFileSync(path.join(stageDir, 'sanitization-summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  return summary;
}

if (require.main === module) {
  try {
    const [command, ...rest] = process.argv.slice(2);
    const args = parseArgs(rest);
    if (command !== 'publish' || !args.report || !args.stage || !args.site) {
      console.error('usage: report-safety.js publish --report <cucumber.json> --stage <dir> --site <dir> [--note <text>]');
      process.exit(2);
    }
    const summary = publish({ report: args.report, stage: args.stage, site: args.site, note: args.note });
    console.log(`sanitised report: ${summary.hasReport ? 'yes' : 'no report (placeholder page)'}; embeddings removed ${summary.removedEmbeddings}, kept ${summary.keptEmbeddings}; strings redacted ${summary.redactedStrings}; site files ${summary.siteFiles}`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = { sanitizeReport, verifySite, publish, placeholderPage, buildRedactor };
