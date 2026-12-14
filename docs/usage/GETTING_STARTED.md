# 🚀 Getting Started with Cloud LLM Hub

**Version:** 2.2.0
**Last Updated:** 2026-03-25

**Welcome!** This guide will get you up and running with Cloud LLM Hub in **under 5 minutes**. Whether you're integrating with Cline, Claude Desktop, n8n, or building custom automations, we've got you covered.

## Why Cloud LLM Hub?

✅ **Zero Configuration** - Works out of the box with your existing SAP systems  
✅ **Stream-HTTP Transport** - Streamable HTTP support  
✅ **Enterprise Ready** - Built on SAP CAP with XSUAA authentication  
✅ **On-Premise Support** - Seamless Cloud Connector integration  
✅ **Automation Tools** - One-command setup scripts  
✅ **CI/CD Ready** - YAML-driven configuration and deployment

## 🎯 Quick Start (3 Steps)

### Step 1: Deploy to SAP BTP (or use existing deployment)

```bash
# Clone and deploy
git clone https://github.com/fr0ster/cloud-llm-hub.git
cd cloud-llm-hub
npm install
npm run deploy  # or follow docs/DEPLOYMENT_CHECKLIST.md
```

**Already have a deployment?** Just note your app URL: `https://your-app.cfapps.eu10.hana.ondemand.com`

**Configure the LLM provider** by setting the `LLM_AGENT_PROVIDER` environment variable. Supported values: `sap-ai-sdk` (default, SAP AI Core), `openai` (any OpenAI-compatible API), `anthropic`, `deepseek`. For non-SAP providers, also set `LLM_AGENT_API_KEY` and `LLM_AGENT_BASE_URL`.

### Step 2: Get Your API Key

Open the **Token page** at `https://your-app.cfapps.eu10.hana.ondemand.com/chat/webapp/token.html` to generate a personal JWT token (valid for 7 days). Use this token as the `Authorization: Bearer <token>` header in all API calls.

### Step 3: Get Your Connection Configuration

Choose your integration method:

#### Option A: Automated Setup (Recommended)

```bash
# Download the setup tool
curl -O https://raw.githubusercontent.com/fr0ster/cloud-llm-hub/main/tools/update-cline-connection.js

# Generate configuration for Cline
node update-cline-connection.js --template cloud-destination \
  --connection sap-dev \
  --mcp-app cloud-llm-hub \
  --service-key-file mcpXsuaa=./keys/mcp-xsuaa.json
```

#### Option B: Manual Configuration

Copy [the Cline destination template](../templates/mcp-config/cloud-destination.yaml) and fill in your hub endpoint, authorization and destination name.

### Step 4: Connect Your Client

**For Cline (VS Code):**

```json
{
  "mcpServers": {
    "sap-system": {
      "url": "https://your-app.cfapps.eu10.hana.ondemand.com/mcp/agent/stream/http",
      "type": "streamableHttp",
      "headers": {
        "Authorization": "Bearer YOUR_XSUAA_TOKEN",
        "X-SAP-Destination": "SAP_ABAP_DESTINATION"
      }
    }
  }
}
```

**For Claude Desktop:**

Use a client configuration that supports Stream-HTTP and points to
`https://your-app.cfapps.eu10.hana.ondemand.com/mcp/agent/stream/http`.

