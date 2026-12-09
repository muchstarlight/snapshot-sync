import { unzipSync, zipSync } from "fflate";
import { Platform } from "obsidian";
import { toArrayBuffer } from "./crypto";
import { normalizePath } from "./ignore";
import { DEFAULT_SETTINGS, type BackendType, type PluginSettings } from "./types";
import type { VaultIO } from "./vault-io";

const CONFIG_ENTRY_NAME = "snapshot-sync-config.json";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface ConfigExportBundle {
  format: "snapshot-sync-config";
  version: 1;
  exportedAt: number;
  settings: PluginSettings;
}

interface SaveFilePickerOptions {
  suggestedName?: string;
  types?: Array<{ description?: string; accept: Record<string, string[]> }>;
}

interface FileSystemWritable {
  write(data: Blob | BufferSource | string): Promise<void>;
  close(): Promise<void>;
}

interface FileSystemFileHandle {
  createWritable(): Promise<FileSystemWritable>;
}

function formatTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function num(value: unknown, fallback: number, min: number, integer = true): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) return fallback;
  if (integer && !Number.isSafeInteger(value)) return fallback;
  return value;
}

function validHistoryDir(value: unknown): string {
  if (typeof value !== "string") return DEFAULT_SETTINGS.historyDir;
  const normalized = normalizePath(value.trim());
  if (!normalized || normalized.split("/").some(s => s === "." || s === "..")) {
    return DEFAULT_SETTINGS.historyDir;
  }
  return normalized;
}

export function buildConfigZip(settings: PluginSettings): { filename: string; bytes: Uint8Array } {
  const bundle: ConfigExportBundle = {
    format: "snapshot-sync-config",
    version: 1,
    exportedAt: Date.now(),
    settings: {
      ...settings,
      s3: { ...settings.s3 },
      webdav: { ...settings.webdav },
    },
  };
  const jsonBytes = encoder.encode(JSON.stringify(bundle, null, 2));
  const bytes = zipSync({ [CONFIG_ENTRY_NAME]: jsonBytes }, { level: 6 });
  const filename = `snapshot-sync-config-${formatTimestamp(new Date())}.zip`;
  return { filename, bytes };
}

function looksLikeZip(bytes: Uint8Array, filename: string): boolean {
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    return true;
  }
  return filename.toLowerCase().endsWith(".zip");
}

export function parseConfigFile(filename: string, bytes: Uint8Array): PluginSettings {
  let jsonBytes = bytes;
  if (looksLikeZip(bytes, filename)) {
    let entries: Record<string, Uint8Array>;
    try {
      entries = unzipSync(bytes);
    } catch {
      throw new Error("无法解压配置文件，请确认选择的是有效的 .zip 压缩包");
    }
    const preferred = entries[CONFIG_ENTRY_NAME];
    if (preferred) {
      jsonBytes = preferred;
    } else {
      const jsonKeys = Object.keys(entries).filter(name => name.toLowerCase().endsWith(".json") && !name.startsWith("__MACOSX/"));
      if (jsonKeys.length !== 1) {
        throw new Error("压缩包中未找到有效的 JSON 配置文件");
      }
      jsonBytes = entries[jsonKeys[0]];
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(jsonBytes));
  } catch {
    throw new Error("配置文件 JSON 格式无效");
  }
  if (!isRecord(parsed)) throw new Error("配置文件结构无效");

  let raw: Record<string, unknown>;
  if (parsed.format === "snapshot-sync-config") {
    if (parsed.version !== 1 || !isRecord(parsed.settings)) {
      throw new Error("不支持的配置文件版本");
    }
    raw = parsed.settings;
  } else if (isRecord(parsed.s3) || isRecord(parsed.webdav)) {
    raw = parsed;
  } else {
    throw new Error("不是有效的 CAS Snapshot Sync 配置文件");
  }

  const backend: BackendType = raw.backend === "webdav" ? "webdav" : "s3";
  const rawS3 = isRecord(raw.s3) ? raw.s3 : {};
  const rawWebDav = isRecord(raw.webdav) ? raw.webdav : {};
  const passphrase = str(raw.passphrase, DEFAULT_SETTINGS.passphrase);
  const enableEncryption = typeof raw.enableEncryption === "boolean"
    ? raw.enableEncryption
    : (passphrase.trim() ? true : DEFAULT_SETTINGS.enableEncryption);

  return {
    backend,
    s3: {
      endpoint: str(rawS3.endpoint, DEFAULT_SETTINGS.s3.endpoint).trim(),
      region: str(rawS3.region, DEFAULT_SETTINGS.s3.region).trim() || DEFAULT_SETTINGS.s3.region,
      bucket: str(rawS3.bucket, DEFAULT_SETTINGS.s3.bucket).trim(),
      accessKeyId: str(rawS3.accessKeyId, DEFAULT_SETTINGS.s3.accessKeyId).trim(),
      secretAccessKey: str(rawS3.secretAccessKey, DEFAULT_SETTINGS.s3.secretAccessKey),
      prefix: str(rawS3.prefix, DEFAULT_SETTINGS.s3.prefix ?? "").trim(),
      forcePathStyle: bool(rawS3.forcePathStyle, DEFAULT_SETTINGS.s3.forcePathStyle),
    },
    webdav: {
      url: str(rawWebDav.url, DEFAULT_SETTINGS.webdav.url).trim(),
      username: str(rawWebDav.username, DEFAULT_SETTINGS.webdav.username),
      password: str(rawWebDav.password, DEFAULT_SETTINGS.webdav.password),
      prefix: str(rawWebDav.prefix, DEFAULT_SETTINGS.webdav.prefix).trim(),
    },
    enableEncryption,
    passphrase,
    chunkSizeBytes: num(raw.chunkSizeBytes, DEFAULT_SETTINGS.chunkSizeBytes, 1),
    maxFileSizeMB: num(raw.maxFileSizeMB, DEFAULT_SETTINGS.maxFileSizeMB, 0, false),
    concurrency: num(raw.concurrency, DEFAULT_SETTINGS.concurrency, 1),
    syncObsidianConfig: bool(raw.syncObsidianConfig, DEFAULT_SETTINGS.syncObsidianConfig),
    generateConflictCopy: bool(raw.generateConflictCopy, DEFAULT_SETTINGS.generateConflictCopy),
    historyDir: validHistoryDir(raw.historyDir),
    debounceSeconds: num(raw.debounceSeconds, DEFAULT_SETTINGS.debounceSeconds, 0, false),
    maxWaitSeconds: num(raw.maxWaitSeconds, DEFAULT_SETTINGS.maxWaitSeconds, 0, false),
    syncOnStartup: bool(raw.syncOnStartup, DEFAULT_SETTINGS.syncOnStartup),
    syncOnFocus: bool(raw.syncOnFocus, DEFAULT_SETTINGS.syncOnFocus),
    syncOnExit: bool(raw.syncOnExit, DEFAULT_SETTINGS.syncOnExit),
    confirmDeleteThreshold: num(raw.confirmDeleteThreshold, DEFAULT_SETTINGS.confirmDeleteThreshold, 0),
    gcKeepSnapshots: num(raw.gcKeepSnapshots, DEFAULT_SETTINGS.gcKeepSnapshots, 1),
    enabled: bool(raw.enabled, DEFAULT_SETTINGS.enabled),
  };
}

