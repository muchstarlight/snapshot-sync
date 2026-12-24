import { Modal, Notice, type App } from "obsidian";
import { SyncEngine, type SnapshotSummary } from "../engine";
import type SnapshotSyncPlugin from "../main";
import type { FileRecord } from "../types";
import type { LocalHistoryEntry } from "../vault-io";

type HistoryTab = "cloud" | "local";
const textExtensions = /\.(md|txt|json|canvas|css|yaml|yml|toml|ini|xml|html|csv|svg|js|ts|syncignore)$/i;
const decoder = new TextDecoder();

function formatTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function isPreviewable(path: string, size: number): boolean {
  return size <= 256 * 1024 && (textExtensions.test(path) || path.endsWith(".syncignore"));
}

function formatBucketLabel(bucket: string): string {
  if (bucket.startsWith("switch-")) return `切换仓库前备份 · ${bucket.slice(7)}`;
  if (bucket.startsWith("restore-")) return `恢复前备份 · ${bucket.slice(8)}`;
  if (bucket.startsWith("rollback-")) return `整库回退前备份 · ${bucket.slice(9)}`;
  return `冲突归档 · ${bucket}`;
}

export class HistoryModal extends Modal {
  private activeTab: HistoryTab = "cloud";
  private snapshots: SnapshotSummary[] | null = null;
  private selectedSnapshot: SnapshotSummary | null = null;
  private localEntries: LocalHistoryEntry[] | null = null;
  private query = "";
  private busy = false;
  private confirmRollback = false;
  private previewTitle = "";
  private previewContent = "";

  private tabsEl!: HTMLElement;
  private bodyEl!: HTMLElement;

  constructor(app: App, private readonly plugin: SnapshotSyncPlugin) {
    super(app);
  }

