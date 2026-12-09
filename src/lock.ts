import { randomHex } from "./crypto";
import {
  CloudConditionalUnsupportedError, CloudNotFoundError, CloudPreconditionError,
  type CloudBackend,
} from "./backend/interface";
import type { CloudLockRecord } from "./types";

const lockKey = "lock-sync";
export const LOCK_TTL_MS = 65_000;
export const RENEW_INTERVAL_MS = 30_000;
const acquireRetries = 3;
const acquireBackoffMs = 5_000;
const releaseRetries = 2;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface CloudLock {
  record: CloudLockRecord;
  etag?: string;
}

export class CloudSyncChangedError extends Error {
  constructor(message = "云端同步锁已过期或被其他设备更新，需要重试") {
    super(message);
    this.name = "CloudSyncChangedError";
  }
}

function isExpired(record: CloudLockRecord): boolean {
  return Date.now() - record.updatedAt >= LOCK_TTL_MS;
}

function sameLease(a: CloudLockRecord, b: CloudLockRecord): boolean {
  return a.deviceId === b.deviceId && a.leaseId === b.leaseId;
}

function isLockRecord(value: unknown): value is CloudLockRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.deviceId === "string" && !!candidate.deviceId &&
    typeof candidate.leaseId === "string" && !!candidate.leaseId &&
    typeof candidate.updatedAt === "number" && Number.isFinite(candidate.updatedAt);
}

export class CloudLockManager {
  private lease?: CloudLockRecord;
  private timer?: number;
  private renewal?: Promise<void>;
  private acquiring = false;
  private releasing = false;

  constructor(private readonly backend: CloudBackend) {}

  private async readLock(): Promise<CloudLock | undefined> {
    try {
      const { data, etag } = await this.backend.getObject(lockKey);
      const parsed: unknown = JSON.parse(decoder.decode(data));
      if (!isLockRecord(parsed)) {
        throw new Error("Invalid cloud sync lock record");
      }
      return { record: parsed, etag };
    } catch (error) {
      if (error instanceof CloudNotFoundError) return undefined;
      throw error;
    }
  }

  private async writeLock(record: CloudLockRecord, previous?: CloudLock): Promise<void> {
    const data = encoder.encode(JSON.stringify(record));
    try {
      await this.backend.putObjectIfUnchanged(lockKey, data, previous?.etag, previous !== undefined);
    } catch (error) {
      if (!(error instanceof CloudConditionalUnsupportedError)) throw error;
      const latest = await this.readLock();
      if (latest ? !previous || !sameLease(latest.record, previous.record) ||
        latest.record.updatedAt !== previous.record.updatedAt : previous !== undefined) {
        throw new CloudPreconditionError();
      }
      await this.backend.putObject(lockKey, data, "application/json");
      const readback = await this.readLock();
      if (!readback || !sameLease(record, readback.record) || record.updatedAt !== readback.record.updatedAt) {
        throw new CloudPreconditionError();
      }
    }
  }

  async acquire(deviceId: string): Promise<void> {
    if (this.acquiring || this.releasing || this.lease) {
      throw new CloudSyncChangedError("当前设备已有活跃的云端同步锁操作");
    }
    this.acquiring = true;
    try {
      for (let attempt = 0; attempt <= acquireRetries; attempt++) {
        if (attempt > 0) await new Promise<void>(resolve => window.setTimeout(resolve, acquireBackoffMs));
        const current = await this.readLock();
        if (current && current.record.deviceId !== deviceId && !isExpired(current.record)) continue;
        const lease = { deviceId, leaseId: randomHex(12), updatedAt: Date.now() };
        try {
          await this.writeLock(lease, current);
        } catch (error) {
          if (error instanceof CloudPreconditionError) continue;
          throw error;
        }
        if (isExpired(lease)) continue;
        this.lease = lease;
        this.timer = window.setInterval(() => this.renewInBackground(), RENEW_INTERVAL_MS);
        return;
      }
      throw new CloudSyncChangedError("无法获取云端同步锁（其他设备可能正在同步，请稍后重试）");
    } finally {
      this.acquiring = false;
    }
  }

  private async readOwnedLock(lease: CloudLockRecord): Promise<CloudLock> {
    if (isExpired(lease)) throw new CloudSyncChangedError();
    const current = await this.readLock();
    const local = this.lease;
    if (!local || !sameLease(local, lease) || isExpired(local) ||
      !current || !sameLease(current.record, lease) || isExpired(current.record)) {
      throw new CloudSyncChangedError();
    }
    return current;
  }

  async verify(): Promise<void> {
    if (!this.lease || this.releasing) throw new CloudSyncChangedError();
    await this.readOwnedLock(this.lease);
    if (this.releasing) throw new CloudSyncChangedError();
  }

  private async renew(lease: CloudLockRecord): Promise<void> {
    const current = await this.readOwnedLock(lease);
    const updated = { ...lease, updatedAt: Date.now() };
    await this.writeLock(updated, current);
    this.lease = updated;
  }

  private stopHeartbeat(): void {
    if (this.timer !== undefined) window.clearInterval(this.timer);
    this.timer = undefined;
  }

  private renewInBackground(): void {
    if (!this.lease || this.releasing || this.renewal) return;
    this.renewal = this.renew(this.lease).catch((error: unknown) => {
      if (error instanceof CloudSyncChangedError || error instanceof CloudPreconditionError) {
        this.stopHeartbeat();
        this.lease = undefined;
      }
      // A failed request leaves the current lease valid until its last confirmed expiration.
    }).finally(() => { this.renewal = undefined; });
  }

  async release(): Promise<void> {
    if (this.releasing || !this.lease) return;
    this.releasing = true;
    this.stopHeartbeat();
    try {
      await this.renewal;
      const lease = this.lease;
      if (!lease) return;
      for (let attempt = 0; attempt <= releaseRetries; attempt++) {
        try {
          await this.readOwnedLock(lease);
          await this.backend.deleteObject(lockKey);
          return;
        } catch (error) {
          if (error instanceof CloudSyncChangedError || error instanceof CloudNotFoundError) return;
        }
      }
    } finally {
      this.lease = undefined;
      this.releasing = false;
    }
  }
}
