export type BackendType = "s3" | "webdav";

export interface S3Settings {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  prefix?: string;
  forcePathStyle: boolean;
}

export interface WebDavSettings {
  url: string;
  username: string;
  password: string;
  prefix: string;
}

export interface PluginSettings {
  backend: BackendType;
  s3: S3Settings;
  webdav: WebDavSettings;
  enableEncryption: boolean;
  passphrase: string;
  chunkSizeBytes: number;
  maxFileSizeMB: number;
  concurrency: number;
  syncObsidianConfig: boolean;
  generateConflictCopy: boolean;
  historyDir: string;
  debounceSeconds: number;
  maxWaitSeconds: number;
  syncOnStartup: boolean;
  syncOnFocus: boolean;
  syncOnExit: boolean;
  confirmDeleteThreshold: number;
  gcKeepSnapshots: number;
  enabled: boolean;
}

export const DEFAULT_SETTINGS: PluginSettings = {
  backend: "s3",
  s3: {
    endpoint: "",
    region: "us-east-1",
    bucket: "",
    accessKeyId: "",
    secretAccessKey: "",
    prefix: "",
    forcePathStyle: true,
  },
  webdav: { url: "", username: "", password: "", prefix: "" },
  enableEncryption: true,
  passphrase: "",
  chunkSizeBytes: 1024 * 1024,
  maxFileSizeMB: 50,
  concurrency: 3,
  syncObsidianConfig: false,
  generateConflictCopy: true,
  historyDir: ".sync-history",
  debounceSeconds: 20,
  maxWaitSeconds: 180,
  syncOnStartup: true,
  syncOnFocus: true,
  syncOnExit: true,
  confirmDeleteThreshold: 10,
  gcKeepSnapshots: 30,
  enabled: false,
};

export interface StatCacheEntry {
  size: number;
  mtime: number;
  hash: string;
  chunks: string[];
}

export interface FileRecord extends StatCacheEntry {
  // Normalized POSIX path relative to the vault root.
  path: string;
}

export interface SnapshotIndex {
  version: 1;
  id: string;
  parentId: string | null;
  createdAt: number;
  deviceId: string;
  keyVerify: string;
  files: FileRecord[];
}

export interface LocalSyncState {
  version: 1;
  deviceId: string;
  sourceId?: string;
  lastSyncedId: string | null;
  lastSyncedFiles: FileRecord[];
  statCache: Record<string, StatCacheEntry>;
  chunkSizeBytes?: number;
  deferredRemoteFiles?: Pick<FileRecord, "path" | "size">[];
}

export interface CloudLockRecord {
  deviceId: string;
  leaseId: string;
  updatedAt: number;
}

export type ConflictType =
  | "both-modified"
  | "local-deleted-remote-modified"
  | "local-modified-remote-deleted";

export interface ConflictDecision {
  path: string;
  type: ConflictType;
  winner: "local" | "remote";
  base?: FileRecord;
  local?: FileRecord;
  remote?: FileRecord;
  archivedSide?: FileRecord;
}

export interface MergePlan {
  uploadFiles: FileRecord[];
  downloadFiles: FileRecord[];
  deleteLocalPaths: string[];
  deleteRemotePaths: string[];
  conflicts: ConflictDecision[];
  finalFiles: FileRecord[];
  localChanged: boolean;
  remoteChanged: boolean;
  isFirstDualNonEmpty: boolean;
}

export type SyncStatus = "idle" | "syncing" | "pending" | "conflict" | "error";

export interface SyncResult {
  changed: boolean;
  uploaded: number;
  downloaded: number;
  deletedLocal: number;
  deletedRemote: number;
  conflicts: ConflictDecision[];
  skippedLarge: string[];
  snapshotId: string | null;
}
