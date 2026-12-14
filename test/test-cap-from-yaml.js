#!/usr/bin/env node

const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

function readYaml(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return yaml.load(raw);
}

function buildHeaders(config) {
  const headers = {};
  const authHeader = config?.auth?.header;
  if (authHeader) {
    headers.Authorization = authHeader;
  }

  const sap = config?.sap;
  const destination = sap?.destination?.name || sap?.destinationName;
  if (destination) headers['X-SAP-Destination'] = destination;
  const client = sap?.destination?.client;
  if (client !== undefined) headers['X-SAP-Client'] = String(client);
  const login = sap?.destination?.login;
  if (login) headers['X-SAP-Login'] = login;
  const password = sap?.destination?.password;
  if (password !== undefined) headers['X-SAP-Password'] = password;

  if (config?.headers && typeof config.headers === 'object') {
    for (const [k, v] of Object.entries(config.headers)) {
      if (v !== undefined && v !== null && String(v).length > 0) {
        headers[k] = String(v);
      }
    }
  }

  return headers;
}

async function run() {
  // Dynamic import for node-fetch v3 (ESM)
  const { default: fetch } = await import('node-fetch');

  const args = process.argv.slice(2);
  const argIndex = args.findIndex((a) => a === '--config' || a === '-c');
  if (argIndex === -1 || !args[argIndex + 1]) {
    console.error(
      'Usage: node test/test-cap-from-yaml.js --config <file.yaml>',
    );
    process.exit(1);
  }

  const configPath = path.resolve(process.cwd(), args[argIndex + 1]);
  if (!fs.existsSync(configPath)) {
    console.error(`❌ Config file not found: ${configPath}`);
    console.error(
      '   Copy template: cp test/integration.yaml.template test/integration.yaml',
    );
    process.exit(1);
  }

  const cfg = readYaml(configPath);
  const baseUrl = (cfg.baseUrl || cfg.baseURL || cfg.url || '').replace(
    /\/$/,
    '',
  );
  if (!baseUrl) {
    console.error('Config must include baseUrl');
    process.exit(1);
  }

  const headers = buildHeaders(cfg);
  const timeoutMs = Number(cfg.timeoutMs || cfg.requestTimeoutMs || 10000);

  // Helper to create fetch with timeout
  function fetchWithTimeout(url, options = {}, timeout = timeoutMs) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);
    return fetch(url, { ...options, signal: controller.signal }).finally(() => {
      clearTimeout(timeoutId);
    });
  }

  function logResult(name, ok, status, bodyText) {
    const green = '\x1b[32m';
    const red = '\x1b[31m';
    const reset = '\x1b[0m';
    if (ok) {
      console.log(`  ${name}... ${green}✅ OK (${status})${reset}`);
    } else {
      console.log(`  ${name}... ${red}❌ FAILED (${status})${reset}`);
      if (bodyText) {
        console.log(bodyText.slice(0, 500));
      }
    }
  }

  console.log(`🧪 Testing endpoints on ${baseUrl}`);
  console.log('');

  // Health (CAP function)
  try {
    const healthUrl = `${baseUrl}/odata/v4/mcp-proxy/Health()`;
    const res = await fetchWithTimeout(healthUrl, {
      method: 'GET',
      headers,
    });
    const text = await res.text();
    logResult('Health()', res.ok, res.status, text);
  } catch (e) {
    logResult('Health()', false, 'ERR', String(e.message || e));
  }

  // Stream HTTP (Express)
  try {
    const reqHeaders = {
      ...headers,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    const body = JSON.stringify({ jsonrpc: '2.0', id: 'ping', method: 'ping' });
    const res = await fetchWithTimeout(`${baseUrl}/mcp/agent/stream/http`, {
      method: 'POST',
      headers: reqHeaders,
      body,
    });
    const ok = res.ok;
    const text = await res.text();
    logResult('Stream HTTP', ok, res.status, text);
  } catch (e) {
    logResult('Stream HTTP', false, 'ERR', String(e.message || e));
  }

  // Destination probe (optional)
  if (cfg?.sap?.destination?.name || cfg?.sap?.destinationName) {
    const name = cfg.sap.destination?.name || cfg.sap.destinationName;
    try {
      const url = `${baseUrl}/odata/v4/mcp-proxy/ProbeDestination?destination=${encodeURIComponent(name)}`;
      const res = await fetchWithTimeout(url, { method: 'GET', headers });
      const text = await res.text();
      logResult('ProbeDestination', res.ok, res.status, text);
    } catch (e) {
      logResult('ProbeDestination', false, 'ERR', String(e.message || e));
    }
  }
}

run().catch((e) => {
  console.error('❌ Test runner error:', e.message || e);
  process.exit(1);
});
