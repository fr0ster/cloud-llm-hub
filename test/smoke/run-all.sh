#!/bin/bash

# Run all MCP Proxy smoke tests
# Usage: ./run-all.sh [base-url] [auth-header]

BASE_URL="${1:-http://localhost:4004}"
AUTH_HEADER="${2:-Basic YWxpY2U6}"

echo "🚀 Running MCP Proxy Smoke Tests"
echo "=================================="
echo "Base URL: $BASE_URL"
echo ""

# Make scripts executable
chmod +x test-health.sh test-stream-http.sh

# Run health check
echo "📍 Step 1: Health Check"
./test-health.sh "$BASE_URL"
echo ""

# Run Stream-HTTP tests
echo "📍 Step 2: Stream-HTTP Endpoint Tests"
./test-stream-http.sh "$BASE_URL" "$AUTH_HEADER"
echo ""

echo "=================================="
echo "🎉 All smoke tests completed!"
echo ""