export interface SaveConfigResult {
  cancelled?: boolean;
  message: string;
}

function triggerBrowserDownload(filename: string, bytes: Uint8Array): void {
  const blob = new Blob([toArrayBuffer(bytes)], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export async function saveConfigZip(
  filename: string,
  bytes: Uint8Array,
  vaultIO: VaultIO,
  historyDir: string,
  onLocalWrite?: (path: string) => void,
): Promise<SaveConfigResult> {
  // 桌面端优先弹出系统「另存为」选择保存路径
  const picker = (window as unknown as { showSaveFilePicker?: (opts: SaveFilePickerOptions) => Promise<FileSystemFileHandle> }).showSaveFilePicker;
  if (!Platform.isMobile && typeof picker === "function") {
    try {
      const handle = await picker({
        suggestedName: filename,
        types: [{ description: "ZIP 配置文件包", accept: { "application/zip": [".zip"] } }],
      });
      const writable = await handle.createWritable();
      await writable.write(new Blob([toArrayBuffer(bytes)], { type: "application/zip" }));
      await writable.close();
      return { message: `配置已导出：${filename}` };
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        return { cancelled: true, message: "已取消导出" };
      }
      // 某些受限环境下 picker 失败时自动降级到浏览器下载
    }
  }

  // Android / iOS 优先尝试系统分享/保存面板，其次尝试下载，最后兜底存入本地忽略目录
  if (Platform.isMobile) {
    const file = new File([toArrayBuffer(bytes)], filename, { type: "application/zip" });
    if (typeof navigator.share === "function" && typeof navigator.canShare === "function" && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: filename });
        return { message: `已调用系统保存/分享：${filename}` };
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") {
          return { cancelled: true, message: "已取消导出" };
        }
      }
    }
    try {
      triggerBrowserDownload(filename, bytes);
    } catch {
      // ignore and fall back to local ignored folder
    }
    const fallbackPath = normalizePath(`${normalizePath(historyDir)}/${filename}`);
    onLocalWrite?.(fallbackPath);
    await vaultIO.writeFile(fallbackPath, bytes);
    return { message: `已导出配置到下载目录/库内隔离路径：${fallbackPath}（不会同步至云端，迁移后建议删除）` };
  }

  triggerBrowserDownload(filename, bytes);
  return { message: `配置已导出到下载目录：${filename}` };
}

export function pickConfigFile(): Promise<{ filename: string; bytes: Uint8Array } | null> {
  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".zip,.json,application/zip,application/json";
    input.style.display = "none";

    let settled = false;
    const cleanup = () => {
      input.remove();
      window.removeEventListener("focus", onWindowFocus);
    };
    const finish = (value: { filename: string; bytes: Uint8Array } | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const onWindowFocus = () => {
      window.setTimeout(() => {
        if (!settled && (!input.files || input.files.length === 0)) finish(null);
      }, 400);
    };

    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) {
        finish(null);
        return;
      }
      try {
        const buffer = await file.arrayBuffer();
        finish({ filename: file.name, bytes: new Uint8Array(buffer) });
      } catch (error) {
        if (!settled) {
          settled = true;
          cleanup();
          reject(error);
        }
      }
    };
    input.oncancel = () => finish(null);

    document.body.appendChild(input);
    window.addEventListener("focus", onWindowFocus, { once: true });
    input.click();
  });
}
