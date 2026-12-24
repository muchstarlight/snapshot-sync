import {
  CloudConditionalUnsupportedError, CloudNotFoundError, CloudPreconditionError, type CloudBackend,
} from "./backend/interface";
import { S3Backend } from "./backend/s3";
import { WebDavBackend } from "./backend/webdav";
import {
  createKeyVerifyToken, CryptoKeyMismatchError, deriveAesKey, packBlob, sha256Hex, unpackBlob, verifyKeyToken,
} from "./crypto";
import { CloudLockManager, CloudSyncChangedError } from "./lock";
import { previewDirection, sourceChanged, sourceIdentity, type Direction, type SourcePreview } from "./sync-source";
import { computeMergePlan, equalContent, needsSafetyConfirmation } from "./merge";
import type { FileRecord, LocalSyncState, MergePlan, PluginSettings, SnapshotIndex, SyncResult } from "./types";
import { archivePath, conflictCopyPath, isFileRecord, type VaultIO } from "./vault-io";

export const REF_LATEST = "refs/latest";
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const hashPattern = /^[a-f0-9]{64}$/;

export function indexKey(id: string): string {
  return `indexes/${id}`;
}

export function chunkKey(hash: string): string {
  return `objects/${hash.slice(0, 2)}/${hash.slice(2)}`;
}

export function createBackend(settings: PluginSettings): CloudBackend {
  return settings.backend === "s3" ? new S3Backend(settings.s3) : new WebDavBackend(settings.webdav);
}

export interface SyncHooks {
  onProgress?: (message: string) => void;
  fullCheck?: boolean;
  onSelectDirection?: (preview: SourcePreview) => Promise<Direction | null>;
  isCurrent?: () => boolean;
  onConfirm?: (plan: MergePlan, reasons: string[]) => Promise<boolean>;
  onLocalWrite?: (path: string) => void;
}

export interface SnapshotSummary {
  id: string;
  parentId: string | null;
  createdAt: number;
  deviceId: string;
  fileCount: number;
  isLatest: boolean;
  files: FileRecord[];
}

export class SyncCancelledError extends Error {
  constructor() {
    super("已取消同步");
    this.name = "SyncCancelledError";
  }
}

interface RemoteRef {
  remoteId: string | null;
  etag?: string;
  existed: boolean;
}

type VaultScan = Awaited<ReturnType<VaultIO["scanVault"]>>;

