import type { Vault } from "obsidian";
import { randomHex, sha256Hex, toArrayBuffer } from "./crypto";
import { normalizePath, PathFilter } from "./ignore";
import type { FileRecord, LocalSyncState, PluginSettings, StatCacheEntry } from "./types";

function parentPath(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

export function archivePath(historyDir: string, timestamp: string, origPath: string): string {
  return normalizePath(`${normalizePath(historyDir)}/${timestamp}/${origPath}`);
}

export function conflictCopyPath(origPath: string, timestamp: string): string {
  const dot = origPath.lastIndexOf(".");
  const end = dot > origPath.lastIndexOf("/") + 1 ? dot : origPath.length;
  return `${origPath.slice(0, end)}.conflict-${timestamp}${origPath.slice(end)}`;
}

export function restoreCopyPath(origPath: string, timestamp: string): string {
  const dot = origPath.lastIndexOf(".");
  const end = dot > origPath.lastIndexOf("/") + 1 ? dot : origPath.length;
  return `${origPath.slice(0, end)}.restored-${timestamp}${origPath.slice(end)}`;
}

export interface LocalHistoryEntry {
  archivePath: string;
  bucket: string;
  originalPath: string;
  size: number;
  mtime: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCacheEntry(value: unknown): value is StatCacheEntry {
  return isRecord(value) && typeof value.size === "number" && Number.isSafeInteger(value.size) && value.size >= 0 &&
    Number.isFinite(value.mtime) && typeof value.hash === "string" && Array.isArray(value.chunks) &&
    value.chunks.every(chunk => typeof chunk === "string");
}

export function isFileRecord(value: unknown): value is FileRecord {
  return isRecord(value) && typeof value.path === "string" && value.path === normalizePath(value.path) &&
    value.path.split("/").every(segment => segment && segment !== "." && segment !== "..") && isCacheEntry(value);
}

function isLocalState(value: unknown): value is LocalSyncState {
  return isRecord(value) && value.version === 1 && typeof value.deviceId === "string" && !!value.deviceId &&
    (value.sourceId === undefined || (typeof value.sourceId === "string" && /^[a-f0-9]{64}$/.test(value.sourceId))) &&
    (value.lastSyncedId === null || typeof value.lastSyncedId === "string") &&
    Array.isArray(value.lastSyncedFiles) && value.lastSyncedFiles.every(isFileRecord) &&
    isRecord(value.statCache) && Object.values(value.statCache).every(isCacheEntry) &&
    (value.chunkSizeBytes === undefined || Number.isSafeInteger(value.chunkSizeBytes)) &&
    (value.deferredRemoteFiles === undefined || (Array.isArray(value.deferredRemoteFiles) &&
      value.deferredRemoteFiles.every(file => isRecord(file) && typeof file.path === "string" && Number.isSafeInteger(file.size))));
}

async function* hashChunks(data: Uint8Array, chunkSizeBytes: number) {
  if (!Number.isSafeInteger(chunkSizeBytes) || chunkSizeBytes <= 0) throw new Error("Chunk size must be a positive integer");
  for (let offset = 0; offset < data.length; offset += chunkSizeBytes) {
    const bytes = data.subarray(offset, offset + chunkSizeBytes);
    yield { hash: await sha256Hex(bytes), bytes };
  }
}

export class VaultIO {
  private readonly adapter: Vault["adapter"];
  private readonly configDir: string;
  private readonly statePath: string;
  private invalidated = new Set<string>();

  invalidate(path: string): void {
    this.invalidated.add(normalizePath(path));
  }

  constructor(vault: Vault) {
    this.adapter = vault.adapter;
    this.configDir = normalizePath(vault.configDir);
    this.statePath = normalizePath(`${this.configDir}/plugins/cas-snapshot-sync/sync-state.json`);
  }

  async loadState(): Promise<LocalSyncState> {
    if (await this.adapter.exists(this.statePath)) {
      const text = await this.adapter.read(this.statePath);
      try {
        const parsed: unknown = JSON.parse(text);
        if (isLocalState(parsed)) return parsed;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
      throw new Error("同步记录损坏，已停止自动合并。请检查或恢复 sync-state.json");
    }
    return { version: 1, deviceId: randomHex(8), lastSyncedId: null, lastSyncedFiles: [], statCache: {} };
  }

  async saveState(state: LocalSyncState, suppress?: (path: string) => void): Promise<void> {
    await this.ensureDirectory(parentPath(this.statePath));
    suppress?.(this.statePath);
    const pending = this.invalidated;
    this.invalidated = new Set();
    for (const path of pending) delete state.statCache[path];
    try {
      await this.adapter.write(this.statePath, JSON.stringify(state));
    } catch (error) {
      for (const path of pending) this.invalidated.add(path);
      throw error;
    }
  }

  async loadPathFilter(settings: PluginSettings): Promise<PathFilter> {
    const text = await this.adapter.exists(".syncignore") ? await this.adapter.read(".syncignore") : "";
    return new PathFilter(settings, text, this.configDir);
  }

  async scanVault(settings: PluginSettings, statCache: Record<string, StatCacheEntry>): Promise<{
    files: FileRecord[];
    skippedLarge: string[];
    nextStatCache: Record<string, StatCacheEntry>;
    filter: PathFilter;
  }> {
    const filter = await this.loadPathFilter(settings);
    const files: FileRecord[] = [];
    const skippedLarge: string[] = [];
    const nextStatCache: Record<string, StatCacheEntry> = {};
    const directories = [""];
    for (const dir of directories) {
      const listing = await this.adapter.list(dir);
      for (const folder of listing.folders) {
        const path = normalizePath(folder);
        if (!filter.shouldIgnore(`${path}/`)) directories.push(path);
      }
      for (const file of listing.files) {
        const path = normalizePath(file);
        if (filter.shouldIgnore(path)) continue;
        const stat = await this.statFile(path);
        if (!stat) continue;
        if (settings.maxFileSizeMB > 0 && stat.size > settings.maxFileSizeMB * 1024 * 1024) {
          skippedLarge.push(path);
          continue;
        }
        const cached = Object.hasOwn(statCache, path) ? statCache[path] : undefined;
        let entry: StatCacheEntry;
        if (!this.invalidated.has(path) && cached && cached.size === stat.size && cached.mtime === stat.mtime) {
          entry = cached;
        } else {
          const data = await this.readFile(path);
          const hash = await sha256Hex(data);
          const chunks: string[] = [];
          for await (const chunk of hashChunks(data, settings.chunkSizeBytes)) chunks.push(chunk.hash);
          entry = { ...stat, hash, chunks };
        }
        nextStatCache[path] = entry;
        files.push({ path, ...entry });
      }
    }
    files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    skippedLarge.sort();
    return { files, skippedLarge, nextStatCache, filter };
  }

  async readFile(path: string): Promise<Uint8Array> {
    return new Uint8Array(await this.adapter.readBinary(path));
  }

  async readFileChunkMap(path: string, chunkSizeBytes: number): Promise<Map<string, Uint8Array>> {
    const chunks = new Map<string, Uint8Array>();
    for await (const { hash, bytes } of hashChunks(await this.readFile(path), chunkSizeBytes)) chunks.set(hash, bytes);
    return chunks;
  }

  private async ensureDirectory(path: string): Promise<void> {
    if (!path || await this.adapter.exists(path)) return;
    await this.ensureDirectory(parentPath(path));
    await this.adapter.mkdir(path);
  }

  async prepareDownloadFolder(): Promise<string> {
    const dir = parentPath(this.statePath) + "/downloads";
    await this.ensureDirectory(dir);
    return dir;
  }

  async removeTemporaryFile(path: string): Promise<void> {
    this.invalidated.delete(path);
    if (await this.adapter.exists(path)) await this.adapter.remove(path);
  }

  async verifyLocal(path: string, expected: FileRecord | undefined): Promise<Uint8Array | undefined> {
    if (!await this.exists(path)) {
      if (!expected) return;
    } else if (expected) {
      const data = await this.readFile(path);
      if (data.length === expected.size && await sha256Hex(data) === expected.hash) return data;
    }
    throw new Error(`本地文件在同步期间发生变化，请重新同步：${path}`);
  }

  async writeFile(path: string, data: Uint8Array): Promise<void> {
    await this.ensureDirectory(parentPath(path));
    this.invalidate(path);
    await this.adapter.writeBinary(path, toArrayBuffer(data));
  }

  async deleteFile(path: string, suppress?: (path: string) => void): Promise<void> {
    if (await this.adapter.exists(path)) await this.adapter.remove(path);
    for (let dir = parentPath(path); dir && dir !== this.configDir; dir = parentPath(dir)) {
      try {
        const listing = await this.adapter.list(dir);
        if (listing.files.length || listing.folders.length) break;
        suppress?.(dir);
        await this.adapter.rmdir(dir, false);
      } catch {
        break;
      }
    }
  }

  async archiveFile(historyDir: string, timestamp: string, origPath: string, data: Uint8Array): Promise<string> {
    const path = archivePath(historyDir, timestamp, origPath);
    await this.writeFile(path, data);
    return path;
  }

  async writeConflictCopy(origPath: string, timestamp: string, data: Uint8Array): Promise<string> {
    const path = conflictCopyPath(origPath, timestamp);
    await this.writeFile(path, data);
    return path;
  }

  async statFile(path: string): Promise<{ size: number; mtime: number } | null> {
    const stat = await this.adapter.stat(path);
    return stat?.type === "file" ? { size: stat.size, mtime: stat.mtime } : null;
  }

  async exists(path: string): Promise<boolean> {
    return this.adapter.exists(path);
  }

  async listLocalHistory(historyDir: string): Promise<LocalHistoryEntry[]> {
    const root = normalizePath(historyDir);
    if (!root || !await this.adapter.exists(root)) return [];
    const entries: LocalHistoryEntry[] = [];
    const directories = [root];
    const prefix = `${root}/`;
    for (const dir of directories) {
      let listing: { files: string[]; folders: string[] };
      try {
        listing = await this.adapter.list(dir);
      } catch {
        continue;
      }
      for (const folder of listing.folders) directories.push(normalizePath(folder));
      for (const file of listing.files) {
        const fullPath = normalizePath(file);
        if (!fullPath.startsWith(prefix)) continue;
        const rel = fullPath.slice(prefix.length);
        const slash = rel.indexOf("/");
        if (slash <= 0 || slash >= rel.length - 1) continue;
        const bucket = rel.slice(0, slash);
        const originalPath = rel.slice(slash + 1);
        const stat = await this.statFile(fullPath);
        if (!stat) continue;
        entries.push({ archivePath: fullPath, bucket, originalPath, size: stat.size, mtime: stat.mtime });
      }
    }
    entries.sort((a, b) => b.mtime - a.mtime || b.bucket.localeCompare(a.bucket) || a.originalPath.localeCompare(b.originalPath));
    return entries;
  }

  async contentHash(path: string): Promise<string | null> {
    return await this.exists(path) ? sha256Hex(await this.readFile(path)) : null;
  }

  async restoreBytesToVault(
    origPath: string,
    bytes: Uint8Array,
    mode: "overwrite" | "copy",
    historyDir: string,
    timestamp: string,
    onLocalWrite?: (path: string) => void,
    expectedHash?: string | null,
  ): Promise<{ restoredPath: string; backupPath?: string }> {
    const target = mode === "copy" ? restoreCopyPath(origPath, timestamp) : normalizePath(origPath);
    let backupPath: string | undefined;
    const previous = expectedHash === undefined && mode === "overwrite" ? await this.contentHash(target) : expectedHash;
    if (previous && mode === "overwrite") {
      const current = await this.readFile(target);
      if (await sha256Hex(current) !== previous) throw new Error("恢复期间目标文件发生变化，请重新核对");
      const backupTarget = archivePath(historyDir, `restore-${timestamp}`, target);
      onLocalWrite?.(backupTarget);
      backupPath = await this.archiveFile(historyDir, `restore-${timestamp}`, target, current);
    }
    if (await this.contentHash(target) !== (previous ?? null)) {
      throw new Error("恢复期间目标文件发生变化或副本已存在，请重新核对");
    }
    onLocalWrite?.(target);
    await this.writeFile(target, bytes);
    return { restoredPath: target, backupPath };
  }
}