Open a hub session with `session_open` before using `execute_step`. Pass the
returned key as `x-clh-session` or the tool's `session` argument, then call
`session_close` when you finish. See the [MCP connection flow](MCP_CONNECTION.md#connection-flow).

## 🎨 Common Use Cases

### 1. **Cline Integration** (VS Code)

Perfect for AI-assisted ABAP development.

**Benefits:**

- Ask questions about your ABAP codebase
- Generate code from natural language
- Analyze dependencies and impacts
- Refactor suggestions with context

**Setup:** See [Cline Integration Guide](#cline-integration)

### 2. **CI/CD Pipelines**

Automate SAP deployments and code analysis.

**Benefits:**

- Automated code reviews
- Dependency checks before merge
- Impact analysis for changes
- Automated documentation generation

**Setup:** See [CI/CD Integration](#cicd-integration)

### 3. **Workflow Automation (n8n, Zapier)**

Connect SAP to your automation stack.

**Benefits:**

- Trigger workflows from SAP events
- Sync data between systems
- Automated reporting
- Error handling and notifications

**Setup:** See [n8n Integration](#n8n-integration)

### 4. **Custom Applications**

Build your own MCP-powered tools.

**Benefits:**

- RESTful API access
- Streaming support (Stream-HTTP)
- Standard MCP protocol
- Enterprise authentication

**Setup:** See [API Integration](#api-integration)

## 🔧 Integration Guides

### Cline Integration

**Prerequisites:**

- VS Code with Cline extension installed
- SAP BTP deployment (or local dev server)

**Quick Setup:**

```bash
# 1. Generate Cline configuration
node tools/update-cline-connection.js \
  --template cloud-destination \
  --connection sap-dev \
  --mcp-app cloud-llm-hub \
  --service-key-file mcpXsuaa=./service-keys/mcp-xsuaa.json

# 2. Review sap-dev.yaml and apply it to your Cline settings
node tools/update-cline-connection.js --config sap-dev.yaml

# 3. Restart VS Code
# Cline will automatically connect to your SAP system
```

**Features:**

- ✅ Automatic token refresh
- ✅ Multiple connection support
- ✅ YAML-driven configuration
- ✅ One-command updates

### CI/CD Integration

**GitHub Actions Example:**

```yaml
name: SAP Code Analysis
on: [pull_request]

jobs:
  analyze:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3

      - name: Setup Node.js
        uses: actions/setup-node@v3
        with:
          node-version: '20'

      - name: Download MCP Tool
        run: |
          curl -O https://raw.githubusercontent.com/fr0ster/cloud-llm-hub/main/tools/update-cline-connection.js

      - name: Configure Connection
        run: |
          node update-cline-connection.js \
            --connection sap-ci \
            --settings .github/.cline-settings.json \
            --destination-name SAP_DEV \
            --mcp-token ${{ secrets.MCP_XSUAA_TOKEN }}
        env:
          MCP_XSUAA_TOKEN: ${{ secrets.MCP_XSUAA_TOKEN }}

      - name: Run Code Analysis
        run: |
          # Your custom analysis script using MCP
          node scripts/analyze-changes.js
```

**GitLab CI Example:**

```yaml
analyze:
  stage: test
  image: node:20
  script:
    - curl -O https://raw.githubusercontent.com/fr0ster/cloud-llm-hub/main/tools/update-cline-connection.js
    - |
      node update-cline-connection.js \
        --connection sap-ci \
        --destination-name SAP_DEV \
        --mcp-token $MCP_XSUAA_TOKEN
    - node scripts/analyze-changes.js
```

**Benefits:**

- ✅ Automated code reviews
- ✅ Pre-merge validation
- ✅ Impact analysis
- ✅ Documentation generation

### n8n Integration

**HTTP Request Node Configuration:**

1. **Open a hub session.** Use an HTTP Request node with the endpoint and
   headers below, omitting `x-clh-session`. Send a `tools/call` with
   `"params":{"name":"session_open","arguments":{}}`. Parse the `session` key
   from the JSON text in `result.content[0].text` and pass it to the next node.

2. **Configure the execute step HTTP Request node.**
   - Method: `POST`
   - URL: `https://your-app.cfapps.eu10.hana.ondemand.com/mcp/agent/stream/http`
   - Headers:
     ```json
     {
       "Authorization": "Bearer {{ $env.MCP_XSUAA_TOKEN }}",
       "X-SAP-Destination": "<destination-name>",
       "Content-Type": "application/json",
       "Accept": "application/json, text/event-stream",
       "x-clh-session": "{{ $json.session }}"
     }
     ```

3. **Send the MCP request body.**

   ```json
   {
     "jsonrpc": "2.0",
     "id": 1,
     "method": "tools/call",
     "params": {
       "name": "execute_step",
       "arguments": { "task": "List classes in package Z_EXAMPLE." }
     }
   }
   ```

4. **Close the hub session.** On both success and failure, send a `tools/call`
   for `session_close` with the same key in `arguments.session`. Process the
   step's `result` after closing.

**Workflow Example:**

```
Trigger → Open Session → Execute Step → Close Session → Process Result
```

**Benefits:**

- ✅ Visual workflow builder
- ✅ No-code integration
- ✅ Error handling built-in
- ✅ Scheduled execution

### API Integration

**Direct Stream-HTTP Access:**

**Stream-HTTP Example:**

```javascript
const endpoint = 'https://your-app.cfapps.eu10.hana.ondemand.com/mcp/agent/stream/http';
async function call(id, name, args, session) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer YOUR_TOKEN',
      'X-SAP-Destination': '<destination-name>',
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      ...(session && { 'x-clh-session': session }),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const body = await response.json();
  if (!response.ok || body.error || body.result?.isError) {
    throw new Error(`${name} failed (HTTP ${response.status})`);
  }
  return body.result;
}

const opened = await call(1, 'session_open', {});
const { session } = JSON.parse(opened.content[0].text);
try {
  console.log(await call(2, 'execute_step', {
    task: 'List classes in package Z_EXAMPLE.',
  }, session));
} finally {
  await call(3, 'session_close', { session });
}
```

## 🎛️ Chat UI & Destination Switching *(v2.2+)*

Cloud LLM Hub includes a built-in chat webapp at `/chat/webapp/index.html` with:

- **Model selector** — switch between LLM models (Claude, GPT, DeepSeek) at runtime
- **Destination selector** — switch between discovered SAP systems with live status:
  - **✓ ready** — destination initialized, tools available
  - **⏳ vectorizing** — destination initializing (the status keeps its historical name; tool vectors are built at deploy, not here)
  - **• pending** — queued for initialization
  - **✗ error** — initialization failed

### OpenAI-Compatible API

Use the `/v1/chat/completions` endpoint with any OpenAI-compatible client:

```bash
curl -X POST "https://your-app.cfapps.eu10.hana.ondemand.com/v1/chat/completions" \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -H "X-SAP-Destination: S4HANA_DEV" \
  -d '{
    "model": "anthropic--claude-4.5-sonnet",
    "messages": [{"role": "user", "content": "List classes in package Z_MY_PKG"}],
    "stream": true
  }'
```

### Discover Available Destinations

```bash
curl -H "Authorization: Bearer YOUR_TOKEN" \
     "https://your-app.cfapps.eu10.hana.ondemand.com/v1/models"
```

The response includes `_destinations` array with status and tool counts for each SAP system.

### Destination Mapping

You can map short system codes to BTP destination names so clients use a friendly alias instead of the full destination name. Configure destination mapping in your deployment settings so that `X-SAP-Destination: dev` resolves to the actual BTP destination (e.g., `S4HANA_DEV`).

---

## 🛠️ Available Tools

Cloud LLM Hub provides access to all MCP tools from the underlying ABAP ADT server:

- **Code Analysis:** `GetObjectList`, `GetObjectDetails`, `GetObjectSource`
- **Dependency Analysis:** `GetDependencies`, `GetWhereUsed`
- **Enhancement Discovery:** `GetEnhancements`, `GetEnhancementByName`
- **Include Management:** `GetIncludesList`
- **Batch Operations:** `DetectObjectTypeListArray`, `DetectObjectTypeListJson`

**Full list:** See the ABAP ADT tool documentation for `@mcp-abap-adt/lib`, the library package this service embeds. (`@mcp-abap-adt/core` is the standalone server and is not used here.)

## 📚 Next Steps

1. **Explore Templates:** Start with the [Cline destination template](../templates/mcp-config/cloud-destination.yaml)
2. **Test Integration:** Use `npm test` to verify your setup

## 🆘 Need Help?

- **Documentation:** Check `docs/` folder for detailed guides
- **Examples:** See `docs/examples/` for configuration samples
- **Templates:** [Cline destination template](../templates/mcp-config/cloud-destination.yaml)
- **Issues:** Open an issue on GitHub

## 🎉 You're All Set!

You now have:

- ✅ A working MCP connection to your SAP system
- ✅ Tools to automate configuration
- ✅ Examples for common integrations
- ✅ CI/CD ready setup

**Happy automating!** 🚀