async function runPool<T>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  const workerCount = Math.min(items.length, Number.isFinite(concurrency) ? Math.max(1, Math.floor(concurrency)) : 1);
  let cursor = 0;
  let failed = false;
  const workers = await Promise.allSettled(Array.from({ length: workerCount }, async () => {
    while (!failed && cursor < items.length) {
      const item = items[cursor++];
      try {
        await fn(item);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }));
  const failure = workers.find(worker => worker.status === "rejected");
  if (failure) throw failure.reason;
}

function sameSet(a: string[], b: string[]): boolean {
  const paths = new Set(b);
  return a.length === b.length && a.every(path => paths.has(path));
}

function sameFiles(a: FileRecord[], b: FileRecord[], compareMtime = false): boolean {
  if (a.length !== b.length) return false;
  const byPath = new Map(b.map(file => [file.path, file]));
  return a.every(file => {
    const other = byPath.get(file.path);
    return equalContent(file, other) && (!compareMtime || file.mtime === other?.mtime);
  });
}

function unchanged(snapshotId: string | null, skippedLarge: string[]): SyncResult {
  return { changed: false, uploaded: 0, downloaded: 0, deletedLocal: 0, deletedRemote: 0, conflicts: [], skippedLarge, snapshotId };
}

function formatTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export class SyncEngine {
  constructor(
    private readonly settings: PluginSettings,
    private readonly vaultIO: VaultIO,
    private readonly backend: CloudBackend = createBackend(settings),
  ) {}

  private async readRef(): Promise<RemoteRef> {
    try {
      const { data, etag } = await this.backend.getObject(REF_LATEST);
      const remoteId = decoder.decode(data).trim();
      if (!hashPattern.test(remoteId)) throw new Error("云端快照指针 refs/latest 格式无效");
      return { remoteId, etag, existed: true };
    } catch (error) {
      if (error instanceof CloudNotFoundError) return { remoteId: null, existed: false };
      throw error;
    }
  }

  private async readIndex(path: string, key: CryptoKey | null): Promise<SnapshotIndex> {
    const { data } = await this.backend.getObject(path);
    let plain: Uint8Array;
    try {
      plain = await unpackBlob(data, key);
    } catch (error) {
      if (error instanceof CryptoKeyMismatchError) throw new Error("加密口令与云端仓库不匹配，请检查口令是否正确");
      throw error;
    }
    const parsed: unknown = JSON.parse(decoder.decode(plain));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`云端快照索引格式无效：${path}`);
    }
    const candidate = parsed as Record<string, unknown>;
    if (candidate.version !== 1 || typeof candidate.id !== "string" || !hashPattern.test(candidate.id) ||
      indexKey(candidate.id) !== path || typeof candidate.createdAt !== "number" || !Number.isFinite(candidate.createdAt) ||
      (candidate.parentId !== null && typeof candidate.parentId !== "string") ||
      typeof candidate.deviceId !== "string" || typeof candidate.keyVerify !== "string" ||
      !Array.isArray(candidate.files) ||
      !candidate.files.every(file => isFileRecord(file) && hashPattern.test(file.hash) &&
        file.chunks.every(hash => hashPattern.test(hash)))) {
      throw new Error(`云端快照索引格式无效：${path}`);
    }
    const files = candidate.files as FileRecord[];
    if (new Set(files.map(file => file.path)).size !== files.length) {
      throw new Error(`云端快照索引格式无效：${path}`);
    }
    const index: SnapshotIndex = {
      version: 1,
      id: candidate.id,
      parentId: candidate.parentId,
      createdAt: candidate.createdAt,
      deviceId: candidate.deviceId,
      keyVerify: candidate.keyVerify,
      files,
    };
    if (!await verifyKeyToken(key, index.keyVerify)) {
      throw new Error(key ? "加密口令与云端仓库不匹配，请检查口令是否正确" : "云端仓库加密校验失败，请检查「启用端到端加密」设置");
    }
    return index;
  }

  private async deriveKey(): Promise<CryptoKey | null> {
    if (!this.settings.enableEncryption) return null;
    if (!this.settings.passphrase.trim()) throw new Error("已启用端到端加密，请先在设置中填写加密口令后再同步");
    return deriveAesKey(this.settings.passphrase);
  }

  async preflight(): Promise<{ remoteId: string | null; hasRemoteChanges: boolean }> {
    const [state, { remoteId }] = await Promise.all([this.vaultIO.loadState(), this.readRef()]);
    const changed = sourceChanged(state, await sourceIdentity(this.settings), remoteId);
    return { remoteId, hasRemoteChanges: changed || remoteId !== state.lastSyncedId };
  }

  private excludedPaths(scan: VaultScan, records: Pick<FileRecord, "path" | "size">[]): Set<string> {
    const excluded = new Set(scan.skippedLarge);
    const limit = this.settings.maxFileSizeMB * 1024 * 1024;
    const localPaths = new Set(scan.files.map(file => file.path));
    for (const { path, size } of records) {
      if (scan.filter.shouldSkipPath(path) || (limit > 0 && size > limit && !localPaths.has(path))) excluded.add(path);
    }
    return excluded;
  }

  async sync(hooks: SyncHooks = {}): Promise<SyncResult> {
    const key = await this.deriveKey();
    const previous = await this.vaultIO.loadState();
    const sourceId = await sourceIdentity(this.settings);
    const latest = await this.readRef();
    const switching = sourceChanged(previous, sourceId, latest.remoteId);
    const state: LocalSyncState = switching
      ? { version: 1, sourceId, deviceId: previous.deviceId, lastSyncedId: null, lastSyncedFiles: [], statCache: {} }
      : { ...previous, sourceId };
    const fullCheck = hooks.fullCheck || switching;
    const cache = !fullCheck && state.chunkSizeBytes === this.settings.chunkSizeBytes ? state.statCache : {};
    hooks.onProgress?.(fullCheck ? "正在完整校验本地文件" : "正在扫描本地库");
    let scan = await this.vaultIO.scanVault(this.settings, cache);
    let direction: Direction | undefined;
    if (switching && latest.remoteId) {
      if (!hooks.onSelectDirection) throw new Error("同步来源已变化，请手动点击「立即同步」选择方向");
      const snapshot = await this.readIndex(indexKey(latest.remoteId), key);
      const excluded = this.excludedPaths(scan, snapshot.files);
      const included = (file: FileRecord) => !excluded.has(file.path);
      const local = scan.files.filter(included);
      const remote = snapshot.files.filter(included);
      const choice = await hooks.onSelectDirection({
        upload: previewDirection("upload", local, remote),
        download: previewDirection("download", local, remote),
      });
      if (!choice) throw new SyncCancelledError();
      direction = choice;
      this.assertCurrent(hooks);
    }
    const base = state.lastSyncedFiles;
    const deferred = state.deferredRemoteFiles ?? [];
    const knownFiles = new Map([...base, ...deferred].map(file => [file.path, file]));
    const initiallyExcluded = this.excludedPaths(scan, [...knownFiles.values()]);
    if (!switching && latest.remoteId === state.lastSyncedId && deferred.every(file => initiallyExcluded.has(file.path)) &&
      sameFiles(scan.files.filter(file => !initiallyExcluded.has(file.path)), base.filter(file => !initiallyExcluded.has(file.path)))) {
      if (previous.sourceId !== sourceId || state.chunkSizeBytes !== this.settings.chunkSizeBytes || JSON.stringify(state.statCache) !== JSON.stringify(scan.nextStatCache)) {
        await this.saveState(state, latest.remoteId, base, scan, hooks);
      }
      return unchanged(latest.remoteId, scan.skippedLarge);
    }

    const lock = new CloudLockManager(this.backend);
    await lock.acquire(state.deviceId);
    try {
      const ref = await this.readRef();
      if (ref.remoteId !== latest.remoteId && (switching || !previous.sourceId)) {
        throw new Error("云端快照已变化，请重新同步并核对");
      }
      if (direction) {
        const fresh = await this.vaultIO.scanVault(this.settings, {});
        if (!sameFiles(scan.files, fresh.files, true) || !sameSet(scan.skippedLarge, fresh.skippedLarge)) {
          throw new Error("预览期间本地文件已变化，请重新确认同步方向");
        }
        scan = fresh;
      }
      const remoteIndex = ref.remoteId ? await this.readIndex(indexKey(ref.remoteId), key) : null;
      const remote = remoteIndex?.files ?? [];
      const byPath = new Map([...base, ...remote].map(file => [file.path, file]));
      const referenceFiles = [...byPath.values()];
      const knownChunks = new Set(remote.flatMap(file => file.chunks));
      const downloaded = new Map<string, Uint8Array>();
      let excluded = this.excludedPaths(scan, referenceFiles);
      let plan!: MergePlan;
      let confirmedSignature = "";

      for (let pass = 0; ; pass++) {
        const included = (file: FileRecord) => !excluded.has(file.path);
        plan = direction ? previewDirection(direction, scan.files.filter(included), remote.filter(included)) : computeMergePlan({
          baseFiles: base.filter(included), localFiles: scan.files.filter(included), remoteFiles: remote.filter(included),
          remoteInitialized: remoteIndex !== null, deleteConfirmThreshold: this.settings.confirmDeleteThreshold,
        });
        plan.finalFiles.push(...remote.filter(file => excluded.has(file.path)));
        plan.finalFiles.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
        this.assertCurrent(hooks);
        for (const path of plan.deleteRemotePaths) await this.vaultIO.verifyLocal(path, undefined);
        if (!plan.localChanged && !plan.remoteChanged && !plan.isFirstDualNonEmpty) {
          await this.saveMergedState(state, ref.remoteId, plan, excluded, scan, hooks);
          return unchanged(ref.remoteId, scan.skippedLarge);
        }

        const confirmation = needsSafetyConfirmation(plan, this.settings.confirmDeleteThreshold);
        if (!direction && confirmation.needed) {
          const signature = JSON.stringify([confirmation.reasons, plan.deleteLocalPaths, plan.deleteRemotePaths]);
          if (signature !== confirmedSignature) {
            if (!hooks.onConfirm) throw new Error(confirmation.reasons.join(" ") + " 需要人工确认才能继续。");
            if (!await hooks.onConfirm(plan, confirmation.reasons)) throw new SyncCancelledError();
            confirmedSignature = signature;
          }
        }
        hooks.onProgress?.("正在上传分块");
        await this.uploadChunks(plan.uploadFiles, knownChunks, key);
        hooks.onProgress?.("正在下载分块");
        await this.downloadChunks(plan, downloaded, key);
        await lock.verify();
        hooks.onProgress?.("正在复核本地改动");
        const checked = await this.vaultIO.scanVault(this.settings, fullCheck ? {} : scan.nextStatCache);
        const checkedExcluded = this.excludedPaths(checked, referenceFiles);
        const stable = sameFiles(scan.files, checked.files, true) &&
          excluded.size === checkedExcluded.size && [...excluded].every(path => checkedExcluded.has(path));
        scan = checked;
        excluded = checkedExcluded;
        if (stable) break;
        if (direction) throw new Error("预览期间本地文件已变化，请重新确认同步方向");
        if (pass >= 3) throw new Error("同步期间本地文件持续变动，请暂停编辑后重试");
      }
      if (plan.uploadFiles.some(file => file.chunks.some(hash => !knownChunks.has(hash)))) {
        throw new Error("读取分块期间本地文件发生了变化，请重试同步");
      }

      hooks.onProgress?.("正在写入本地变更");
      this.assertCurrent(hooks);
      if ((await this.readRef()).remoteId !== ref.remoteId) throw new CloudSyncChangedError();
      await this.applyLocalChanges(plan, downloaded, hooks, scan.files, direction === "download");
      let snapshotId = ref.remoteId;
      if (plan.remoteChanged || !snapshotId) {
        hooks.onProgress?.("正在发布云端快照");
        const index: SnapshotIndex = {
          version: 1, id: "", parentId: snapshotId, createdAt: Date.now(), deviceId: state.deviceId,
          keyVerify: await createKeyVerifyToken(key), files: plan.finalFiles,
        };
        index.id = await sha256Hex(encoder.encode(JSON.stringify(index)));
        await this.backend.putObject(indexKey(index.id), await packBlob(encoder.encode(JSON.stringify(index)), key));
        this.assertCurrent(hooks);
        for (const path of plan.deleteRemotePaths) await this.vaultIO.verifyLocal(path, undefined);
        await this.publishRef(index.id, ref, lock);
        snapshotId = index.id;
      }
      // Never associate a freshly observed mtime with unverified downloaded bytes.
      for (const file of plan.downloadFiles) delete scan.nextStatCache[file.path];
      for (const path of plan.deleteLocalPaths) delete scan.nextStatCache[path];
      await this.saveMergedState(state, snapshotId, plan, excluded, scan, hooks);
      return {
        changed: plan.localChanged || plan.remoteChanged,
        uploaded: plan.uploadFiles.length, downloaded: plan.downloadFiles.length,
        deletedLocal: plan.deleteLocalPaths.length, deletedRemote: plan.deleteRemotePaths.length,
        conflicts: plan.conflicts, skippedLarge: scan.skippedLarge, snapshotId,
      };
    } finally {
      await lock.release();
    }
  }

  private assertCurrent(hooks: SyncHooks): void {
    if (hooks.isCurrent && !hooks.isCurrent()) throw new Error("同步设置已变化，请重新同步");
  }

  private saveMergedState(state: LocalSyncState, id: string | null, plan: MergePlan, excluded: Set<string>, scan: VaultScan, hooks: SyncHooks) {
    // Leave skipped paths at their last synchronized version until they are eligible again.
    const files = [
      ...plan.finalFiles.filter(file => !excluded.has(file.path)),
      ...state.lastSyncedFiles.filter(file => excluded.has(file.path)),
    ];
    const deferredRemoteFiles = plan.finalFiles.filter(file => excluded.has(file.path)).map(({ path, size }) => ({ path, size }));
    return this.saveState({ ...state, deferredRemoteFiles }, id, files, scan, hooks);
  }

  private saveState(state: LocalSyncState, lastSyncedId: string | null, lastSyncedFiles: FileRecord[], scan: VaultScan, hooks: SyncHooks) {
    return this.vaultIO.saveState({
      ...state, lastSyncedId, lastSyncedFiles, statCache: scan.nextStatCache, chunkSizeBytes: this.settings.chunkSizeBytes,
    }, hooks.onLocalWrite);
  }

  private async uploadChunks(files: FileRecord[], known: Set<string>, key: CryptoKey | null): Promise<void> {
    const inFlight = new Set<string>();
    await runPool(files, this.settings.concurrency, async file => {
      if (file.chunks.every(hash => known.has(hash) || inFlight.has(hash))) return;
      let chunks: Map<string, Uint8Array>;
      try {
        chunks = await this.vaultIO.readFileChunkMap(file.path, this.settings.chunkSizeBytes);
      } catch (error) {
        const stat = await this.vaultIO.statFile(file.path);
        if (!stat || stat.size !== file.size || stat.mtime !== file.mtime) return;
        throw error;
      }
      for (const hash of new Set(file.chunks)) {
        const bytes = chunks.get(hash);
        if (!bytes || known.has(hash) || inFlight.has(hash)) continue;
        inFlight.add(hash);
        try {
          await this.backend.putObject(chunkKey(hash), await packBlob(bytes, key));
          known.add(hash);
        } finally {
          inFlight.delete(hash);
        }
      }
    });
  }

  private async downloadChunks(plan: MergePlan, downloaded: Map<string, Uint8Array>, key: CryptoKey | null): Promise<void> {
    const files = [...plan.downloadFiles];
    for (const { archivedSide, remote } of plan.conflicts) {
      if (archivedSide && archivedSide === remote) files.push(archivedSide);
    }
    const hashes = new Set(files.flatMap(file => file.chunks));
    for (const hash of downloaded.keys()) if (!hashes.has(hash)) downloaded.delete(hash);
    await runPool([...hashes].filter(hash => !downloaded.has(hash)), this.settings.concurrency, async hash => {
      const { data } = await this.backend.getObject(chunkKey(hash));
      const bytes = await unpackBlob(data, key);
      if (await sha256Hex(bytes) !== hash) throw new Error(`云端分块哈希校验失败：${hash}`);
      downloaded.set(hash, bytes);
    });
  }

  private async assemble(file: FileRecord, chunks: Map<string, Uint8Array>): Promise<Uint8Array> {
    const data = new Uint8Array(file.size);
    let offset = 0;
    for (const hash of file.chunks) {
      const chunk = chunks.get(hash);
      if (!chunk || offset + chunk.length > data.length) throw new Error(`快照分块缺失或损坏：${file.path}`);
      data.set(chunk, offset);
      offset += chunk.length;
    }
    if (offset !== data.length || await sha256Hex(data) !== file.hash) throw new Error(`文件完整性校验失败：${file.path}`);
    return data;
  }

  private async applyLocalChanges(
    plan: MergePlan, chunks: Map<string, Uint8Array>, hooks: SyncHooks, localFiles: FileRecord[], backup: boolean,
  ): Promise<void> {
    const before = new Map(localFiles.map(file => [file.path, file]));
    const timestamp = formatTimestamp(new Date());
    const guard = async (path: string) => {
      const bytes = await this.vaultIO.verifyLocal(path, before.get(path));
      if (backup && bytes) {
        await this.vaultIO.archiveFile(this.settings.historyDir, "switch-" + timestamp, path, bytes);
        await this.vaultIO.verifyLocal(path, before.get(path));
      }
      this.assertCurrent(hooks);
      hooks.onLocalWrite?.(path);
    };
    for (const { path, archivedSide, local } of plan.conflicts) {
      if (!archivedSide) continue;
      const bytes = archivedSide === local ? (await this.vaultIO.verifyLocal(path, local))! : await this.assemble(archivedSide, chunks);
      hooks.onLocalWrite?.(archivePath(this.settings.historyDir, timestamp, path));
      await this.vaultIO.archiveFile(this.settings.historyDir, timestamp, path, bytes);
      if (this.settings.generateConflictCopy) {
        hooks.onLocalWrite?.(conflictCopyPath(path, timestamp));
        await this.vaultIO.writeConflictCopy(path, timestamp, bytes);
      }
    }
    for (const file of plan.downloadFiles) {
      const bytes = await this.assemble(file, chunks);
      await guard(file.path);
      await this.vaultIO.writeFile(file.path, bytes);
    }
    for (const path of plan.deleteLocalPaths) {
      await guard(path);
      await this.vaultIO.deleteFile(path, hooks.onLocalWrite);
    }
  }

  private async publishRef(id: string, ref: RemoteRef, lock: CloudLockManager): Promise<void> {
    await lock.verify();
    const bytes = encoder.encode(id);
    try {
      await this.backend.putObjectIfUnchanged(REF_LATEST, bytes, ref.etag, ref.existed);
    } catch (error) {
      if (error instanceof CloudPreconditionError) throw new CloudSyncChangedError("同步期间云端快照已被其他设备更新");
      if (!(error instanceof CloudConditionalUnsupportedError)) throw error;
      await lock.verify();
      if ((await this.readRef()).remoteId !== ref.remoteId) throw new CloudSyncChangedError("同步期间云端快照已被其他设备更新");
      await this.backend.putObject(REF_LATEST, bytes, "text/plain");
      if ((await this.readRef()).remoteId !== id) throw new CloudSyncChangedError("云端快照指针回读校验失败，需要重试同步");
    }
  }

  async gc(onProgress?: (message: string) => void): Promise<{ keptSnapshots: number; deletedIndexes: number; deletedChunks: number }> {
    const key = await this.deriveKey();
    const { deviceId } = await this.vaultIO.loadState();
    const lock = new CloudLockManager(this.backend);
    await lock.acquire(deviceId);
    try {
      onProgress?.("正在读取云端快照列表");
      const { remoteId } = await this.readRef();
      const [listedIndexes, objects] = await Promise.all([this.backend.listObjects("indexes/"), this.backend.listObjects("objects/")]);
      const indexPaths = new Set(listedIndexes.map(object => object.key));
      if (remoteId) indexPaths.add(indexKey(remoteId));
      const indexes: SnapshotIndex[] = [];
      await runPool([...indexPaths], this.settings.concurrency, async path => {
        indexes.push(await this.readIndex(path, key));
      });
      indexes.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
      const keep = new Set(indexes.slice(0, Math.max(1, this.settings.gcKeepSnapshots)).map(index => index.id));
      if (remoteId) keep.add(remoteId);
      const referenced = new Set<string>();
      for (const index of indexes) {
        if (!keep.has(index.id)) continue;
        for (const file of index.files) for (const hash of file.chunks) referenced.add(chunkKey(hash));
      }
      const oldIndexes = indexes.filter(index => !keep.has(index.id));
      const oldObjects = objects.filter(object => !referenced.has(object.key));
      await lock.verify();
      if ((await this.readRef()).remoteId !== remoteId) throw new CloudSyncChangedError("清理期间云端快照已变化，请重试");
      onProgress?.("正在清理过期快照索引");
      await runPool(oldIndexes, this.settings.concurrency, index => this.backend.deleteObject(indexKey(index.id)));
      await lock.verify();
      onProgress?.("正在清理孤儿分块对象");
      await runPool(oldObjects, this.settings.concurrency, object => this.backend.deleteObject(object.key));
      return { keptSnapshots: keep.size, deletedIndexes: oldIndexes.length, deletedChunks: oldObjects.length };
    } finally {
      await lock.release();
    }
  }

  async listCloudSnapshots(): Promise<SnapshotSummary[]> {
    const key = await this.deriveKey();
    const [{ remoteId }, listedIndexes] = await Promise.all([this.readRef(), this.backend.listObjects("indexes/")]);
    const indexPaths = new Set(listedIndexes.map(object => object.key));
    if (remoteId) indexPaths.add(indexKey(remoteId));
    const indexes: SnapshotIndex[] = [];
    await runPool([...indexPaths], this.settings.concurrency, async path => {
      indexes.push(await this.readIndex(path, key));
    });
    indexes.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    return indexes.map(index => ({
      id: index.id,
      parentId: index.parentId,
      createdAt: index.createdAt,
      deviceId: index.deviceId,
      fileCount: index.files.length,
      isLatest: index.id === remoteId,
      files: index.files,
    }));
  }

  async readSnapshotFile(file: FileRecord): Promise<Uint8Array> {
    const key = await this.deriveKey();
    const chunks = new Map<string, Uint8Array>();
    await runPool([...new Set(file.chunks)], this.settings.concurrency, async hash => {
      const { data } = await this.backend.getObject(chunkKey(hash));
      const bytes = await unpackBlob(data, key);
      if (await sha256Hex(bytes) !== hash) throw new Error(`云端分块哈希校验失败：${hash}`);
      chunks.set(hash, bytes);
    });
    return this.assemble(file, chunks);
  }

  async restoreSnapshotFile(
    file: FileRecord,
    mode: "overwrite" | "copy",
    hooks: Pick<SyncHooks, "onLocalWrite"> = {},
  ): Promise<{ restoredPath: string; backupPath?: string }> {
    const bytes = await this.readSnapshotFile(file);
    return this.vaultIO.restoreBytesToVault(
      file.path,
      bytes,
      mode,
      this.settings.historyDir,
      formatTimestamp(new Date()),
      hooks.onLocalWrite,
    );
  }

  async restoreFullSnapshot(
    snapshot: SnapshotSummary,
    hooks: Pick<SyncHooks, "onProgress" | "onLocalWrite"> = {},
  ): Promise<{ restored: number; deleted: number; backedUp: number }> {
    const key = await this.deriveKey();
    const state = await this.vaultIO.loadState();
    const cache = state.chunkSizeBytes === undefined || state.chunkSizeBytes === this.settings.chunkSizeBytes ? state.statCache : {};
    hooks.onProgress?.("正在扫描本地库");
    const scan = await this.vaultIO.scanVault(this.settings, cache);
    const excluded = this.excludedPaths(scan, snapshot.files);

    const localByPath = new Map(scan.files.filter(f => !excluded.has(f.path)).map(f => [f.path, f]));
    const targetFiles = snapshot.files.filter(f => !excluded.has(f.path));
    const targetByPath = new Map(targetFiles.map(f => [f.path, f]));

    const toWrite = targetFiles.filter(file => !equalContent(localByPath.get(file.path), file));
    const toDelete = [...localByPath.keys()].filter(path => !targetByPath.has(path));

    const chunkMap = new Map<string, Uint8Array>();
    const neededHashes = [...new Set(toWrite.flatMap(file => file.chunks))];
    if (neededHashes.length) {
      hooks.onProgress?.(`正在下载回退分块（${neededHashes.length} 个）`);
      await runPool(neededHashes, this.settings.concurrency, async hash => {
        const { data } = await this.backend.getObject(chunkKey(hash));
        const bytes = await unpackBlob(data, key);
        if (await sha256Hex(bytes) !== hash) throw new Error(`云端分块哈希校验失败：${hash}`);
        chunkMap.set(hash, bytes);
      });
    }

    // 校验所有待写入文件完整性后再改动本地磁盘
    const assembled = new Map<string, Uint8Array>();
    for (const file of toWrite) {
      assembled.set(file.path, await this.assemble(file, chunkMap));
    }

    hooks.onProgress?.("正在备份并回退本地文件");
    const bucket = `rollback-${formatTimestamp(new Date())}`;
    let backedUp = 0;

    for (const file of toWrite) {
      if (await this.vaultIO.exists(file.path)) {
        const current = await this.vaultIO.readFile(file.path);
        const backupTarget = archivePath(this.settings.historyDir, bucket, file.path);
        hooks.onLocalWrite?.(backupTarget);
        await this.vaultIO.archiveFile(this.settings.historyDir, bucket, file.path, current);
        backedUp++;
      }
      hooks.onLocalWrite?.(file.path);
      await this.vaultIO.writeFile(file.path, assembled.get(file.path)!);
    }

    for (const path of toDelete) {
      if (await this.vaultIO.exists(path)) {
        const current = await this.vaultIO.readFile(path);
        const backupTarget = archivePath(this.settings.historyDir, bucket, path);
        hooks.onLocalWrite?.(backupTarget);
        await this.vaultIO.archiveFile(this.settings.historyDir, bucket, path, current);
        backedUp++;
      }
      hooks.onLocalWrite?.(path);
      await this.vaultIO.deleteFile(path, hooks.onLocalWrite);
    }

    return { restored: toWrite.length, deleted: toDelete.length, backedUp };
  }
}
