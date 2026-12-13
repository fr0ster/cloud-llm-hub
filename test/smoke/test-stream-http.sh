#!/bin/bash

# Agent MCP Streamable HTTP smoke test.
# Usage: ./test-stream-http.sh [base-url] [auth-header]

BASE_URL="${1:-http://localhost:4004}"
AUTH_HEADER="${2:-Basic YWxpY2U6}"
ENDPOINT="$BASE_URL/mcp/agent/stream/http"
BODY='{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

unauthorized=$(curl -sS -o /dev/null -w "%{http_code}" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  --data "$BODY" "$ENDPOINT")
if [[ "$unauthorized" != "401" && "$unauthorized" != "403" ]]; then
  echo "FAIL: Expected authentication refusal, got HTTP $unauthorized"
  exit 1
fi

response=$(curl -fsS \
  -H "Authorization: $AUTH_HEADER" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  --data "$BODY" "$ENDPOINT") || exit 1
printf '%s' "$response" | node -e '
  const body = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  if (!body.result?.tools?.some(tool => tool.name === "execute_step")) {
    process.exitCode = 1;
  }
' || exit 1
echo "PASS: Agent MCP authenticates clients and lists execution tools."