  onOpen(): void {
    this.setTitle("历史快照与恢复");
    this.modalEl.addClass("snapshot-sync-history-modal");
    this.tabsEl = this.contentEl.createDiv({ cls: "snapshot-sync-history-tabs" });
    this.bodyEl = this.contentEl.createDiv({ cls: "snapshot-sync-history-body" });
    this.renderTabs();
    void this.loadActiveTab();
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private renderTabs(): void {
    this.tabsEl.empty();
    const tabs: Array<{ id: HistoryTab; label: string }> = [
      { id: "cloud", label: "云端快照" },
      { id: "local", label: "本地历史归档" },
    ];
    for (const tab of tabs) {
      const btn = this.tabsEl.createEl("button", {
        text: tab.label,
        cls: tab.id === this.activeTab ? "mod-cta" : "",
      });
      btn.onclick = () => {
        if (this.activeTab === tab.id || this.busy) return;
        this.activeTab = tab.id;
        this.query = "";
        this.confirmRollback = false;
        this.previewTitle = "";
        this.previewContent = "";
        this.renderTabs();
        void this.loadActiveTab();
      };
    }

    const refreshBtn = this.tabsEl.createEl("button", { text: "刷新", cls: "snapshot-sync-history-refresh" });
    refreshBtn.disabled = this.busy;
    refreshBtn.onclick = () => {
      if (this.busy) return;
      if (this.activeTab === "cloud") {
        this.snapshots = null;
        this.selectedSnapshot = null;
      } else {
        this.localEntries = null;
      }
      this.confirmRollback = false;
      this.previewTitle = "";
      this.previewContent = "";
      void this.loadActiveTab();
    };
  }

  private async loadActiveTab(): Promise<void> {
    if (this.activeTab === "cloud") {
      if (this.snapshots) {
        this.renderBody();
        return;
      }
      this.bodyEl.empty();
      this.bodyEl.createDiv({ text: "正在加载云端快照列表...", cls: "snapshot-sync-history-empty" });
      try {
        const engine = new SyncEngine(this.plugin.getSettingsSnapshot(), this.plugin.getVaultIO());
        this.snapshots = await engine.listCloudSnapshots();
        if (this.activeTab === "cloud") this.renderBody();
      } catch (error) {
        if (this.activeTab !== "cloud") return;
        this.bodyEl.empty();
        this.bodyEl.createDiv({
          text: `加载云端快照失败：${error instanceof Error ? error.message : String(error)}`,
          cls: "snapshot-sync-warning",
        });
      }
    } else {
      if (this.localEntries) {
        this.renderBody();
        return;
      }
      this.bodyEl.empty();
      this.bodyEl.createDiv({ text: "正在扫描本地历史归档...", cls: "snapshot-sync-history-empty" });
      try {
        this.localEntries = await this.plugin.getVaultIO().listLocalHistory(this.plugin.settings.historyDir);
        this.renderBody();
      } catch (error) {
        if (this.activeTab !== "local") return;
        this.bodyEl.empty();
        this.bodyEl.createDiv({
          text: `扫描本地历史失败：${error instanceof Error ? error.message : String(error)}`,
          cls: "snapshot-sync-warning",
        });
      }
    }
  }

  private renderBody(): void {
    this.bodyEl.empty();
    if (this.activeTab === "cloud") {
      if (this.selectedSnapshot) this.renderSnapshotDetail(this.selectedSnapshot);
      else this.renderSnapshotList();
    } else {
      this.renderLocalHistory();
    }
  }

  private renderSnapshotList(): void {
    const list = this.snapshots ?? [];
    if (!list.length) {
      this.bodyEl.createDiv({ text: "云端暂无快照记录。", cls: "snapshot-sync-history-empty" });
      return;
    }

    const container = this.bodyEl.createDiv({ cls: "snapshot-sync-history-list" });
    for (const snap of list) {
      const row = container.createDiv({ cls: "snapshot-sync-history-row" });
      const meta = row.createDiv({ cls: "snapshot-sync-history-meta" });
      const titleLine = meta.createDiv({ cls: "snapshot-sync-history-title" });
      titleLine.createSpan({ text: formatTime(snap.createdAt) });
      if (snap.isLatest) titleLine.createSpan({ text: "最新", cls: "snapshot-sync-badge" });
      meta.createDiv({
        text: `${snap.fileCount} 个文件 · 设备 ${snap.deviceId.slice(0, 8)} · 快照 ${snap.id.slice(0, 8)}`,
        cls: "snapshot-sync-history-sub",
      });

      const openBtn = row.createEl("button", { text: "查看文件" });
      openBtn.disabled = this.busy;
      openBtn.onclick = () => {
        this.selectedSnapshot = snap;
        this.query = "";
        this.confirmRollback = false;
        this.previewTitle = "";
        this.previewContent = "";
        this.renderBody();
      };
    }
  }

  private renderSnapshotDetail(snapshot: SnapshotSummary): void {
    const toolbar = this.bodyEl.createDiv({ cls: "snapshot-sync-history-toolbar" });
    const backBtn = toolbar.createEl("button", { text: "← 返回列表" });
    backBtn.disabled = this.busy;
    backBtn.onclick = () => {
      this.selectedSnapshot = null;
      this.query = "";
      this.confirmRollback = false;
      this.previewTitle = "";
      this.previewContent = "";
      this.renderBody();
    };

    const search = toolbar.createEl("input", {
      type: "search",
      placeholder: `在 ${snapshot.fileCount} 个文件中搜索路径...`,
      cls: "snapshot-sync-history-search",
    });
    search.value = this.query;
    search.oninput = () => {
      this.query = search.value;
      this.renderCloudFiles(filesContainer, snapshot.files);
    };

    const rollbackBtn = toolbar.createEl("button", {
      text: this.confirmRollback ? "再次点击确认整库回退" : "整库回退到此快照",
      cls: this.confirmRollback ? "mod-warning" : "",
    });
    rollbackBtn.disabled = this.busy;
    rollbackBtn.onclick = () => {
      if (!this.confirmRollback) {
        this.confirmRollback = true;
        this.renderBody();
        return;
      }
      void this.executeFullRollback(snapshot);
    };

    if (this.confirmRollback) {
      const warn = this.bodyEl.createDiv({ cls: "snapshot-sync-warning" });
      warn.createEl("strong", { text: `确认将本地库回退到 ${formatTime(snapshot.createdAt)}？` });
      warn.createDiv({
        text: "本地所有将被覆盖或删除的文件都会先自动备份到历史目录；回退仅修改本地文件，核对无误后再手动或自动同步即可推送到云端。",
      });
    }

    if (this.previewTitle) this.renderPreview();

    const filesContainer = this.bodyEl.createDiv({ cls: "snapshot-sync-history-list" });
    this.renderCloudFiles(filesContainer, snapshot.files);
  }

  private renderCloudFiles(container: HTMLElement, files: FileRecord[]): void {
    container.empty();
    const q = this.query.trim().toLowerCase();
    const filtered = q ? files.filter(f => f.path.toLowerCase().includes(q)) : files;
    if (!filtered.length) {
      container.createDiv({ text: "未找到匹配文件。", cls: "snapshot-sync-history-empty" });
      return;
    }

    const limit = 200;
    for (const file of filtered.slice(0, limit)) {
      const row = container.createDiv({ cls: "snapshot-sync-history-row" });
      const meta = row.createDiv({ cls: "snapshot-sync-history-meta" });
      meta.createDiv({ text: file.path, cls: "snapshot-sync-history-path" });
      meta.createDiv({
        text: `${formatSize(file.size)} · 修改于 ${formatTime(file.mtime)}`,
        cls: "snapshot-sync-history-sub",
      });

      const actions = row.createDiv({ cls: "snapshot-sync-history-actions" });
      if (isPreviewable(file.path, file.size)) {
        const previewBtn = actions.createEl("button", { text: "预览" });
        previewBtn.disabled = this.busy;
        previewBtn.onclick = () => void this.previewCloudFile(file);
      }
      const copyBtn = actions.createEl("button", { text: "存为副本" });
      copyBtn.disabled = this.busy;
      copyBtn.onclick = () => void this.restoreCloudFile(file, "copy");

      const overwriteBtn = actions.createEl("button", { text: "恢复覆盖", cls: "mod-cta" });
      overwriteBtn.disabled = this.busy;
      overwriteBtn.onclick = () => void this.restoreCloudFile(file, "overwrite");
    }

    if (filtered.length > limit) {
      container.createDiv({
        text: `仅显示前 ${limit} 条，共 ${filtered.length} 条结果，请输入关键词缩小范围。`,
        cls: "snapshot-sync-history-empty",
      });
    }
  }

  private renderLocalHistory(): void {
    const entries = this.localEntries ?? [];
    if (!entries.length) {
      this.bodyEl.createDiv({
        text: `本地历史目录（${this.plugin.settings.historyDir}）暂无归档文件。`,
        cls: "snapshot-sync-history-empty",
      });
      return;
    }

    const toolbar = this.bodyEl.createDiv({ cls: "snapshot-sync-history-toolbar" });
    const search = toolbar.createEl("input", {
      type: "search",
      placeholder: `在 ${entries.length} 条本地历史归档中搜索...`,
      cls: "snapshot-sync-history-search",
    });
    search.value = this.query;
    search.oninput = () => {
      this.query = search.value;
      this.renderLocalEntries(listEl, entries);
    };

    if (this.previewTitle) this.renderPreview();

    const listEl = this.bodyEl.createDiv({ cls: "snapshot-sync-history-list" });
    this.renderLocalEntries(listEl, entries);
  }

  private renderLocalEntries(container: HTMLElement, entries: LocalHistoryEntry[]): void {
    container.empty();
    const q = this.query.trim().toLowerCase();
    const filtered = q
      ? entries.filter(e => e.originalPath.toLowerCase().includes(q) || e.bucket.toLowerCase().includes(q))
      : entries;
    if (!filtered.length) {
      container.createDiv({ text: "未找到匹配的归档文件。", cls: "snapshot-sync-history-empty" });
      return;
    }

    const limit = 200;
    for (const entry of filtered.slice(0, limit)) {
      const row = container.createDiv({ cls: "snapshot-sync-history-row" });
      const meta = row.createDiv({ cls: "snapshot-sync-history-meta" });
      meta.createDiv({ text: entry.originalPath, cls: "snapshot-sync-history-path" });
      meta.createDiv({
        text: `${formatBucketLabel(entry.bucket)} · ${formatSize(entry.size)}`,
        cls: "snapshot-sync-history-sub",
      });

      const actions = row.createDiv({ cls: "snapshot-sync-history-actions" });
      if (isPreviewable(entry.originalPath, entry.size)) {
        const previewBtn = actions.createEl("button", { text: "预览" });
        previewBtn.disabled = this.busy;
        previewBtn.onclick = () => void this.previewLocalEntry(entry);
      }
      const copyBtn = actions.createEl("button", { text: "存为副本" });
      copyBtn.disabled = this.busy;
      copyBtn.onclick = () => void this.restoreLocalEntry(entry, "copy");

      const overwriteBtn = actions.createEl("button", { text: "恢复覆盖", cls: "mod-cta" });
      overwriteBtn.disabled = this.busy;
      overwriteBtn.onclick = () => void this.restoreLocalEntry(entry, "overwrite");
    }

    if (filtered.length > limit) {
      container.createDiv({
        text: `仅显示前 ${limit} 条，共 ${filtered.length} 条结果，请输入关键词缩小范围。`,
        cls: "snapshot-sync-history-empty",
      });
    }
  }

  private renderPreview(): void {
    const box = this.bodyEl.createDiv({ cls: "snapshot-sync-preview" });
    const header = box.createDiv({ cls: "snapshot-sync-preview-header" });
    header.createSpan({ text: `预览：${this.previewTitle}` });
    const closeBtn = header.createEl("button", { text: "关闭预览" });
    closeBtn.onclick = () => {
      this.previewTitle = "";
      this.previewContent = "";
      this.renderBody();
    };
    box.createEl("pre", { text: this.previewContent, cls: "snapshot-sync-preview-content" });
  }

  private async runAction(task: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.renderTabs();
    this.renderBody();
    try {
      await task();
    } catch (error) {
      new Notice(`操作失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.busy = false;
      this.renderTabs();
      this.renderBody();
    }
  }

  private async previewCloudFile(file: FileRecord): Promise<void> {
    await this.runAction(async () => {
      const engine = new SyncEngine(this.plugin.getSettingsSnapshot(), this.plugin.getVaultIO());
      const bytes = await engine.readSnapshotFile(file);
      this.previewTitle = file.path;
      this.previewContent = decoder.decode(bytes);
    });
  }

  private async previewLocalEntry(entry: LocalHistoryEntry): Promise<void> {
    await this.runAction(async () => {
      const bytes = await this.plugin.getVaultIO().readFile(entry.archivePath);
      this.previewTitle = `${entry.originalPath}（${entry.bucket}）`;
      this.previewContent = decoder.decode(bytes);
    });
  }

  private async restoreCloudFile(file: FileRecord, mode: "overwrite" | "copy"): Promise<void> {
    await this.runAction(() => this.plugin.runRestore(async () => {
      const engine = new SyncEngine(this.plugin.getSettingsSnapshot(), this.plugin.getVaultIO());
      const result = await engine.restoreSnapshotFile(file, mode, {
        onLocalWrite: path => this.plugin.suppressLocalWrite(path),
      });
      this.plugin.markLocalDirty();
      this.localEntries = null;
      const backupNote = result.backupPath ? "（原文件已自动备份至历史目录）" : "";
      new Notice(`已恢复：${result.restoredPath}${backupNote}`);
    }));
  }

  private async executeFullRollback(snapshot: SnapshotSummary): Promise<void> {
    await this.runAction(() => this.plugin.runRestore(async () => {
      const engine = new SyncEngine(this.plugin.getSettingsSnapshot(), this.plugin.getVaultIO());
      const notice = new Notice("正在准备整库回退...", 0);
      try {
        const result = await engine.restoreFullSnapshot(snapshot, {
          onProgress: msg => notice.setMessage(`快照回退：${msg}`),
          onLocalWrite: path => this.plugin.suppressLocalWrite(path),
        });
        this.confirmRollback = false;
        this.localEntries = null;
        if (result.restored > 0 || result.deleted > 0) this.plugin.markLocalDirty(false);
        new Notice(`整库回退完成：恢复 ${result.restored} 个文件，删除 ${result.deleted} 个多余文件，原版本已备份 ${result.backedUp} 个。核对无误后点击「立即同步」即可推送云端。`, 8000);
      } finally {
        notice.hide();
      }
    }));
  }

  private async restoreLocalEntry(entry: LocalHistoryEntry, mode: "overwrite" | "copy"): Promise<void> {
    await this.runAction(() => this.plugin.runRestore(async () => {
      const vaultIO = this.plugin.getVaultIO();
      const original = mode === "overwrite" ? await vaultIO.contentHash(entry.originalPath) : undefined;
      const bytes = await vaultIO.readFile(entry.archivePath);
      const d = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      const ts = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
      const result = await vaultIO.restoreBytesToVault(
        entry.originalPath,
        bytes,
        mode,
        this.plugin.settings.historyDir,
        ts,
        path => this.plugin.suppressLocalWrite(path),
        original,
      );
      this.plugin.markLocalDirty();
      this.localEntries = null;
      const backupNote = result.backupPath ? "（原文件已自动备份至历史目录）" : "";
      new Notice(`已恢复：${result.restoredPath}${backupNote}`);
    }));
  }
}
