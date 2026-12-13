# Testing Cloud LLM Hub

## Agent MCP connectivity

Start the hub with an LLM provider and a configured SAP BTP destination. Set
`SAP_DESTINATION` and provide any destination-required credentials through
`SAP_LOGIN`, `SAP_PASSWORD`, and `SAP_CLIENT`. `AUTH_HEADER` accepts a hub
Bearer token or the Basic header for a configured development user.

```bash
node test/abap-connection.test.js
```

The check uses `TEST_BASE_URL` (default `http://localhost:4004`). It initializes
the agent MCP at `POST /mcp/agent/stream/http`, opens a hub session and sends a
SAP read task through `execute_step` with the key in `x-clh-session`. It closes
the session after the step, including on failure.

## Role exposition integration

Run this check against a hub using the development users from `package.json`.

```bash
TEST_BASE_URL=http://localhost:4004 npm run test:integration -- --runTestsByPath test/integration/role-exposition.test.ts --maxWorkers=1
```

For offline coverage of ABAP tool permissions, run the embedded authorization,
access restriction, and executor tests in [test/unit](unit/README.md).
