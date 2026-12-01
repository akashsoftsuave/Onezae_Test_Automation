'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { REPO_ROOT, ensureDir } = require('./util');

/**
 * Builds the MCP server configuration for one browser mode.
 *
 * Both modes run as local stdio child processes using absolute paths into node_modules, so the
 * pinned versions in package-lock.json are what executes (no `npx` download at run time).
 * Credentials never appear in the config: they live in a dotenv file outside the workspace that
 * only the MCP server process reads, and the agent refers to them by NAME.
 */

function playwrightMcpEntry({ allowedOrigins, outDir, secretsFile, channel, noSandbox }) {
  const cli = path.join(REPO_ROOT, 'node_modules', '@playwright', 'mcp', 'cli.js');
  const args = [
    cli,
    '--headless',
    '--isolated',
    '--browser', channel || 'chrome',
    '--allowed-origins', allowedOrigins.join(';'),
    '--output-dir', path.join(outDir, 'mcp-output'),
    '--image-responses', 'omit',
    '--viewport-size', '1280x720',
    '--timeout-action', '8000',
    '--timeout-navigation', '30000'
  ];
  if (secretsFile) args.push('--secrets', secretsFile);
  if (noSandbox) args.push('--no-sandbox');
  return { command: process.execPath, args };
}

function adapterEntry({ allowedOrigins, outDir, secretsFile, maxActions, channel }) {
  return {
    command: process.execPath,
    args: [path.join(REPO_ROOT, 'ai-qa', 'browser-adapter', 'server.js')],
    env: {
      AI_QA_ALLOWED_ORIGINS: allowedOrigins.join(','),
      AI_QA_MAX_BROWSER_ACTIONS: String(maxActions),
      AI_QA_ADAPTER_OUT_DIR: outDir,
      ...(channel ? { AI_QA_BROWSER_CHANNEL: channel } : {}),
      ...(secretsFile ? { AI_QA_SECRETS_FILE: secretsFile } : {})
    }
  };
}

/** @returns {{config: object, serverKey: string, toolPrefix: string}} */
function buildMcpConfig({ mode, allowedOrigins, outDir, secretsFile, maxActions = 120, channel, noSandbox = false }) {
  if (!Array.isArray(allowedOrigins) || allowedOrigins.length === 0) throw new Error('allowedOrigins is required');
  if (mode === 'playwright-mcp') {
    return {
      serverKey: 'playwright',
      toolPrefix: 'mcp__playwright__',
      config: { mcpServers: { playwright: playwrightMcpEntry({ allowedOrigins, outDir, secretsFile, channel, noSandbox }) } }
    };
  }
  if (mode === 'controlled-adapter') {
    return {
      serverKey: 'qa_browser',
      toolPrefix: 'mcp__qa_browser__',
      config: { mcpServers: { qa_browser: adapterEntry({ allowedOrigins, outDir, secretsFile, maxActions, channel }) } }
    };
  }
  throw new Error(`Unknown browser mode: ${mode}`);
}

/** Writes a dotenv secrets file with 0600 permissions. Returns null when nothing to write. */
function writeSecretsFile(file, secrets) {
  const entries = Object.entries(secrets).filter(([, value]) => typeof value === 'string' && value.length > 0);
  if (entries.length === 0) return null;
  ensureDir(path.dirname(file));
  const body = entries.map(([name, value]) => `${name}=${JSON.stringify(value)}`).join('\n');
  fs.writeFileSync(file, `${body}\n`, { mode: 0o600 });
  return file;
}

module.exports = { buildMcpConfig, writeSecretsFile };
