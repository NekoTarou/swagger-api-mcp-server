import fs from "node:fs";
import path from "node:path";
import {
  getCacheFilePath, getCacheMeta, readCacheJSON,
} from "./cache.js";
import type { CacheMeta } from "./cache-types.js";
import { CallApproval } from "./policy.js";

export class SessionState {
  readonly lifetime = new AbortController();
  readonly approvals = new CallApproval();
  meta: CacheMeta | null;
  sourceUrl: string;
  specHeaders?: Record<string, string>;
  auth?: { base: string; token: string };
  loading = false;
  calling = false;

  constructor(readonly root: string, readonly remote: boolean, bootstrap?: SessionState) {
    this.meta = bootstrap?.meta ?? (remote ? null : getCacheMeta(root));
    this.sourceUrl = bootstrap?.sourceUrl ?? (this.meta?.refreshRequiresUrl ? "" : this.meta?.specUrl ?? "");
  }

  requireCache(): CacheMeta {
    if (!this.meta) throw new Error("No cache available. Use swagger_load_spec to load a spec first.");
    return this.meta;
  }

  file(relativePath: string): string {
    return getCacheFilePath(relativePath, this.requireCache().cacheDir);
  }

  read<T>(relativePath: string): T {
    return readCacheJSON<T>(relativePath, this.requireCache().cacheDir);
  }

  publish(meta: CacheMeta, sourceUrl: string, headers?: Record<string, string>): void {
    const previous = this.meta?.cacheDir;
    this.meta = meta;
    this.sourceUrl = sourceUrl;
    this.specHeaders = headers;
    this.approvals.clear();
    // HTTP clients never receive paths into session-private snapshots.
    if (this.remote && previous && previous !== meta.cacheDir &&
        path.dirname(previous) === path.join(this.root, "snapshots")) {
      fs.rmSync(previous, { recursive: true, force: true });
    }
  }

  close(): void {
    this.lifetime.abort();
    this.approvals.clear();
    this.auth = undefined;
    this.specHeaders = undefined;
    if (this.remote) fs.rmSync(this.root, { recursive: true, force: true });
  }
}
