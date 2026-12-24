import { sha256Hex } from "./crypto";
import { equalContent } from "./merge";
import type { FileRecord, LocalSyncState, MergePlan, PluginSettings } from "./types";

export type Direction = "upload" | "download";
export type SourcePreview = Record<Direction, MergePlan>;

export async function sourceIdentity(settings: PluginSettings): Promise<string> {
  const { backend, s3, webdav } = settings;
  const target = backend === "s3" ? s3 : webdav;
  const url = new URL(backend === "s3" ? s3.endpoint : webdav.url);
  const parts = [
    backend, url.origin, url.pathname.replace(/\/+$/, ""),
    backend === "s3" ? s3.bucket : webdav.username,
    (target.prefix ?? "").replace(/^\/+|\/+$/g, ""),
  ];
  return sha256Hex(new TextEncoder().encode(JSON.stringify(parts)));
}

export function sourceChanged(state: LocalSyncState, sourceId: string, head: string | null): boolean {
  // An older installation can prove continuity if its last snapshot is still the remote head.
  return state.sourceId ? state.sourceId !== sourceId :
    state.lastSyncedId !== null && state.lastSyncedId !== head;
}

export function previewDirection(direction: Direction, local: FileRecord[], remote: FileRecord[]): MergePlan {
  const upload = direction === "upload";
  const source = upload ? local : remote;
  const target = upload ? remote : local;
  const existing = new Map(target.map(file => [file.path, file]));
  const changed: FileRecord[] = [];
  const finalFiles = source.map(file => {
    const previous = existing.get(file.path);
    existing.delete(file.path);
    if (previous && equalContent(previous, file)) return upload ? previous : file;
    changed.push(file);
    return file;
  });
  const deletes = [...existing.keys()];
  const differs = !!(changed.length || deletes.length);
  return {
    finalFiles, conflicts: [], isFirstDualNonEmpty: false,
    uploadFiles: upload ? changed : [], downloadFiles: upload ? [] : changed,
    deleteRemotePaths: upload ? deletes : [], deleteLocalPaths: upload ? [] : deletes,
    localChanged: !upload && differs, remoteChanged: upload && differs,
  };
}
