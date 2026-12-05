#!/usr/bin/env node

import "dotenv/config";
import fs from "node:fs";
import os from "node:os";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { isInitializeRequest, type ServerRequest, type ServerNotification } from "@modelcontextprotocol/sdk/types.js";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express from "express";
import axios from "axios";
import yaml from "js-yaml";
import { z } from "zod";

import type { ToolMetadata, SessionInfo } from "./types.js";
import type { CacheInfo, CachePathEntry, CacheSchemaEntry, CacheTag } from "./cache-types.js";

// ============================================================
// Package Version (read from package.json at runtime)
// ============================================================

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_VERSION: string = (() => {
  try {
    const pkgPath = path.resolve(__dirname, "..", "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();
import {
  getSpecVersion,
  checkJsonLimits,
  handleError,
  truncateIfNeeded,
} from "./utils.js";
import { generateCache, getCacheDir } from "./cache.js";
import { SessionState } from "./session.js";
import {
  createHttpAuthenticator, parseOutboundUrl, redactFields, resolveApiTarget, safeUrlLabel,
  redactRequestSecrets, targetHeaders, TargetPolicy, withinTarget,
} from "./policy.js";

// ============================================================
// Environment Configuration
// ============================================================

const SWAGGER_URL = process.env.SWAGGER_URL ?? "";
const TRANSPORT = process.env.TRANSPORT ?? "stdio";
const MCP_PORT = parseInt(process.env.MCP_PORT ?? "3000", 10);
const MCP_HOST = process.env.MCP_HOST ?? "0.0.0.0";
const API_BASE_URL = process.env.API_BASE_URL ?? "";
const remote = TRANSPORT === "http";
const callMode = process.env.MCP_CALL_MODE || "documentation";
const specTargets = remote || process.env.MCP_ALLOWED_SPEC_URLS !== undefined
  ? new TargetPolicy(process.env.MCP_ALLOWED_SPEC_URLS, SWAGGER_URL)
  : undefined;
const apiTargets = remote || process.env.MCP_ALLOWED_API_URLS !== undefined
  ? new TargetPolicy(process.env.MCP_ALLOWED_API_URLS, API_BASE_URL)
  : undefined;
const HTTP_LIMITS = {
  proxy: false as const,
  maxRedirects: 0,
  timeout: 30_000,
  maxContentLength: 2 * 1024 * 1024,
  maxBodyLength: 1024 * 1024,
};
const methods = new Set(["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]);
const readMethods = new Set(["GET", "HEAD", "OPTIONS"]);

// Session management (HTTP mode)
const SESSION_TIMEOUT_MS = parseInt(process.env.SESSION_TIMEOUT_MS ?? "1800000", 10);
const MAX_SESSIONS = parseInt(process.env.MAX_SESSIONS ?? "100", 10);
const SESSION_CLEANUP_INTERVAL_MS = parseInt(process.env.SESSION_CLEANUP_INTERVAL_MS ?? "60000", 10);
const ENABLE_SESSION_DEBUG = process.env.ENABLE_SESSION_DEBUG === "true";

// ============================================================
// Global State
// ============================================================

const toolRegistry = new Map<string, ToolMetadata>();

// ============================================================
// Spec Loading
// ============================================================

async function loadAndCache(
  state: SessionState,
  url: string,
  headers?: Record<string, string>
): Promise<string> {
  if (state.loading || state.calling) throw new Error("Another operation is in progress for this session.");
  state.loading = true;
  try {
    const target = specTargets?.check(url) ?? parseOutboundUrl(url);
    const requestHeaders = targetHeaders(headers, state.remote);
    const signal = AbortSignal.any([state.lifetime.signal, AbortSignal.timeout(30_000)]);
    let data: unknown;
    try {
      const response = await axios.get<string>(target.href, {
        ...HTTP_LIMITS,
        headers: { accept: "application/json, application/yaml, text/yaml", ...requestHeaders },
        responseType: "text",
        signal,
      });
      data = response.data;
    } catch (error) {
      throw outboundError("Could not fetch spec", error);
    }
    if (typeof data === "string") {
      const raw = data;
      try {
        data = JSON.parse(raw);
      } catch {
        try {
          data = yaml.load(raw, { schema: yaml.JSON_SCHEMA });
        } catch {
          throw new Error("Invalid Swagger/OpenAPI JSON or YAML.");
        }
      }
    }
    if (!data || typeof data !== "object" || Array.isArray(data) ||
        getSpecVersion(data as Record<string, unknown>) === "unknown") {
      throw new Error("Unrecognized spec format. Expected Swagger 2.0 or OpenAPI 3.x.");
    }

    signal.throwIfAborted();
    const meta = await generateCache(data as Record<string, unknown>, target.href, state.root);
    state.publish(meta, target.href, requestHeaders);
    return truncateIfNeeded([
      "Spec loaded and cached successfully!",
      "",
      `- **Format:** ${meta.specFormat}`,
      `- **Title:** ${meta.specTitle}`,
      `- **Version:** ${meta.specVersion}`,
      `- **Endpoints:** ${meta.endpointCount}`,
      `- **Schemas:** ${meta.schemaCount}`,
      `- **Tags:** ${meta.tagCount}`,
      `- **Source:** ${meta.specUrl}`,
      state.remote ? "" : `- **Cache:** ${meta.cacheDir}`,
    ].join("\n"));
  } finally {
    state.loading = false;
  }
}

function outboundError(message: string, error: unknown): Error {
  if (axios.isAxiosError(error) && error.response) {
    return new Error(`${message} (HTTP ${error.response.status}).`);
  }
  return new Error(`${message}. Check connectivity and request size limits.`);
}

function apiBase(state: SessionState, override?: string): URL {
  const server = state.meta && state.read<CacheInfo>("info.json").servers[0]?.url;
  let base = override ?? (API_BASE_URL || server);
  if (!base) throw new Error("Provide base_url, set API_BASE_URL, or load a spec with a server URL.");
  if (server === base && override === undefined && !API_BASE_URL && state.sourceUrl) {
    try {
      base = new URL(base, state.sourceUrl).href;
    } catch {
      throw new Error("Invalid API server URL in the spec.");
    }
  }
  const url = parseOutboundUrl(base);
  if (url.search) throw new Error("API base URL cannot contain a query.");
  return url;
}

function baseScope(base: URL): string {
  return base.origin + base.pathname.replace(/\/+$/, "");
}

function visibleServerUrl(url: string): string {
  return url.split(/[?#]/, 1)[0].replace(/^([a-z][a-z0-9+.-]*:)?\/\/[^/]*@/i, "$1//");
}

function resourceJson(value: unknown): string {
  const json = JSON.stringify(value, null, 2);
  if (json.length > 50_000) throw new Error("Resource exceeds the output limit. Use the matching paginated tool.");
  return json;
}

function details(state: SessionState, cacheFile: string, output?: "summary" | "file" | "full"): string {
  if (output === "full" || (state.remote && output === undefined)) {
    const json = JSON.stringify(state.read(cacheFile), null, 2);
    if (json.length > 50_000) throw new Error("Full detail exceeds the output limit. Request the summary.");
    return json;
  }
  if (output === "file" && state.remote) throw new Error("File output requires stdio. Request full output over HTTP.");
  return output === "file" ? state.file(cacheFile) : "";
}

// ============================================================
// Tool Registration Helper
// ============================================================

function registerToolWithMetadata(
  server: McpServer,
  name: string,
  config: {
    title: string;
    description: string;
    inputSchema: z.ZodTypeAny;
    annotations: ToolMetadata["annotations"];
  },
  handler: (params: unknown, extra: RequestHandlerExtra<ServerRequest, ServerNotification>) => Promise<{
    isError?: boolean;
    content: Array<{ type: "text"; text: string }>;
  }>
): void {
  const metadata: ToolMetadata = {
    name,
    title: config.title,
    description: config.description,
    inputSchema: config.inputSchema,
    annotations: config.annotations,
  };
  toolRegistry.set(name, metadata);

  server.registerTool(name, {
    title: config.title,
    description: config.description,
    inputSchema: config.inputSchema,
    annotations: config.annotations,
  }, handler);
}

function toolMetadataToJson(meta: ToolMetadata): Record<string, unknown> {
  return {
    name: meta.name,
    title: meta.title,
    description: meta.description,
    inputSchema: z.toJSONSchema(meta.inputSchema, { io: "input" }),
    annotations: meta.annotations,
  };
}

// ============================================================
// Server Factory
// ============================================================

function createServer(state: SessionState): McpServer {
  const server = new McpServer({
    name: "swagger-api-mcp-server",
    version: PKG_VERSION,
  });

  registerTools(server, state);
  registerPrompts(server);
  registerResources(server, state);
  return server;
}

// ============================================================
// Tool Definitions
// ============================================================

function registerTools(server: McpServer, state: SessionState): void {
  // --------------------------------------------------------
  // 1. swagger_load_spec
  // --------------------------------------------------------
  const LoadSpecSchema = z
    .object({
      url: z.string().min(1, "URL is required").describe("URL of the Swagger/OpenAPI spec (JSON or YAML)"),
      headers: z
        .record(z.string(), z.string())
        .optional()
        .describe("Optional HTTP headers for fetching the spec (e.g. authorization)"),
    })
    .strict();

  registerToolWithMetadata(
    server,
    "swagger_load_spec",
    {
      title: "Load Swagger/OpenAPI Spec",
      description:
        "Load and parse a Swagger 2.0 or OpenAPI 3.x specification from a URL. " +
        "Supports both JSON and YAML formats. The loaded spec is parsed, cached to local " +
        "JSON files, and used by all subsequent tools. Must be called first before using " +
        "other tools (unless SWAGGER_URL env var is set).",
      inputSchema: LoadSpecSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params) => {
      try {
        const { url, headers } = params as z.infer<typeof LoadSpecSchema>;
        const summary = await loadAndCache(state, url, headers);
        return {
          content: [{ type: "text" as const, text: summary }],
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: handleError(error) }],
        };
      }
    }
  );

  // --------------------------------------------------------
  // 2. swagger_update_cache (NEW)
  // --------------------------------------------------------
  const UpdateCacheSchema = z
    .object({
      url: z
        .string()
        .optional()
        .describe("URL of the spec to reload. If omitted, re-fetches the previously loaded URL."),
      headers: z
        .record(z.string(), z.string())
        .optional()
        .describe("Optional HTTP headers for fetching the spec"),
    })
    .strict();

  registerToolWithMetadata(
    server,
    "swagger_update_cache",
    {
      title: "Update Spec Cache",
      description:
        "Re-fetch the Swagger/OpenAPI spec and rebuild the local file cache. " +
        "Use this when the upstream spec has changed. Optionally provide a new URL.",
      inputSchema: UpdateCacheSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params) => {
      try {
        const { url, headers } = params as z.infer<typeof UpdateCacheSchema>;
        const targetUrl = url ?? state.sourceUrl;
        if (!targetUrl) throw new Error("Provide the spec URL to refresh the cache.");
        const sameSource = targetUrl === state.sourceUrl;
        const summary = await loadAndCache(state, targetUrl, headers ?? (sameSource ? state.specHeaders : undefined));
        return { content: [{ type: "text" as const, text: summary }] };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: handleError(error) }],
        };
      }
    }
  );

  // --------------------------------------------------------
  // 3. swagger_get_info
  // --------------------------------------------------------
  const GetInfoSchema = z.object({}).strict();

  registerToolWithMetadata(
    server,
    "swagger_get_info",
    {
      title: "Get API Info",
      description:
        "Get general metadata about the loaded API specification. Returns a brief summary " +
        "and the path to info.json which contains full details (title, version, description, " +
        "servers, authentication schemes, contact info). Use the Read tool on the file path " +
        "to see complete information.",
      inputSchema: GetInfoSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        state.requireCache();
        const infoPath = state.file("info.json");
        const info = state.read<CacheInfo>("info.json");

        const lines = [
          `**${info.title}** v${info.version} (${info.specFormat})`,
          info.description ? `${info.description.slice(0, 200)}` : "",
          `Servers: ${info.servers.map((s) => visibleServerUrl(s.url)).join(", ") || "none"}`,
          `Security schemes: ${Object.keys(info.securitySchemes).join(", ") || "none"}`,
          ``,
          state.remote ? "Full details: swagger://api/info" : `Full details: ${infoPath}`,
        ].filter(Boolean);

        return {
          content: [{ type: "text" as const, text: lines.join("\n") }],
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: handleError(error) }],
        };
      }
    }
  );

  // --------------------------------------------------------
  // 4. swagger_list_tags
  // --------------------------------------------------------
  const ListTagsSchema = z.object({}).strict();

  registerToolWithMetadata(
    server,
    "swagger_list_tags",
    {
      title: "List API Tags",
      description:
        "List all tags defined in the API spec. Tags are used to group related endpoints. " +
        "Also shows how many endpoints belong to each tag.",
      inputSchema: ListTagsSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        state.requireCache();
        const tags = state.read<CacheTag[]>("tags.json");

        const lines: string[] = [];
        lines.push(`# API Tags (${tags.length} total)`);
        lines.push(``);

        for (const tag of tags) {
          lines.push(
            `- **${tag.name}** (${tag.endpointCount} endpoint${tag.endpointCount !== 1 ? "s" : ""})${tag.description ? ` — ${tag.description}` : ""}`
          );
        }

        if (tags.length === 0) {
          lines.push("No tags defined in this API.");
        }

        return {
          content: [{ type: "text" as const, text: lines.join("\n") }],
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: handleError(error) }],
        };
      }
    }
  );

  // --------------------------------------------------------
  // 5. swagger_list_paths
  // --------------------------------------------------------
  const ListPathsSchema = z
    .object({
      tag: z.string().optional().describe("Filter by tag name"),
      method: z
        .string()
        .optional()
        .describe("Filter by HTTP method (GET, POST, PUT, DELETE, etc.)"),
      keyword: z
        .string()
        .optional()
        .describe("Filter by keyword in path, summary, or operationId"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(500)
        .default(50)
        .describe("Maximum results to return (default 50)"),
      offset: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe("Number of results to skip for pagination"),
    })
    .strict();

  registerToolWithMetadata(
    server,
    "swagger_list_paths",
    {
      title: "List API Endpoints",
      description:
        "List all API endpoints with method, path, summary, and tags. " +
        "Supports filtering by tag, HTTP method, and keyword search. " +
        "Use pagination (limit/offset) for large APIs. Each entry includes " +
        "a cacheFile path for detailed info.",
      inputSchema: ListPathsSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params) => {
      try {
        state.requireCache();
        const { tag, method, keyword, limit, offset } = params as z.infer<
          typeof ListPathsSchema
        >;

        let entries = state.read<CachePathEntry[]>("paths-index.json");

        // Apply filters
        if (tag) {
          entries = entries.filter((e) =>
            e.tags.some((t) => t.toLowerCase() === tag.toLowerCase())
          );
        }
        if (method) {
          const m = method.toUpperCase();
          entries = entries.filter((e) => e.method === m);
        }
        if (keyword) {
          const kw = keyword.toLowerCase();
          entries = entries.filter((e) => {
            return (
              e.path.toLowerCase().includes(kw) ||
              (e.summary ?? "").toLowerCase().includes(kw) ||
              (e.operationId ?? "").toLowerCase().includes(kw) ||
              (e.description ?? "").toLowerCase().includes(kw)
            );
          });
        }

        const total = entries.length;
        const paged = entries.slice(offset, offset + limit);

        const lines: string[] = [];
        lines.push(`# API Endpoints (${paged.length} of ${total})`);
        if (offset > 0) lines.push(`*(offset: ${offset})*`);
        lines.push(``);

        for (const e of paged) {
          const deprecated = e.deprecated ? " ~~DEPRECATED~~" : "";
          const opId = e.operationId ? ` \`${e.operationId}\`` : "";
          lines.push(`- **${e.method}** \`${e.path}\`${deprecated}${opId}`);
          if (e.summary) lines.push(`  ${e.summary}`);
          if (e.tags.length > 0) lines.push(`  Tags: ${e.tags.join(", ")}`);
        }

        if (total > offset + limit) {
          lines.push(``);
          lines.push(
            `*${total - offset - limit} more endpoints. Use offset=${offset + limit} to see next page.*`
          );
        }

        return {
          content: [{ type: "text" as const, text: truncateIfNeeded(lines.join("\n")) }],
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: handleError(error) }],
        };
      }
    }
  );

  // --------------------------------------------------------
  // 6. swagger_get_endpoint
  // --------------------------------------------------------
  const GetEndpointSchema = z
    .object({
      path: z.string().min(1).describe("API endpoint path (e.g. /users/{id})"),
      method: z.string().min(1).describe("HTTP method (GET, POST, PUT, DELETE, etc.)"),
      output: z.enum(["summary", "file", "full"]).optional().describe("Output format (default: full over HTTP, summary and file path over stdio)"),
    })
    .strict();

  registerToolWithMetadata(
    server,
    "swagger_get_endpoint",
    {
      title: "Get Endpoint Details",
      description:
        "Get a brief summary of a specific API endpoint and the path to its cached JSON file " +
        "containing complete details (parameters, request body, responses, security). " +
        "Use the Read tool on the returned file path to see the full endpoint definition.",
      inputSchema: GetEndpointSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params) => {
      try {
        state.requireCache();
        const { path: apiPath, method, output } = params as z.infer<typeof GetEndpointSchema>;
        const m = method.toUpperCase();

        const index = state.read<CachePathEntry[]>("paths-index.json");
        const entry = index.find(
          (e) => e.path === apiPath && e.method === m
        );

        if (!entry) {
          // Try fuzzy match
          const similar = index
            .filter((e) => e.path.toLowerCase().includes(apiPath.toLowerCase()))
            .slice(0, 5);
          const methodMatch = index.filter((e) => e.path === apiPath);
          if (methodMatch.length > 0) {
            return {
              isError: true,
              content: [
                {
                  type: "text" as const,
                  text: `Method "${m}" not found for path "${apiPath}". Available methods: ${methodMatch.map((e) => e.method).join(", ")}`,
                },
              ],
            };
          }
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: `Path "${apiPath}" not found.${similar.length > 0 ? ` Similar paths:\n${similar.map((e) => `  - ${e.method} ${e.path}`).join("\n")}` : ""}`,
              },
            ],
          };
        }

        const detail = details(state, entry.cacheFile, output);
        if (detail) return { content: [{ type: "text" as const, text: detail }] };
        const deprecated = entry.deprecated ? " [DEPRECATED]" : "";
        const lines = [
          `**${entry.method} ${entry.path}**${deprecated}`,
          entry.summary ? entry.summary : "",
          entry.operationId ? `Operation ID: \`${entry.operationId}\`` : "",
          entry.tags.length > 0 ? `Tags: ${entry.tags.join(", ")}` : "",
          ``,
          !state.remote && output === undefined ? `Full details: ${state.file(entry.cacheFile)}` : "",
        ].filter(Boolean);

        return {
          content: [{ type: "text" as const, text: lines.join("\n") }],
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: handleError(error) }],
        };
      }
    }
  );

  // --------------------------------------------------------
  // 7. swagger_list_schemas
  // --------------------------------------------------------
  const ListSchemasSchema = z
    .object({
      keyword: z.string().optional().describe("Filter schemas by name or description keyword"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(500)
        .default(50)
        .describe("Maximum results to return (default 50)"),
      offset: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe("Number of results to skip for pagination"),
    })
    .strict();

  registerToolWithMetadata(
    server,
    "swagger_list_schemas",
    {
      title: "List Schema Definitions",
      description:
        "List all model/schema definitions in the API spec. Shows schema name, " +
        "type, description, and property count. Supports keyword filtering and pagination.",
      inputSchema: ListSchemasSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params) => {
      try {
        state.requireCache();
        const { keyword, limit, offset } = params as z.infer<typeof ListSchemasSchema>;

        let entries = state.read<CacheSchemaEntry[]>("schemas-index.json");

        if (keyword) {
          const kw = keyword.toLowerCase();
          entries = entries.filter(
            (e) =>
              e.name.toLowerCase().includes(kw) ||
              (e.description ?? "").toLowerCase().includes(kw)
          );
        }

        const total = entries.length;
        const paged = entries.slice(offset, offset + limit);

        const lines: string[] = [];
        lines.push(`# Schema Definitions (${paged.length} of ${total})`);
        if (offset > 0) lines.push(`*(offset: ${offset})*`);
        lines.push(``);

        for (const entry of paged) {
          const type = entry.type ?? "object";
          const propInfo =
            entry.propertyCount > 0 ? `, ${entry.propertyCount} properties` : "";
          const desc = entry.description ? ` — ${entry.description}` : "";
          lines.push(`- **${entry.name}** (\`${type}\`${propInfo})${desc}`);
        }

        if (total === 0) {
          lines.push("No schemas defined in this API.");
        }

        if (total > offset + limit) {
          lines.push(``);
          lines.push(
            `*${total - offset - limit} more schemas. Use offset=${offset + limit} to see next page.*`
          );
        }

        return {
          content: [{ type: "text" as const, text: truncateIfNeeded(lines.join("\n")) }],
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: handleError(error) }],
        };
      }
    }
  );

  // --------------------------------------------------------
  // 8. swagger_get_schema
  // --------------------------------------------------------
  const GetSchemaSchema = z
    .object({
      name: z.string().min(1).describe("Schema/model name (e.g. 'User', 'OrderResponse')"),
      output: z.enum(["summary", "file", "full"]).optional().describe("Output format (default: full over HTTP, summary and file path over stdio)"),
    })
    .strict();

  registerToolWithMetadata(
    server,
    "swagger_get_schema",
    {
      title: "Get Schema Details",
      description:
        "Get a brief summary of a specific schema/model and the path to its cached JSON file " +
        "containing the complete deep-resolved definition (all properties, types, required fields, " +
        "enums, defaults, nested structures). Use the Read tool on the returned file path " +
        "to see the full schema.",
      inputSchema: GetSchemaSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params) => {
      try {
        state.requireCache();
        const { name, output } = params as z.infer<typeof GetSchemaSchema>;

        const index = state.read<CacheSchemaEntry[]>("schemas-index.json");
        const entry = index.find((e) => e.name === name);

        if (!entry) {
          const similar = index
            .filter((e) => e.name.toLowerCase().includes(name.toLowerCase()))
            .slice(0, 10);
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: `Schema "${name}" not found.${similar.length > 0 ? ` Similar schemas:\n${similar.map((e) => `  - ${e.name}`).join("\n")}` : ""}`,
              },
            ],
          };
        }

        const detail = details(state, entry.cacheFile, output);
        if (detail) return { content: [{ type: "text" as const, text: detail }] };
        const lines = [
          `**${entry.name}** (\`${entry.type ?? "object"}\`, ${entry.propertyCount} properties)`,
          entry.description ? entry.description.slice(0, 200) : "",
          ``,
          !state.remote && output === undefined ? `Full schema: ${state.file(entry.cacheFile)}` : "",
        ].filter(Boolean);

        return {
          content: [{ type: "text" as const, text: lines.join("\n") }],
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: handleError(error) }],
        };
      }
    }
  );

  // --------------------------------------------------------
  // 9. swagger_search
  // --------------------------------------------------------
  const SearchSchema = z
    .object({
      keyword: z.string().min(1).describe("Search keyword"),
      scope: z
        .enum(["all", "paths", "schemas"])
        .default("all")
        .describe("Search scope: 'all', 'paths', or 'schemas'"),
    })
    .strict();

  registerToolWithMetadata(
    server,
    "swagger_search",
    {
      title: "Search API Spec",
      description:
        "Search across the API specification by keyword. Searches in endpoint paths, " +
        "summaries, descriptions, operation IDs, and schema names. Returns matching items " +
        "with their cache file paths for detailed lookup.",
      inputSchema: SearchSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params) => {
      try {
        state.requireCache();
        const { keyword, scope } = params as z.infer<typeof SearchSchema>;
        const kw = keyword.toLowerCase();

        const lines: string[] = [];
        lines.push(`# Search Results for "${keyword}"`);
        lines.push(``);

        // Search paths
        if (scope === "all" || scope === "paths") {
          const index = state.read<CachePathEntry[]>("paths-index.json");
          const matches = index.filter((e) => {
            return (
              e.path.toLowerCase().includes(kw) ||
              (e.summary ?? "").toLowerCase().includes(kw) ||
              (e.description ?? "").toLowerCase().includes(kw) ||
              (e.operationId ?? "").toLowerCase().includes(kw)
            );
          });

          lines.push(`## Endpoints (${matches.length} matches)`);
          lines.push(``);
          for (const e of matches.slice(0, 30)) {
            lines.push(
              `- **${e.method}** \`${e.path}\`${e.summary ? ` — ${e.summary}` : ""}`
            );
            if (!state.remote) lines.push(`  ${state.file(e.cacheFile)}`);
          }
          if (matches.length > 30) {
            lines.push(`  *(${matches.length - 30} more matches...)*`);
          }
          if (matches.length === 0) {
            lines.push(`  (no matching endpoints)`);
          }
          lines.push(``);
        }

        // Search schemas
        if (scope === "all" || scope === "schemas") {
          const index = state.read<CacheSchemaEntry[]>("schemas-index.json");
          const matches = index.filter((e) => {
            return (
              e.name.toLowerCase().includes(kw) ||
              (e.description ?? "").toLowerCase().includes(kw)
            );
          });

          lines.push(`## Schemas (${matches.length} matches)`);
          lines.push(``);
          for (const e of matches.slice(0, 20)) {
            lines.push(`- **${e.name}** (\`${e.type ?? "object"}\`, ${e.propertyCount} props)`);
            if (!state.remote) lines.push(`  ${state.file(e.cacheFile)}`);
          }
          if (matches.length > 20) {
            lines.push(`  *(${matches.length - 20} more matches...)*`);
          }
          if (matches.length === 0) {
            lines.push(`  (no matching schemas)`);
          }
          lines.push(``);
        }

        return {
          content: [{ type: "text" as const, text: truncateIfNeeded(lines.join("\n")) }],
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: handleError(error) }],
        };
      }
    }
  );

  // --------------------------------------------------------
  // 10. swagger_call_api
  // --------------------------------------------------------
  const CallApiSchema = z
    .object({
      path: z.string().min(1).describe("API endpoint path (e.g. /users/{id})"),
      method: z
        .string()
        .min(1)
        .describe("HTTP method (GET, POST, PUT, DELETE, etc.)"),
      path_params: z
        .record(z.string(), z.string())
        .optional()
        .describe("Path parameter values (e.g. { id: '123' })"),
      query_params: z
        .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
        .optional()
        .describe("Query parameters"),
      headers: z
        .record(z.string(), z.string())
        .optional()
        .describe("Additional request headers"),
      body: z.unknown().optional().describe("Request body (JSON)"),
      base_url: z
        .string()
        .optional()
        .describe("Override base URL (default from spec or API_BASE_URL env)"),
      confirmation_id: z.string().uuid().optional().describe("One-time ID returned by the preview"),
      confirmed: z
        .boolean()
        .default(false)
        .describe(
          "Set to true to actually execute the request. " +
          "When false (default), shows a preview of the request."
        ),
    })
    .strict();

  registerToolWithMetadata(
    server,
    "swagger_call_api",
    {
      title: "Call API Endpoint",
      description:
        "Execute an actual HTTP request to an API endpoint. Uses a 2-phase confirmation: " +
        "Preview first, then repeat the same request with confirmed=true and its confirmation_id. " +
        "Uses the base URL from the spec, API_BASE_URL env var, or the base_url parameter.",
      inputSchema: CallApiSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      try {
        const { path: operation, method, path_params, query_params, headers, body, base_url,
          confirmed, confirmation_id } = params as z.infer<typeof CallApiSchema>;
        const verb = method.toUpperCase();
        if (!methods.has(verb)) throw new Error("Unsupported HTTP method.");
        if (callMode === "documentation" || (callMode === "readonly" && !readMethods.has(verb))) {
          throw new Error("This API method is disabled by MCP_CALL_MODE.");
        }
        if (state.loading || state.calling) throw new Error("Another operation is in progress for this session.");
        if (state.remote && !state.read<CachePathEntry[]>("paths-index.json").some(
          (entry) => entry.path === operation && entry.method === verb,
        )) {
          throw new Error("API operation is not in the session's loaded spec.");
        }

        checkJsonLimits({ path_params, body, query_params });
        const base = apiBase(state, base_url);
        const target = resolveApiTarget(base.href, operation, path_params);
        const querySize = new URLSearchParams(Object.entries(query_params ?? {}).map(
          ([name, value]) => [name, String(value)],
        )).toString().length;
        if (target.href.length + querySize > 8192) throw new Error("API URL and query exceed 8192 characters.");
        apiTargets?.check(target.href);
        const requestHeaders = {
          "content-type": "application/json",
          accept: "application/json",
          ...targetHeaders(headers, state.remote),
        } as Record<string, string>;
        if (state.auth && state.auth.base === baseScope(base) && withinTarget(target, base)) {
          requestHeaders.authorization = state.auth.token;
        }
        const request = { method: verb, url: target.href, query_params, requestHeaders, body };
        const preview = [
          `Method: ${verb}`,
          `URL: ${baseScope(base)}${operation}`,
          path_params ? `Path parameters: ${JSON.stringify(redactFields(path_params))}` : "",
          query_params ? `Query parameters: ${JSON.stringify(redactFields(query_params))}` : "",
          headers ? `Custom header names: ${Object.keys(headers).join(", ")}` : "",
          requestHeaders.authorization ? "Authorization configured" : "",
          body === undefined ? "" : `Body: ${JSON.stringify(redactFields(body))}`,
        ].filter(Boolean).join("\n");
        const safePreview = redactRequestSecrets(preview, requestHeaders);
        if (safePreview.length > 10_000) throw new Error("Request is too large to preview.");
        if (!confirmed) {
          const id = state.approvals.issue(request);
          return {
            content: [{
              type: "text" as const,
              text: `## API Call Preview\n\n${safePreview}\n\nconfirmation_id: ${id}\nRepeat the request with confirmed: true and this confirmation_id within 60 seconds.`,
            }],
          };
        }
        if (!state.approvals.consume(confirmation_id, request)) {
          throw new Error("Preview this exact request again to get a valid confirmation_id.");
        }

        state.calling = true;
        try {
          const cancellation = AbortSignal.any([state.lifetime.signal, extra.signal]);
          if (!readMethods.has(verb)) {
            if (!server.server.getClientCapabilities()?.elicitation?.form) {
              throw new Error("Write calls require a client that supports MCP form approval.");
            }
            const approval = await server.server.elicitInput({
              mode: "form",
              message: `Approve this API write?\n\n${safePreview}`,
              requestedSchema: { type: "object", properties: {} },
            }, { relatedRequestId: extra.requestId, signal: cancellation, timeout: 60_000 });
            if (approval.action !== "accept") throw new Error("The API write was not approved.");
          }

          const response = await axios.request<string>({
            ...HTTP_LIMITS,
            method: verb,
            url: target.href,
            params: query_params,
            data: body,
            headers: requestHeaders,
            responseType: "text",
            signal: AbortSignal.any([cancellation, AbortSignal.timeout(30_000)]),
            validateStatus: () => true,
          });

          let responseBody = response.data ?? "";
          try {
            const parsed: unknown = JSON.parse(responseBody);
            checkJsonLimits(parsed);
            responseBody = JSON.stringify(redactFields(parsed), null, 2);
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
          }
          responseBody = redactRequestSecrets(responseBody, requestHeaders);
          const text = [
            "## API Response", "",
            `- **Status:** ${response.status}`,
            `- **Operation:** ${verb} ${operation}`,
            "",
            "### Response Body",
            responseBody.slice(0, 10_000),
            responseBody.length > 10_000 ? "(Response truncated.)" : "",
          ].join("\n");
          return { content: [{ type: "text" as const, text }] };
        } finally {
          state.calling = false;
        }
      } catch (error) {
        return {
          isError: true,
          content: [{
            type: "text" as const,
            text: handleError(axios.isAxiosError(error) ? outboundError("Could not call API", error) : error),
          }],
        };
      }
    }
  );

  // ============================================================
  // Tool: swagger_set_auth
  // ============================================================

  const SetAuthSchema = z
    .object({
      token: z
        .string()
        .optional()
        .describe(
          "The full Authorization header value (e.g. 'Bearer xxx', 'Basic xxx'). " +
          "No prefix is added automatically."
        ),
      base_url: z.string().optional().describe("API base to bind the token to (defaults to the selected API base)"),
      clear: z
        .boolean()
        .optional()
        .default(false)
        .describe("Set to true to clear the current auth token."),
    })
    .strict();

  registerToolWithMetadata(
    server,
    "swagger_set_auth",
    {
      title: "Set Auth Token",
      description:
        "Dynamically set or clear the Authorization header used by swagger_call_api. " +
        "The token value is used as-is for the Authorization header (no automatic Bearer prefix). " +
        "Pass clear=true to remove the current token.",
      inputSchema: SetAuthSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params) => {
      try {
        const { token, clear, base_url } = params as z.infer<typeof SetAuthSchema>;
        if (state.calling) throw new Error("Wait for the current API call to finish.");

        if (clear) {
          state.auth = undefined;
          state.approvals.clear();
          return {
            content: [
              { type: "text" as const, text: "Auth token cleared." },
            ],
          };
        }

        if (!token) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: "Please provide a `token` value or set `clear: true`.",
              },
            ],
          };
        }

        targetHeaders({ authorization: token }, state.remote);
        state.auth = { base: baseScope(apiBase(state, base_url)), token };
        state.approvals.clear();
        return {
          content: [
            { type: "text" as const, text: "Auth token updated successfully." },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: handleError(error) }],
        };
      }
    }
  );
}

