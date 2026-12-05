# Swagger API MCP Server

[![License](https://img.shields.io/github/license/NekoTarou/swagger-api-mcp-server.svg)](https://github.com/NekoTarou/swagger-api-mcp-server/blob/main/LICENSE)
[![Build & Test](https://github.com/NekoTarou/swagger-api-mcp-server/actions/workflows/publish.yml/badge.svg)](https://github.com/NekoTarou/swagger-api-mcp-server/actions/workflows/publish.yml)
[![npm version](https://img.shields.io/npm/v/swagger-api-mcp-server.svg)](https://www.npmjs.com/package/swagger-api-mcp-server)
[![npm downloads](https://img.shields.io/npm/dm/swagger-api-mcp-server.svg)](https://www.npmjs.com/package/swagger-api-mcp-server)
[![Node.js Version](https://img.shields.io/node/v/swagger-api-mcp-server.svg)](https://nodejs.org)
[![MCP Badge](https://lobehub.com/badge/mcp/nekotarou-swagger-api-mcp-server?style=plastic)](https://lobehub.com/mcp/nekotarou-swagger-api-mcp-server)

[English](./README.md) | [中文](./README_zh.md)

An MCP (Model Context Protocol) server that parses **Swagger 2.0** and **OpenAPI 3.x** specifications, exposing API structure through MCP tools. Features a local file-cache architecture that reduces token usage by 85-95% compared to inline responses.

## Features

- **Swagger 2.0 & OpenAPI 3.x** — Full dual-format support
- **Smart Caching** — Spec parsed once, stored as local JSON files; tools return compact summaries + file paths (~200 chars vs 5-20KB)
- **11 MCP Tools** — Load, browse, search, call APIs, and manage auth dynamically
- **3 MCP Prompts** — Guided workflows for exploring, searching, and integrating APIs
- **3 MCP Resources** — Direct access to cached API info, endpoints, and schemas
- **Two Transport Modes** — stdio (for CLI/IDE integration) and HTTP (for multi-session web use)
- **2-Phase API Calls** — Preview requests before executing them
- **Zero External Parsers** — Custom `$ref` resolver with circular reference protection

## Prerequisites

- **Node.js >= 24**

## Quick Start

### Install from npm

```bash
npm install -g swagger-api-mcp-server
```

### Or clone and build

```bash
git clone https://github.com/NekoTarou/swagger-api-mcp-server.git
cd swagger-api-mcp-server
npm install
npm run build
```

### Run

```bash
# stdio mode (default) — for MCP clients like Claude Desktop
npm start

# Auto-load a spec on startup
SWAGGER_URL=https://petstore.swagger.io/v2/swagger.json npm start

# HTTP mode with a per-client bearer token and an approved spec URL
MCP_HTTP_CLIENTS='{"developer":"replace-with-a-random-token"}' \
  MCP_ALLOWED_SPEC_URLS=https://docs.example.com/openapi.json npm run start:http
```

HTTP clients connect to `/mcp` and send `Authorization: Bearer <token>` on
every request. Issue a separate high-entropy token to each client and use
HTTPS at the reverse proxy when traffic crosses hosts. `/health` is public
and returns basic liveness information. Tool discovery and session diagnostics
require client authentication.

Configure distinct comma-separated URL prefixes for spec downloads and API
calls. Each prefix matches a scheme, host, port, and whole path segments.
For example, `https://inventory.internal/v1` allows that service under `/v1`.
HTTP mode uses `SWAGGER_URL` and `API_BASE_URL` as the respective fallback
rules. When neither a list nor its fallback is provided, that request category
has no allowed targets. Use trusted internal DNS and enforce the same network
boundary at the deployment's egress. Requests use direct connections and
redirects are disabled. HTTP tool requests accept only a fixed set of
standard headers, including Authorization, Cookie, and X-API-Key.

## MCP Client Configuration

### Claude Desktop

Add to your Claude Desktop config file (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "swagger-api": {
      "command": "npx",
      "args": ["-y", "swagger-api-mcp-server"],
      "env": {
        "SWAGGER_URL": "https://petstore.swagger.io/v2/swagger.json"
      }
    }
  }
}
```

### Cursor / VS Code

Add to your MCP settings:

```json
{
  "mcpServers": {
    "swagger-api": {
      "command": "npx",
      "args": ["-y", "swagger-api-mcp-server"],
      "env": {
        "SWAGGER_URL": "https://your-api.example.com/openapi.json"
      }
    }
  }
}
```

## Tools

| Tool                   | Description                                                         |
| ---------------------- | ------------------------------------------------------------------- |
| `swagger_load_spec`    | Load a Swagger/OpenAPI spec from URL, parse and cache it            |
| `swagger_update_cache` | Re-fetch spec and rebuild cache                                     |
| `swagger_get_info`     | Get API metadata (title, version, servers, auth schemes)            |
| `swagger_list_tags`    | List all tags with endpoint counts                                  |
| `swagger_list_paths`   | List endpoints with filtering (tag, method, keyword) and pagination |
| `swagger_get_endpoint` | Get an endpoint summary, a local file path, or full details            |
| `swagger_list_schemas` | List schema definitions with filtering and pagination               |
| `swagger_get_schema`   | Get a schema summary, a local file path, or the full definition           |
| `swagger_search`       | Search across endpoints and schemas by keyword                      |
| `swagger_call_api`     | Preview and execute an API call subject to call mode and approval                     |
| `swagger_set_auth`     | Dynamically set or clear the Authorization header at runtime        |

### Calling business APIs

`MCP_CALL_MODE` defaults to `documentation`. Set it to `readonly` for
GET, HEAD, and OPTIONS, or to `readwrite` to also allow POST, PUT, PATCH,
and DELETE. Over HTTP the method and path must be present in the session's
loaded spec, and the final URL must pass the API allowlist.

Call `swagger_call_api` to get a preview. Repeat the exact request within
60 seconds with `confirmed: true` and the returned `confirmation_id`.
The ID works once in the same session, and a new preview replaces it.
Writes also require an MCP client that supports form elicitation and
presents the server's approval form to a person. Approvals show the
request with credential fields redacted. Use a client that enforces
human interaction for write approvals.

`swagger_set_auth` binds the token to the selected API base, or to the
explicit `base_url` argument. The credential stays in that session.
In stdio, use `API_AUTH_TOKEN` with `API_AUTH_TARGET` or `API_BASE_URL` to
supply an initial credential through local configuration. In shared HTTP
mode, configure upstream credentials per session.

## Prompts

| Prompt                   | Arguments        | Description                                                    |
| ------------------------ | ---------------- | -------------------------------------------------------------- |
| `swagger_explore_api`    | `url`            | Guided workflow to load and fully explore an API spec           |
| `swagger_find_endpoint`  | `keyword`        | Search for endpoints by keyword and view full details           |
| `swagger_integrate_api`  | `url`, `task`    | Find the right endpoint for a task and execute an API call      |

## Resources

| Resource         | URI                       | Description                                          |
| ---------------- | ------------------------- | ---------------------------------------------------- |
| `api-info`       | `swagger://api/info`      | API basic information (title, version, servers, auth) |
| `api-endpoints`  | `swagger://api/endpoints` | Index of all API endpoints                           |
| `api-schemas`    | `swagger://api/schemas`   | Index of all schema/model definitions                |

## Cache Architecture

The stdio cache keeps immutable snapshots under
`.swagger-cache/snapshots/` and atomically switches `meta.json` to the
current snapshot. An unchanged document reuses its snapshot. Existing flat
caches are readable, and the next successful load creates a new snapshot.
Older stdio snapshots remain available for previously returned file paths.
HTTP sessions use private temporary snapshots, which are removed when
their sessions close.

`swagger_get_endpoint` and `swagger_get_schema` accept `output: "summary"`,
`"file"`, or `"full"`. The stdio default keeps the summary and local file
path. The HTTP default returns JSON inline and supports `"summary"` for
large definitions. Use `"file"` in stdio to get just the path.

## Environment Variables

| Variable             | Default          | Description                                                                           |
| -------------------- | ---------------- | ------------------------------------------------------------------------------------- |
| `SWAGGER_URL`        | _(empty)_        | Auto-load spec on startup                                                             |
| `TRANSPORT`          | `stdio`          | Transport mode: `stdio` or `http`                                                     |
| `MCP_PORT`           | `3000`           | HTTP server port                                                                      |
| `MCP_HOST`           | `0.0.0.0`        | HTTP server host                                                                      |
| `API_BASE_URL`       | _(empty)_        | Override API base URL for calls                                                       |
| `API_AUTH_TOKEN` | _(empty)_ | Initial upstream Authorization value in stdio |
| `API_AUTH_TARGET` | `API_BASE_URL` | Base URL that can receive the stdio environment credential |
| `MCP_HTTP_CLIENTS` | _(required for HTTP)_ | JSON object mapping client identities to distinct bearer tokens |
| `MCP_ALLOWED_SPEC_URLS` | `SWAGGER_URL` (HTTP) | Comma-separated spec URL prefixes |
| `MCP_ALLOWED_API_URLS` | `API_BASE_URL` (HTTP) | Comma-separated API URL prefixes |
| `MCP_CALL_MODE` | `documentation` | `documentation`, `readonly`, or `readwrite` |
| `CACHE_DIR`          | `.swagger-cache` | Persistent cache directory for stdio                                                           |
| `SESSION_TIMEOUT_MS` | `1800000`        | HTTP session timeout (30 min)                                                         |
| `MAX_SESSIONS`       | `100`            | Max concurrent HTTP sessions                                                          |

## Development

```bash
npm run dev            # Dev mode with auto-reload (tsx watch)
npm test               # Run tests
npm run build          # TypeScript compilation → dist/
npm run clean          # Remove dist/
```

## License

[MIT](./LICENSE)
