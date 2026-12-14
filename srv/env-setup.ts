/**
 * Environment setup for cloud-llm-hub
 * This file MUST be imported BEFORE any imports from @fr0ster/mcp-abap-adt
 * to ensure MCP_SKIP_ENV_LOAD is set before the submodule executes its .env loading logic
 *
 * LLM provider API keys configuration:
 * - Local development: Load from .env file (if exists)
 *   IMPORTANT: The .env file in project root is the same as the agent's .env file.
 *   Create .env in project root for proxy configuration.
 * - BTP deployment: Use environment variables set during deployment (via mta.yaml or CF CLI)
 * - Runtime: Can be overridden via HTTP headers (X-OpenAI-API-Key, etc.)
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from 'dotenv';
import { applyLoggingConfig } from './lib/logging-config';

// Load .env file for LOCAL development only (not in BTP/Cloud Foundry)
// In BTP, environment variables are set via deployment configuration
const isLocal = !process.env.VCAP_APPLICATION && !process.env.CF_INSTANCE_INDEX;
if (isLocal) {
  const envPath = resolve(process.cwd(), '.env');
  if (existsSync(envPath)) {
    config({ path: envPath });
    if (process.env.NODE_ENV !== 'production') {
      console.log(
        `[env-setup] Loaded LLM configuration from .env file: ${envPath}`,
      );
    }
  }

  // Load VCAP_SERVICES from default-env.json for hybrid development
  // SAP AI SDK and Cloud SDK need VCAP_SERVICES in process.env
  if (!process.env.VCAP_SERVICES) {
    const defaultEnvPath = resolve(process.cwd(), 'default-env.json');
    if (existsSync(defaultEnvPath)) {
      try {
        const defaultEnv = JSON.parse(
          require('node:fs').readFileSync(defaultEnvPath, 'utf-8'),
        );
        if (defaultEnv.VCAP_SERVICES) {
          process.env.VCAP_SERVICES = JSON.stringify(defaultEnv.VCAP_SERVICES);
          if (process.env.NODE_ENV !== 'production') {
            const services = Object.keys(defaultEnv.VCAP_SERVICES);
            console.log(
              `[env-setup] Loaded VCAP_SERVICES from default-env.json: ${services.join(', ')}`,
            );
          }
        }
      } catch (err) {
        console.warn('[env-setup] Failed to load default-env.json:', err);
      }
    }
  }
}

// Set BEFORE any imports that might load the submodule
// These flags prevent the submodule from auto-loading .env files
applyLoggingConfig();
process.env.MCP_SKIP_AUTO_START = 'true';
process.env.MCP_SKIP_ENV_LOAD = 'true';
// SAP server certificates are verified. Verification is turned off only by an
// operator's own TLS_REJECT_UNAUTHORIZED=0 / NODE_TLS_REJECT_UNAUTHORIZED=0.