// ============================================================
// Prompt Definitions
// ============================================================

function registerPrompts(server: McpServer): void {
  server.prompt(
    "swagger_explore_api",
    "Load and explore an API spec: view info, tags, endpoints, and schemas step by step",
    { url: z.string().describe("URL of the Swagger/OpenAPI spec to explore") },
    async ({ url }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              `I want to explore the API at: ${url}`,
              ``,
              `Please follow these steps:`,
              `1. Use swagger_load_spec to load the spec from the URL above.`,
              `2. Use swagger_get_info to show the API overview (title, version, servers, auth).`,
              `3. Use swagger_list_tags to show all tags and their endpoint counts.`,
              `4. Use swagger_list_paths to list all endpoints (paginate if needed).`,
              `5. Use swagger_list_schemas to list all data models.`,
              `6. Provide a brief summary of the API's purpose, main resource groups, and authentication requirements.`,
            ].join("\n"),
          },
        },
      ],
    })
  );

  server.prompt(
    "swagger_find_endpoint",
    "Search for an endpoint by keyword, then show its full details",
    { keyword: z.string().describe("Keyword to search for in endpoints") },
    async ({ keyword }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              `I'm looking for API endpoints related to: "${keyword}"`,
              ``,
              `Please follow these steps:`,
              `1. Use swagger_search with the keyword to find matching endpoints and schemas.`,
              `2. For each matching endpoint, use swagger_get_endpoint to get its summary and cache file path.`,
              `3. Request full output to see parameters, request body, and responses.`,
              `4. If related schemas are found, use swagger_get_schema to show their structure.`,
              `5. Summarize how to use the most relevant endpoint(s), including required parameters and expected responses.`,
            ].join("\n"),
          },
        },
      ],
    })
  );

  server.prompt(
    "swagger_integrate_api",
    "Find the right endpoint for a task and prepare an API call",
    {
      url: z.string().describe("URL of the Swagger/OpenAPI spec"),
      task: z.string().describe("Description of what you want to accomplish"),
    },
    async ({ url, task }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              `I want to accomplish the following task using the API at ${url}:`,
              ``,
              `**Task:** ${task}`,
              ``,
              `Please follow these steps:`,
              `1. Use swagger_load_spec to load the spec (if not already loaded).`,
              `2. Use swagger_search to find endpoints relevant to the task.`,
              `3. Use swagger_get_endpoint to view the most relevant endpoint's details.`,
              `4. Request full output for parameter and response details.`,
              `5. If the endpoint references schemas, use swagger_get_schema to understand the data models.`,
              `6. Use swagger_call_api to preview the request (confirmed=false), then repeat the same request with confirmed=true and the preview confirmation_id when ready.`,
              `7. Show the response and explain the result.`,
            ].join("\n"),
          },
        },
      ],
    })
  );
}

