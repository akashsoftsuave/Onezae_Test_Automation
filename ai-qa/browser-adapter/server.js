#!/usr/bin/env node
'use strict';

/**
 * Controlled Playwright adapter exposed as a stdio MCP server (server key: `qa_browser`).
 * Tool names deliberately mirror Playwright MCP (`browser_*`) so the same agent instructions,
 * guard hook and artifact schemas work with either browser mode.
 *
 * Configuration (environment of THIS process only; the Claude session never receives these):
 *   AI_QA_ALLOWED_ORIGINS   comma-separated approved origins (required)
 *   AI_QA_MAX_BROWSER_ACTIONS  action budget (default 120)
 *   AI_QA_ADAPTER_OUT_DIR   screenshot directory root (default ai-qa-out/manual)
 *   AI_QA_BROWSER_CHANNEL   optional Playwright browser channel (e.g. chrome)
 *   AI_QA_SECRETS_FILE      optional dotenv file (outside the workspace) holding QA_ADMIN_EMAIL /
 *                           QA_ADMIN_PASSWORD; the agent can type them by NAME only
 */

const fs = require('node:fs');
const dotenv = require('dotenv');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
const { chromium } = require('@playwright/test');
const { ControlledBrowser, ROLES, KEYS } = require('./controller');

const targetSchema = z.object({
  by: z.enum(['role', 'label', 'text', 'placeholder', 'testid']).describe('Locator strategy'),
  role: z.enum([...ROLES]).optional().describe('ARIA role, required when by=role'),
  name: z.string().max(200).optional().describe('Accessible name, used with by=role'),
  value: z.string().max(200).optional().describe('Label/text/placeholder/test id, required unless by=role'),
  exact: z.boolean().optional().describe('Exact text match (default true)')
});

function createServer(browser) {
  const server = new McpServer({ name: 'qa_browser', version: '1.0.0' });
  // Both the result and any error go through the privacy boundary: Playwright error messages can embed element HTML
  // (for example a value="..." attribute), which would otherwise reach the model unmasked.
  const wrap = (fn) => async (args) => {
    try {
      return { content: [{ type: 'text', text: browser.maskSecrets(await fn(args || {})) }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: browser.maskSecrets(`### Error\n${String(error.message).slice(0, 600)}`) }] };
    }
  };

  server.registerTool('browser_navigate', { description: 'Navigate to a URL inside the approved QA origin.', inputSchema: { url: z.string().url() } }, wrap(({ url }) => browser.navigate(url)));
  server.registerTool('browser_snapshot', { description: 'Accessibility snapshot of the current page (secrets masked).', inputSchema: {} }, wrap(() => browser.snapshot()));
  server.registerTool('browser_click', { description: 'Click one element addressed by a semantic target.', inputSchema: { target: targetSchema } }, wrap(({ target }) => browser.click(target)));
  server.registerTool('browser_type', {
    description: 'Type into one element. Pass `text` for synthetic data or `secretName` (QA_ADMIN_EMAIL | QA_ADMIN_PASSWORD | QA_RIDER_PHONE | QA_DRIVER_PHONE) for approved credentials; never put credential values in `text`.',
    inputSchema: { target: targetSchema, text: z.string().max(200).optional(), secretName: z.enum(['QA_ADMIN_EMAIL', 'QA_ADMIN_PASSWORD', 'QA_RIDER_PHONE', 'QA_DRIVER_PHONE']).optional(), submit: z.boolean().optional() }
  }, wrap(({ target, text, secretName, submit }) => browser.type(target, { text, secretName, submit })));
  server.registerTool('browser_press_key', { description: `Press one key (${[...KEYS].join(', ')}).`, inputSchema: { key: z.string() } }, wrap(({ key }) => browser.pressKey(key)));
  server.registerTool('browser_wait_for', {
    description: 'Wait for text to appear/disappear, or settle briefly (max 5000 ms).',
    inputSchema: { text: z.string().max(200).optional(), textGone: z.string().max(200).optional(), timeMs: z.number().max(5000).optional() }
  }, wrap((args) => browser.waitFor(args)));
  server.registerTool('browser_verify_visible', { description: 'Check whether the target is present and visible.', inputSchema: { target: targetSchema } }, wrap(({ target }) => browser.verifyVisible(target)));
  server.registerTool('browser_get_state', { description: 'Current URL, title and budget usage.', inputSchema: {} }, wrap(() => browser.getState()));
  server.registerTool('browser_take_screenshot', { description: 'Save a masked screenshot (inputs are masked). Disabled once credentials are on screen or after authentication.', inputSchema: { filename: z.string().max(90) } }, wrap(({ filename }) => browser.screenshot(filename)));
  server.registerTool('browser_close', { description: 'Close the browser session.', inputSchema: {} }, wrap(async () => { await browser.close(); return 'Closed.'; }));
  return server;
}

function loadSecrets() {
  const file = process.env.AI_QA_SECRETS_FILE;
  if (!file) return {};
  const parsed = dotenv.parse(fs.readFileSync(file));
  const allowed = ['QA_ADMIN_EMAIL', 'QA_ADMIN_PASSWORD', 'QA_RIDER_PHONE', 'QA_DRIVER_PHONE'];
  return Object.fromEntries(Object.entries(parsed).filter(([name, value]) => allowed.includes(name) && value));
}

async function main() {
  const allowedOrigins = String(process.env.AI_QA_ALLOWED_ORIGINS || '').split(',').map((v) => v.trim()).filter(Boolean);
  const browser = await new ControlledBrowser({
    chromium,
    allowedOrigins,
    secrets: loadSecrets(),
    maxActions: Number(process.env.AI_QA_MAX_BROWSER_ACTIONS || 120),
    outDir: process.env.AI_QA_ADAPTER_OUT_DIR || 'ai-qa-out/manual',
    headless: true,
    channel: process.env.AI_QA_BROWSER_CHANNEL || undefined
  }).start();
  const server = createServer(browser);
  const shutdown = async () => { await browser.close(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await server.connect(new StdioServerTransport());
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`qa_browser adapter failed: ${error.message}\n`);
    process.exit(1);
  });
}

module.exports = { createServer, targetSchema };
