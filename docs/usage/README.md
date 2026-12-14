# Usage Documentation

User guides for connecting to and using Cloud LLM Hub.

## Documents

- **Capability overviews (audience-specific, each file standalone for sharing):**
  - [**For the user**](FOR_USER.md) — what you can do when connecting from a client
  - [**For developers**](FOR_DEVELOPERS.md) — capabilities for integration with other services
  - [**For management**](FOR_MANAGEMENT.md) — killer features and what differentiates the platform
- [**Getting Started**](GETTING_STARTED.md) — complete onboarding guide (v2.2+)
- [**OpenAI Agent**](OPENAI_AGENT.md) — connect via `/v1/chat/completions` API
- [**MCP Connection**](MCP_CONNECTION.md) — connect via MCP Stream-HTTP protocol
- [**Connect MCP via proxy (on-prem destination)**](CONNECT_MCP_VIA_PROXY_ONPREM_DEST.md) — for MCP-tool users: Cline/Cursor → MCP through the local `mcp-abap-adt-proxy`, on-prem ABAP via BTP destination
- [**Connect the agent via proxy (on-prem destination)**](CONNECT_AGENT_VIA_PROXY_ONPREM_DEST.md) — for chat-agent users: Cline/Cursor → `/v1` through the local proxy, on-prem ABAP via BTP destination
- [**Claude Code Sub-Agent**](CLAUDE_CODE_AGENT.md) — wire Cloud LLM Hub as a named sub-agent in Claude Code (`~/.claude/agents/cloud-llm-hub.md`), with full example
- [**Claude Code → agent MCP, direct**](CLAUDE_CODE_AGENT_DIRECT.md) — connect Claude Code straight to `/mcp/agent/stream/http` with built-in XSUAA OAuth and `X-SAP-*` headers, no proxy
- [**Claude Code → agent MCP with OAuth**](CLAUDE_CODE_OAUTH.md) — step-by-step: Claude Code signs in with XSUAA OAuth, no proxy; SAP access through principal propagation or basic authentication from environment variables
- [**Troubleshooting**](TROUBLESHOOTING.md) — common issues and solutions

## Quick Links

- [Back to Documentation Index](../README.md)