// ============================================================
// Resource Definitions
// ============================================================

function registerResources(server: McpServer, state: SessionState): void {
  server.resource(
    "api-info",
    "swagger://api/info",
    { description: "API basic information including title, version, servers, and security schemes" },
    async () => {
      if (!state.meta) {
        return {
          contents: [
            {
              uri: "swagger://api/info",
              mimeType: "text/plain",
              text: "No API spec loaded. Use swagger_load_spec to load a spec first.",
            },
          ],
        };
      }
      const info = state.read<CacheInfo>("info.json");
      return {
        contents: [
          {
            uri: "swagger://api/info",
            mimeType: "application/json",
            text: resourceJson({ ...info, servers: info.servers.map((server) => ({ ...server, url: visibleServerUrl(server.url) })) }),
          },
        ],
      };
    }
  );

  server.resource(
    "api-endpoints",
    "swagger://api/endpoints",
    { description: "Index of all API endpoints with method, path, summary, and tags" },
    async () => {
      if (!state.meta) {
        return {
          contents: [
            {
              uri: "swagger://api/endpoints",
              mimeType: "text/plain",
              text: "No API spec loaded. Use swagger_load_spec to load a spec first.",
            },
          ],
        };
      }
      const paths = state.read<CachePathEntry[]>("paths-index.json");
      return {
        contents: [
          {
            uri: "swagger://api/endpoints",
            mimeType: "application/json",
            text: resourceJson(paths),
          },
        ],
      };
    }
  );

  server.resource(
    "api-schemas",
    "swagger://api/schemas",
    { description: "Index of all schema/model definitions with name, type, and property count" },
    async () => {
      if (!state.meta) {
        return {
          contents: [
            {
              uri: "swagger://api/schemas",
              mimeType: "text/plain",
              text: "No API spec loaded. Use swagger_load_spec to load a spec first.",
            },
          ],
        };
      }
      const schemas = state.read<CacheSchemaEntry[]>("schemas-index.json");
      return {
        contents: [
          {
            uri: "swagger://api/schemas",
            mimeType: "application/json",
            text: resourceJson(schemas),
          },
        ],
      };
    }
  );
}

