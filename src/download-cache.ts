import { randomHex, sha256Hex, unpackBlob } from "./crypto";
import type { VaultIO } from "./vault-io";

// Keep small transfers in memory. Spill the original packed objects, including
// encryption when enabled, to the plugin directory instead of retaining a vault.
export class DownloadCache {
  private readonly memory = new Map<string, Uint8Array>();
  private readonly disk = new Map<string, string>();
  private readonly session = randomHex(8);
  private available = 8 * 1024 * 1024;
  private folder?: Promise<string>;

  constructor(private readonly vault: VaultIO, private readonly key: CryptoKey | null) {}

  has(hash: string): boolean {
    return this.memory.has(hash) || this.disk.has(hash);
  }

  async add(hash: string, packed: Uint8Array): Promise<void> {
    const bytes = await unpackBlob(packed, this.key);
    if (await sha256Hex(bytes) !== hash) throw new Error(`云端分块哈希校验失败：${hash}`);
    if (bytes.length <= this.available) {
      this.available -= bytes.length;
      this.memory.set(hash, bytes);
      return;
    }
    this.folder ??= this.vault.prepareDownloadFolder();
    const path = `${await this.folder}/${this.session}-${hash}.tmp`;
    this.disk.set(hash, path);
    await this.vault.writeFile(path, packed);
  }

  async get(hash: string): Promise<Uint8Array | undefined> {
    const path = this.disk.get(hash);
    if (!path) return this.memory.get(hash);
    // The assembled file is checked against the snapshot again before writing.
    return unpackBlob(await this.vault.readFile(path), this.key);
  }

  async dispose(): Promise<void> {
    this.memory.clear();
    for (const path of this.disk.values()) {
      try {
        await this.vault.removeTemporaryFile(path);
      } catch (error) {
        console.warn("CAS Snapshot Sync 临时分块清理失败", error);
      }
    }
    this.disk.clear();
  }
}
