import type { ConflictDecision, FileRecord, MergePlan } from "./types";

interface MergeParams {
  baseFiles: FileRecord[];
  localFiles: FileRecord[];
  remoteFiles: FileRecord[];
  remoteInitialized: boolean;
  deleteConfirmThreshold: number;
}

type Delta = "unchanged" | "metadata-only" | "upsert" | "remove";
const remoteConflictLeadMs = 7 * 60 * 1000;

export function equalContent(a: FileRecord | undefined, b: FileRecord | undefined): boolean {
  if (!a || !b) return a === b;
  return a.size === b.size && a.hash === b.hash;
}

function classify(base: FileRecord | undefined, file: FileRecord | undefined): Delta {
  if (!equalContent(base, file)) return file ? "upsert" : "remove";
  return base?.mtime === file?.mtime ? "unchanged" : "metadata-only";
}

function changesContent(delta: Delta): boolean {
  return delta === "upsert" || delta === "remove";
}

function decideConflict(
  path: string, base: FileRecord | undefined, local: FileRecord | undefined, remote: FileRecord | undefined,
): ConflictDecision {
  if (!local) return { path, base, remote, type: "local-deleted-remote-modified", winner: "local", archivedSide: remote };
  if (!remote) return { path, base, local, type: "local-modified-remote-deleted", winner: "local", archivedSide: local };
  const remoteWins = local.mtime < remote.mtime - remoteConflictLeadMs;
  return {
    path, base, local, remote, type: "both-modified",
    winner: remoteWins ? "remote" : "local",
    archivedSide: remoteWins ? local : remote,
  };
}

export function computeMergePlan({ baseFiles, localFiles, remoteFiles, remoteInitialized }: MergeParams): MergePlan {
  const baseByPath = new Map(baseFiles.map(file => [file.path, file]));
  const localByPath = new Map(localFiles.map(file => [file.path, file]));
  const remoteByPath = remoteInitialized ? new Map(remoteFiles.map(file => [file.path, file])) : localByPath;
  const paths = new Set([...baseByPath.keys(), ...localByPath.keys(), ...remoteByPath.keys()]);
  const plan: MergePlan = {
    uploadFiles: [], downloadFiles: [], deleteLocalPaths: [], deleteRemotePaths: [],
    conflicts: [], finalFiles: [], localChanged: false, remoteChanged: false,
    isFirstDualNonEmpty: remoteInitialized && baseFiles.length === 0 && localFiles.length > 0 && remoteFiles.length > 0,
  };

  for (const path of Array.from(paths).sort()) {
    const base = baseByPath.get(path);
    const local = localByPath.get(path);
    const remote = remoteByPath.get(path);
    const localChanged = changesContent(classify(base, local));
    const remoteChanged = changesContent(classify(base, remote));
    let final: FileRecord | undefined;

    if (equalContent(local, remote)) {
      // Keep the published chunk layout when only metadata or block size differs.
      final = remote && local && local.mtime > remote.mtime ? { ...remote, mtime: local.mtime } : remote;
    } else if (localChanged && remoteChanged) {
      const conflict = decideConflict(path, base, local, remote);
      plan.conflicts.push(conflict);
      final = conflict.winner === "local" ? local : remote;
    } else {
      final = localChanged ? local : remote;
    }

    if (final) plan.finalFiles.push(final);
    if (!equalContent(local, final)) {
      if (final) plan.downloadFiles.push(final);
      else plan.deleteLocalPaths.push(path);
    }
    const storedRemote = remoteInitialized ? remote : undefined;
    const remoteDelta = classify(storedRemote, final);
    if (remoteDelta === "upsert" && final) plan.uploadFiles.push(final);
    if (remoteDelta === "remove") plan.deleteRemotePaths.push(path);
    if (remoteDelta !== "unchanged") plan.remoteChanged = true;
  }
  plan.localChanged = plan.downloadFiles.length > 0 || plan.deleteLocalPaths.length > 0;
  return plan;
}

export function needsSafetyConfirmation(plan: MergePlan, deleteThreshold: number): { needed: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (plan.isFirstDualNonEmpty) reasons.push("首次同步检测到本地仓库与云端仓库均已有文件，请确认合并变更。");
  const localDeletes = plan.deleteLocalPaths.length;
  const remoteDeletes = plan.deleteRemotePaths.length;
  if (deleteThreshold > 0 && localDeletes >= deleteThreshold) reasons.push(`本次同步将删除本地 ${localDeletes} 个文件。`);
  if (deleteThreshold > 0 && remoteDeletes >= deleteThreshold) reasons.push(`本次同步将删除云端 ${remoteDeletes} 个文件。`);
  return { needed: reasons.length > 0, reasons };
}