// ============================================================
// Transport: Stdio
// ============================================================

async function runStdio(): Promise<void> {
  const state = new SessionState(getCacheDir(), false);
  if (process.env.API_AUTH_TOKEN) {
    const target = process.env.API_AUTH_TARGET || API_BASE_URL;
    if (!target) throw new Error("Set API_AUTH_TARGET or API_BASE_URL when using API_AUTH_TOKEN.");
    const { authorization } = targetHeaders({ authorization: process.env.API_AUTH_TOKEN }, false);
    state.auth = { base: baseScope(apiBase(state, target)), token: authorization };
  }
  await loadStartupSpec(state);
  const server = createServer(state);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("swagger-api-mcp-server running via stdio");
}

// ============================================================
// Transport: HTTP (Streamable)
// ============================================================

async function loadStartupSpec(state: SessionState): Promise<void> {
  if (!SWAGGER_URL) return;
  try {
    await loadAndCache(state, SWAGGER_URL);
    console.error("Startup Swagger/OpenAPI spec loaded.");
  } catch (error) {
    console.error(`Warning: Startup spec load failed: ${handleError(error)}`);
  }
}

async function runHTTP(): Promise<void> {
  const authenticate = createHttpAuthenticator(process.env.MCP_HTTP_CLIENTS);
  const app = express();
  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "swagger-mcp-"));
  const bootstrap = new SessionState(path.join(runtimeRoot, "bootstrap"), true);
  await loadStartupSpec(bootstrap);
  createServer(bootstrap); // Register discovery metadata before the first MCP session.

  const sessions = new Map<string, SessionInfo & {
    principal: string;
    transport: StreamableHTTPServerTransport;
    state: SessionState;
  }>();
  let pending = 0;

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", server: "swagger-api-mcp-server", version: PKG_VERSION });
  });

  app.use((req, res, next) => {
    const principal = authenticate(req.get("authorization"));
    if (!principal) {
      res.set("WWW-Authenticate", 'Bearer realm="swagger-api-mcp-server"');
      res.status(401).json({ error: "A valid bearer token is required." });
      return;
    }
    res.locals.principal = principal;
    next();
  });
  app.use("/mcp", express.json({ limit: "1mb", inflate: false }));

  function expired(session: SessionInfo): boolean {
    return Date.now() - session.lastActivityAt.getTime() > SESSION_TIMEOUT_MS;
  }

  const cleanupInterval = setInterval(() => {
    for (const session of sessions.values()) {
      if (expired(session)) void session.transport.close();
    }
  }, SESSION_CLEANUP_INTERVAL_MS);

  const handleMcp: express.RequestHandler = async (req, res) => {
    const principal = res.locals.principal as string;
    const sessionId = req.get("mcp-session-id");
    if (sessionId !== undefined) {
      const session = sessions.get(sessionId);
      if (!session || session.principal !== principal || expired(session)) {
        res.status(404).json({
          jsonrpc: "2.0", error: { code: -32001, message: "Session not found." }, id: null,
        });
        return;
      }
      session.lastActivityAt = new Date();
      session.requestCount++;
      await session.transport.handleRequest(req, res, req.body);
      return;
    }

    if (req.method !== "POST" || !isInitializeRequest(req.body)) {
      res.status(400).json({
        jsonrpc: "2.0", error: { code: -32000, message: "Initialize a session first." }, id: null,
      });
      return;
    }
    if (sessions.size + pending >= MAX_SESSIONS) {
      res.status(503).json({
        jsonrpc: "2.0", error: { code: -32000, message: "Max sessions reached. Try again later." }, id: null,
      });
      return;
    }

    pending++;
    let reservation = true;
    const state = new SessionState(path.join(runtimeRoot, crypto.randomUUID()), true, bootstrap);
    const server = createServer(state);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      enableJsonResponse: callMode !== "readwrite",
      onsessioninitialized: (id) => {
        sessions.set(id, {
          principal, state, transport, server,
          createdAt: new Date(), lastActivityAt: new Date(), requestCount: 1,
        });
        reservation = false;
        pending--;
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
      state.close();
    };

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } finally {
      if (reservation) {
        pending--;
        await transport.close();
      }
    }
  };

  app.post("/mcp", handleMcp);
  app.get("/mcp", handleMcp);
  app.delete("/mcp", handleMcp);

  app.get("/tools", (_req, res) => {
    const tools = Array.from(toolRegistry.values()).map(toolMetadataToJson);
    res.json({ tools, count: tools.length });
  });

  app.get("/tools/:toolName", (req, res) => {
    const meta = toolRegistry.get(req.params.toolName);
    if (!meta) {
      res.status(404).json({ error: "Tool not found." });
      return;
    }
    res.json(toolMetadataToJson(meta));
  });

  if (ENABLE_SESSION_DEBUG) {
    app.get("/sessions", (_req, res) => {
      const info = Array.from(sessions.values())
        .filter((session) => session.principal === res.locals.principal)
        .map(({ createdAt, lastActivityAt, requestCount }) => ({ createdAt, lastActivityAt, requestCount }));
      res.json({ sessions: info, count: info.length });
    });
  }

  app.use(((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    const status = [400, 413, 415].includes(error.status) ? error.status : 500;
    res.status(status).json({ error: "Could not process the request." });
  }) as express.ErrorRequestHandler);

  const httpServer = app.listen(MCP_PORT, MCP_HOST, () => {
    const address = httpServer.address();
    const port = address && typeof address !== "string" ? address.port : MCP_PORT;
    console.error(`swagger-api-mcp-server running on http://${MCP_HOST}:${port}/mcp`);
  });

  async function shutdown(): Promise<void> {
    clearInterval(cleanupInterval);
    const closed = new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await Promise.all(Array.from(sessions.values(), (session) => session.transport.close()));
    httpServer.closeAllConnections();
    await closed;
    fs.rmSync(runtimeRoot, { recursive: true, force: true });
  }

  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

// ============================================================
// Main Entry Point
// ============================================================

async function main(): Promise<void> {
  if (!["documentation", "readonly", "readwrite"].includes(callMode)) {
    throw new Error("MCP_CALL_MODE must be documentation, readonly, or readwrite.");
  }
  if (remote && [SESSION_TIMEOUT_MS, MAX_SESSIONS, SESSION_CLEANUP_INTERVAL_MS].some(
    (value) => !Number.isSafeInteger(value) || value <= 0,
  )) throw new Error("HTTP session limits must be positive integers.");
  if (TRANSPORT === "http") {
    await runHTTP();
  } else {
    await runStdio();
  }
}

main().catch((error) => {
  console.error("Fatal error:", handleError(error));
  process.exit(1);
});
