import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { safeUrlLabel } from "./policy.js";

import type {
  CacheMeta,
  CacheInfo,
  CacheTag,
  CachePathEntry,
  CacheSchemaEntry,
  CacheEndpointDetail,
} from "./cache-types.js";

import {
  getSpecVersion,
  getSchemas,
  getServers,
  getSecuritySchemes,
  getTags,
  extractOperations,
  extractParameters,
  extractRequestBody,
  extractResponses,
  deepResolve,
  checkJsonLimits,
  createResolveBudget,
} from "./utils.js";

// ============================================================
// Path Helpers
// ============================================================

export function getCacheDir(): string {
  return path.resolve(process.env.CACHE_DIR || ".swagger-cache");
}

/**
 * Include the original operation key in the hash before filesystem sanitization.
 */
export function endpointCacheFileName(method: string, apiPath: string): string {
  const safe = apiPath
    .replace(/^\//, "")
    .replace(/\//g, "__")
    .replace(/[{}]/g, "")
    .replace(/[^a-zA-Z0-9_\-\.]/g, "_");
  const verb = method.toUpperCase();
  return `${verb.replace(/[^A-Z]/g, "_").slice(0, 16)}__${safe.slice(0, 100)}__${digest(verb + " " + apiPath)}.json`;
}

/**
 * Make a schema name filesystem-safe.
 */
export function schemaCacheFileName(name: string): string {
  const safe = name.replace(/[^a-zA-Z0-9_\-\.]/g, "_");
  return `schema_${safe.slice(0, 100)}__${digest(name)}.json`;
}

// ============================================================
// Cache Generation
// ============================================================

export async function generateCache(
  spec: Record<string, unknown>,
  url: string,
  root = getCacheDir()
): Promise<CacheMeta> {
  root = path.resolve(root);
  checkJsonLimits(spec);
  const contentHash = digest(JSON.stringify(spec));
  const generation = digest(JSON.stringify([1, url, contentHash]));
  const cacheDir = path.join(root, "snapshots", generation);
  let meta = readMeta(path.join(cacheDir, "meta.json"));
  if (!meta) {
    fs.mkdirSync(path.dirname(cacheDir), { recursive: true, mode: 0o700 });
    const staging = fs.mkdtempSync(path.join(path.dirname(cacheDir), ".build-"));
    try {
      meta = buildCache(spec, url, contentHash, staging, cacheDir);
      try {
        fs.renameSync(staging, cacheDir);
      } catch (error) {
        // A concurrent writer may have published the same immutable generation.
        const existing = readMeta(path.join(cacheDir, "meta.json"));
        if (!existing || existing.contentHash !== contentHash) throw error;
        meta = existing;
      }
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }
  const pointer = path.join(root, ".meta-" + randomUUID());
  try {
    writeJSON(pointer, { ...meta, cacheDir: path.relative(root, meta.cacheDir) });
    fs.renameSync(pointer, path.join(root, "meta.json"));
  } finally {
    fs.rmSync(pointer, { force: true });
  }
  return meta;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function buildCache(
  spec: Record<string, unknown>,
  url: string,
  contentHash: string,
  cacheDir: string,
  publishedDir: string
): CacheMeta {
  let totalBytes = 0;
  const remainingExpansion = { remaining: 500_000, characters: 32 * 1024 * 1024 };

  function accountExpansion(used: ReturnType<typeof createResolveBudget>): void {
    const initial = createResolveBudget();
    remainingExpansion.remaining -= initial.remaining - used.remaining;
    remainingExpansion.characters -= initial.characters - used.characters;
    if (remainingExpansion.remaining < 0 || remainingExpansion.characters < 0) {
      throw new Error("Spec exceeds the total reference expansion limit.");
    }
  }

  function write(file: string, data: unknown): void {
    checkJsonLimits(data);
    const json = JSON.stringify(data, null, 2);
    totalBytes += Buffer.byteLength(json);
    if (totalBytes > 32 * 1024 * 1024) throw new Error("Generated cache exceeds 32 MiB.");
    fs.writeFileSync(file, json, { mode: 0o600 });
  }
  const endpointsDir = path.join(cacheDir, "endpoints");
  const schemasDir = path.join(cacheDir, "schemas");

  // Create directories
  fs.mkdirSync(endpointsDir, { recursive: true });
  fs.mkdirSync(schemasDir, { recursive: true });

  const version = getSpecVersion(spec);
  const info = (spec["info"] as Record<string, unknown>) ?? {};
  const specFormat = version === "2.0" ? "Swagger 2.0" : `OpenAPI ${spec["openapi"]}`;

  // --- info.json ---
  const servers = getServers(spec);
  const secSchemes = getSecuritySchemes(spec);
  const globalSecurity = spec["security"] as Array<Record<string, string[]>> | undefined;

  const cacheInfo: CacheInfo = {
    title: (info["title"] as string) ?? "N/A",
    version: (info["version"] as string) ?? "N/A",
    description: info["description"] as string | undefined,
    termsOfService: info["termsOfService"] as string | undefined,
    contact: info["contact"] as CacheInfo["contact"],
    license: info["license"] as CacheInfo["license"],
    specFormat,
    specSource: safeUrlLabel(url),
    servers,
    securitySchemes: secSchemes,
    globalSecurity,
  };
  write(path.join(cacheDir, "info.json"), cacheInfo);

  // --- tags.json ---
  const definedTags = getTags(spec);
  const operations = extractOperations(spec);

  const tagCounts = new Map<string, number>();
  for (const op of operations) {
    const tags = (op.operation["tags"] as string[]) ?? ["untagged"];
    for (const tag of tags) {
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
  }

  const allTagNames = new Map<string, string | undefined>();
  for (const t of definedTags) {
    allTagNames.set(t.name, t.description);
  }
  for (const tag of tagCounts.keys()) {
    if (!allTagNames.has(tag)) {
      allTagNames.set(tag, undefined);
    }
  }

  const cacheTags: CacheTag[] = [];
  for (const [name, desc] of allTagNames) {
    cacheTags.push({
      name,
      description: desc,
      endpointCount: tagCounts.get(name) ?? 0,
    });
  }
  write(path.join(cacheDir, "tags.json"), cacheTags);

  // --- endpoints + paths-index.json ---
  const pathsIndex: CachePathEntry[] = [];

  for (const op of operations) {
    const fileName = endpointCacheFileName(op.method, op.path);
    const relativePath = `endpoints/${fileName}`;

    const operation = op.operation;
    const budget = createResolveBudget();
    const parameters = extractParameters(spec, op.path, operation, budget);
    const requestBody = extractRequestBody(spec, operation, budget);
    const responses = extractResponses(spec, operation, budget);
    accountExpansion(budget);

    const detail: CacheEndpointDetail = {
      method: op.method,
      path: op.path,
      summary: operation["summary"] as string | undefined,
      description: operation["description"] as string | undefined,
      operationId: operation["operationId"] as string | undefined,
      tags: (operation["tags"] as string[]) ?? [],
      deprecated: operation["deprecated"] as boolean | undefined,
      parameters,
      requestBody,
      responses,
      security: operation["security"] as Array<Record<string, string[]>> | undefined,
    };
    write(path.join(endpointsDir, fileName), detail);

    pathsIndex.push({
      method: op.method,
      path: op.path,
      summary: operation["summary"] as string | undefined,
      description: operation["description"] as string | undefined,
      tags: (operation["tags"] as string[]) ?? [],
      operationId: operation["operationId"] as string | undefined,
      deprecated: operation["deprecated"] as boolean | undefined,
      cacheFile: relativePath,
    });
  }
  write(path.join(cacheDir, "paths-index.json"), pathsIndex);

  // --- schemas + schemas-index.json ---
  const schemas = getSchemas(spec);
  const schemasIndex: CacheSchemaEntry[] = [];

  for (const [name, schema] of Object.entries(schemas)) {
    const fileName = schemaCacheFileName(name);
    const relativePath = `schemas/${fileName}`;
    const budget = createResolveBudget();
    const resolved = deepResolve(spec, schema, budget) as Record<string, unknown>;
    accountExpansion(budget);

    write(path.join(schemasDir, fileName), resolved);

    const s = schema as Record<string, unknown>;
    schemasIndex.push({
      name,
      type: s["type"] as string | undefined,
      description: s["description"] as string | undefined,
      propertyCount: Object.keys(
        (s["properties"] as Record<string, unknown>) ?? {}
      ).length,
      cacheFile: relativePath,
    });
  }
  write(path.join(cacheDir, "schemas-index.json"), schemasIndex);

  // --- meta.json ---
  const meta: CacheMeta = {
    specUrl: safeUrlLabel(url),
    refreshRequiresUrl: safeUrlLabel(url) !== url,
    contentHash,
    specTitle: (info["title"] as string) ?? "N/A",
    specVersion: (info["version"] as string) ?? "N/A",
    specFormat,
    endpointCount: pathsIndex.length,
    schemaCount: schemasIndex.length,
    tagCount: cacheTags.length,
    cachedAt: new Date().toISOString(),
    cacheDir: publishedDir,
  };
  write(path.join(cacheDir, "meta.json"), meta);

  return meta;
}

// ============================================================
// Cache Reading
// ============================================================

export function cacheExists(): boolean {
  return getCacheMeta() !== null;
}

function readMeta(file: string): CacheMeta | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8")) as CacheMeta;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function getCacheMeta(root = getCacheDir()): CacheMeta | null {
  const meta = readMeta(path.join(root, "meta.json"));
  if (!meta) return null;
  if (!meta.contentHash) return { ...meta, cacheDir: path.resolve(root) };
  return { ...meta, cacheDir: path.resolve(root, meta.cacheDir) };
}

export function readCacheJSON<T>(relativePath: string, snapshot?: string): T {
  return JSON.parse(fs.readFileSync(getCacheFilePath(relativePath, snapshot), "utf-8")) as T;
}

export function getCacheFilePath(relativePath: string, snapshot?: string): string {
  const root = getCacheDir();
  const directory = snapshot ?? getCacheMeta(root)?.cacheDir ?? root;
  const filePath = path.resolve(directory, relativePath);
  const relative = path.relative(directory, filePath);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw new Error("Invalid cache file path.");
  }
  return filePath;
}

/**
 * Ensure cache is available. Returns the CacheMeta or throws.
 */
export function ensureCacheLoaded(): CacheMeta {
  const meta = getCacheMeta();
  if (!meta) {
    throw new Error(
      "No cache available. Use swagger_load_spec to load a spec first, " +
        "or set SWAGGER_URL environment variable."
    );
  }
  return meta;
}

// ============================================================
// Cache Cleanup
// ============================================================

export function clearCache(): void {
  const cacheDir = getCacheDir();
  if (fs.existsSync(cacheDir)) {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
}

// ============================================================
// Internal Helpers
// ============================================================

function writeJSON(filePath: string, data: unknown): void {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), { mode: 0o600 });
}
