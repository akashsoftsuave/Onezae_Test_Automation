'use strict';

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { buildMcpConfig } = require('./mcp-config');

/**
 * Drives one browser mode through the real MCP protocol (the same stdio transport Claude uses)
 * and verifies the application login page identity. This proves the MCP server starts, exposes
 * the required tools and can navigate/read the page. It does NOT prove that Claude itself can
 * call the tools; that is verified separately by the Claude browser-tool probe.
 */

const REQUIRED_TOOLS = ['browser_navigate', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_take_screenshot'];
const TUNNEL_WARNING = /You are about to (?:connect to a developer tunnel|visit)/i;

function text(result) {
  return (result.content || []).map((c) => c.text || '').join('\n');
}

function refFor(snapshotText, role, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${role}\\s+"${escaped}"[^\\n]*\\[ref=([^\\]]+)\\]`, 'i').exec(snapshotText);
  return match ? match[1] : null;
}

async function dismissTunnelWarning(client, mode, snapshotText) {
  for (const label of ['Continue', 'Visit Site']) {
    if (mode === 'controlled-adapter') {
      const result = await client.callTool({ name: 'browser_click', arguments: { target: { by: 'role', role: 'button', name: label } } });
      if (!result.isError) return label;
    } else {
      const ref = refFor(snapshotText, 'button', label);
      if (ref) {
        const result = await client.callTool({ name: 'browser_click', arguments: { target: ref, element: `${label} button` } });
        if (!result.isError) return label;
      }
    }
  }
  return null;
}

async function probeBrowserMode({ mode, loginUrl, outDir, channel, noSandbox = false, timeoutMs = 90000 }) {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail: String(detail).slice(0, 580) });
  const origin = new URL(loginUrl).origin;
  const { config, serverKey } = buildMcpConfig({ mode, allowedOrigins: [origin], outDir, channel, noSandbox });
  const entry = config.mcpServers[serverKey];
  const transport = new StdioClientTransport({ command: entry.command, args: entry.args, env: { ...(entry.env || {}), PATH: process.env.PATH || '', ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), ...(process.env.HOME ? { HOME: process.env.HOME } : {}), ...(process.env.USERPROFILE ? { USERPROFILE: process.env.USERPROFILE } : {}), ...(process.env.LOCALAPPDATA ? { LOCALAPPDATA: process.env.LOCALAPPDATA } : {}) }, stderr: 'pipe' });
  const client = new Client({ name: 'ai-qa-browser-probe', version: '1.0.0' });
  let stderrTail = '';
  const timer = setTimeout(() => { transport.close().catch(() => {}); }, timeoutMs);

  try {
    await client.connect(transport);
    transport.stderr?.on('data', (chunk) => { stderrTail = (stderrTail + chunk).slice(-400); });
    add(`${mode}: server starts and completes MCP handshake`, 'PASS', 'initialize succeeded');

    const tools = (await client.listTools()).tools.map((t) => t.name);
    const missing = REQUIRED_TOOLS.filter((t) => !tools.includes(t));
    add(`${mode}: required tools exposed`, missing.length ? 'FAIL' : 'PASS', missing.length ? `missing: ${missing.join(', ')}` : `${tools.length} tools, including ${REQUIRED_TOOLS.join(', ')}`);
    if (missing.length) return { mode, ok: false, checks };

    const nav = await client.callTool({ name: 'browser_navigate', arguments: { url: loginUrl } });
    if (nav.isError) {
      add(`${mode}: navigate to login page`, 'FAIL', text(nav));
      return { mode, ok: false, checks };
    }
    add(`${mode}: navigate to login page`, 'PASS', `navigated to ${origin}${new URL(loginUrl).pathname}`);

    let snap = text(await client.callTool({ name: 'browser_snapshot', arguments: {} }));
    if (TUNNEL_WARNING.test(snap)) {
      const label = await dismissTunnelWarning(client, mode, snap);
      add(`${mode}: tunnel warning page`, label ? 'PASS' : 'FAIL', label ? `warning page encountered and dismissed via "${label}"` : 'warning page encountered but could not be dismissed');
      snap = text(await client.callTool({ name: 'browser_snapshot', arguments: {} }));
    } else {
      add(`${mode}: tunnel warning page`, 'PASS', 'no tunnel warning page shown');
    }

    const identity = {
      'Email/Username* field': /textbox "Email\/Username\*"/.test(snap),
      'Password* field': /textbox "Password\*"/.test(snap),
      'Log In button': /button "Log In"/.test(snap)
    };
    const absent = Object.entries(identity).filter(([, ok]) => !ok).map(([name]) => name);
    add(`${mode}: login page identity`, absent.length ? 'FAIL' : 'PASS', absent.length ? `not found in snapshot: ${absent.join(', ')}` : 'Email/Username*, Password* and Log In are present');
    return { mode, ok: absent.length === 0, checks };
  } catch (error) {
    add(`${mode}: probe`, 'FAIL', `${error.message}${stderrTail ? ` | stderr: ${stderrTail.replace(/\s+/g, ' ')}` : ''}`);
    return { mode, ok: false, checks };
  } finally {
    clearTimeout(timer);
    await client.close().catch(() => {});
  }
}

module.exports = { probeBrowserMode, REQUIRED_TOOLS, TUNNEL_WARNING };
