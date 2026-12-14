#!/bin/bash

# Interactive Authorization Testing Script for MCP Proxy
# Usage: ./test-auth-interactive.sh

set -e

BASE_URL="${BASE_URL:-http://localhost:4004}"

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

print_header() {
    echo -e "\n${BLUE}═══════════════════════════════════════════════════════════${NC}"
    echo -e "${BLUE}$1${NC}"
    echo -e "${BLUE}═══════════════════════════════════════════════════════════${NC}\n"
}

print_test() {
    echo -e "${YELLOW}🧪 Test: $1${NC}"
}

print_success() {
    echo -e "${GREEN}✅ $1${NC}"
}

print_error() {
    echo -e "${RED}❌ $1${NC}"
}

print_info() {
    echo -e "${BLUE}ℹ️  $1${NC}"
}

# Generate Base64 credentials
alice_creds=$(echo -n "alice:" | base64)
bob_creds=$(echo -n "bob:" | base64)
unknown_creds=$(echo -n "unknown:" | base64)

print_header "MCP Proxy Authorization Testing"
print_info "Base URL: $BASE_URL"
echo ""

# Test 1: Health Check (no auth required)
print_test "Health endpoint (no auth)"
HTTP_CODE=$(curl -s -o /tmp/response.txt -w "%{http_code}" "$BASE_URL/mcp/Health")
if [ "$HTTP_CODE" = "200" ]; then
    print_success "Health check passed: $HTTP_CODE"
    cat /tmp/response.txt | jq . 2>/dev/null || cat /tmp/response.txt
else
    print_error "Health check failed: $HTTP_CODE"
    cat /tmp/response.txt
fi
echo ""

# Agent MCP authorization
print_header "Agent MCP authorization"
rpc='{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

check_mcp() {
    local label="$1"
    local expected="$2"
    shift 2
    local status
    status=$(curl -sS -o /tmp/response.txt -w "%{http_code}" \
        -H "Content-Type: application/json" \
        -H "Accept: application/json, text/event-stream" \
        "$@" --data "$rpc" "$BASE_URL/mcp/agent/stream/http")
    if [[ "$status" =~ ^($expected)$ ]]; then
        print_success "$label: HTTP $status"
    else
        print_error "$label: expected $expected, got HTTP $status"
        FAILED=1
    fi
}

FAILED=0
check_mcp "Anonymous" "401|403"
check_mcp "Alice" "200" -H "Authorization: Basic $alice_creds"
check_mcp "Bob" "200" -H "Authorization: Basic $bob_creds"
check_mcp "Unknown user" "401|403" -H "Authorization: Basic $unknown_creds"

# Cleanup
rm -f /tmp/response.txt

print_success "Testing complete! 🎉"
exit "$FAILED"
