import { Notice, Platform, Plugin, TFolder, type TAbstractFile } from "obsidian";
import { buildConfigZip, parseConfigFile, pickConfigFile, saveConfigZip } from "./config-transfer";
import { SyncCancelledError, SyncEngine, type SyncHooks } from "./engine";
import { normalizePath, PathFilter } from "./ignore";
import { CloudSyncChangedError } from "./lock";
import { DEFAULT_SETTINGS, type PluginSettings, type SyncStatus } from "./types";
import { SourceModal } from "./ui/source-modal";
import { SyncConfirmModal } from "./ui/confirm-modal";
import { HistoryModal } from "./ui/history-modal";
import { SnapshotSyncSettingTab } from "./ui/settings-tab";
import { VaultIO } from "./vault-io";

const statusLabels: Record<SyncStatus, string> = {
  idle: "已同步", syncing: "同步中", pending: "待同步", conflict: "有冲突", error: "错误",
};

export default class SnapshotSyncPlugin extends Plugin {
  declare settings: PluginSettings;
  private vaultIO!: VaultIO;
  private pathFilter!: PathFilter;
  private statusBar?: HTMLElement;
  private settingsTab?: SnapshotSyncSettingTab;
  syncStatus: { state: SyncStatus; message: string } = { state: "idle", message: "尚未同步" };
  private ribbon!: HTMLElement;
  private readonly suppressedPaths = new Map<string, number>();
  private readonly modalLifetime = new AbortController();
  private filterRevision = 0;
  private filterSettings = "";
  private dirty = false;
  private task?: "sync" | "gc" | "restore";
  private settingsRevision = 0;
  private rerunPending = false;
  private quietTimer?: number;
  private maxWaitTimer?: number;
  private lastFocusCheck = -Infinity;
  private unloaded = false;

  async onload(): Promise<void> {
    const rawSaved: unknown = await this.loadData();
    const saved = (typeof rawSaved === "object" && rawSaved !== null && !Array.isArray(rawSaved))
      ? rawSaved as Partial<PluginSettings>
      : null;
    this.settings = {
      ...DEFAULT_SETTINGS, ...saved,
      enableEncryption: saved?.enableEncryption ?? (saved?.passphrase?.trim() ? true : DEFAULT_SETTINGS.enableEncryption),
      s3: { ...DEFAULT_SETTINGS.s3, ...saved?.s3 },
      webdav: { ...DEFAULT_SETTINGS.webdav, ...saved?.webdav },
    };
    this.vaultIO = new VaultIO(this.app.vault);
    this.pathFilter = new PathFilter(this.settings, "", this.app.vault.configDir);
    this.ribbon = this.addRibbonIcon("refresh-cw", "立即同步", () => void this.runSync(true));
    if (!Platform.isMobile) {
      this.statusBar = this.addStatusBarItem();
      this.statusBar.addClass("snapshot-sync-status");
      this.registerDomEvent(this.statusBar, "click", () => void this.runSync(true));
    }
    this.setStatus("idle", "尚未同步");
    this.addCommand({ id: "sync-now", name: "立即同步", callback: () => void this.runSync(true) });
    this.addCommand({ id: "verify-sync", name: "完整校验并同步", callback: () => void this.syncNow(true) });
    this.addCommand({ id: "check-cloud-updates", name: "检查云端更新", callback: () => void this.checkCloud(true) });
    this.addCommand({ id: "open-history", name: "浏览与恢复历史快照", callback: () => this.openHistoryModal() });
    this.addCommand({ id: "export-config", name: "导出同步配置（.zip）", callback: () => void this.exportConfig() });
    this.addCommand({ id: "import-config", name: "导入同步配置（.zip / .json）", callback: () => void this.importConfig() });
    this.addCommand({ id: "clean-cloud-storage", name: "清理云端冗余对象（GC）", callback: () => void this.cleanCloudStorage() });
    this.settingsTab = new SnapshotSyncSettingTab(this.app, this);
    this.addSettingTab(this.settingsTab);

    this.app.workspace.onLayoutReady(() => {
      if (this.unloaded) return;
      void this.refreshPathFilter();
      const vault = this.app.vault;
      this.registerEvent(vault.on("create", file => {
        if (!(file instanceof TFolder)) this.onVaultChange(file);
      }));
      this.registerEvent(vault.on("modify", file => this.onVaultChange(file)));
      this.registerEvent(vault.on("delete", file => this.onVaultChange(file)));
      this.registerEvent(vault.on("rename", (file, oldPath) => this.onVaultChange(file, oldPath)));
      this.registerDomEvent(window, "focus", () => this.onFocus());
      this.registerDomEvent(document, "visibilitychange", () => {
        if (document.visibilityState === "visible") this.onFocus();
      });
      if (this.settings.enabled && this.settings.syncOnStartup) void this.runSync();
    });
    this.registerDomEvent(window, "beforeunload", () => this.flushOnExit());
  }

  onunload(): void {
    this.unloaded = true;
    this.modalLifetime.abort();
    this.clearSyncTimers();
    this.flushOnExit();
    this.suppressedPaths.clear();
  }

  async exportConfig(): Promise<void> {
    try {
      const { filename, bytes } = buildConfigZip(this.copySettings());
      const result = await saveConfigZip(filename, bytes, this.vaultIO, this.settings.historyDir, path => this.suppressLocalWrite(path));
      if (!result.cancelled && !this.unloaded) new Notice(`快照同步：${result.message}`, 6000);
    } catch (error) {
      this.reportError(error, "导出配置失败", true);
    }
  }

  async importConfig(onImported?: () => void): Promise<void> {
    if (this.task) {
      new Notice("快照同步正在执行中，请完成后再导入配置");
      return;
    }
    try {
      const picked = await pickConfigFile();
      if (!picked) return;
      if (this.task) throw new Error("请等当前任务完成后再导入");
      const imported = parseConfigFile(picked.filename, picked.bytes);
      this.settings = imported;
      await this.saveSettings();
      onImported?.();
      if (!this.unloaded) new Notice("快照同步：配置导入成功！建议点击「测试连接」验证云端连通性", 6000);
    } catch (error) {
      this.reportError(error, "导入配置失败", true);
    }
  }

  openHistoryModal(): void {
    if (this.task) {
      new Notice("快照同步正在执行中，请完成后再操作历史恢复");
      return;
    }
    new HistoryModal(this.app, this).open();
  }

  getSettingsSnapshot(): PluginSettings {
    return this.copySettings();
  }

  getVaultIO(): VaultIO {
    return this.vaultIO;
  }

  suppressLocalWrite(path: string): void {
    this.suppressedPaths.set(path, Date.now() + 2000);
  }

  markLocalDirty(autoSchedule = true): void {
    this.dirty = true;
    if (!this.task) this.setStatus("pending");
    if (autoSchedule && this.settings.enabled) this.scheduleSync();
  }

  async saveSettings(): Promise<void> {
    this.settingsRevision++;
    if (!this.task) this.setStatus("pending", "设置已更新，待同步");
    else this.settingsTab?.refreshStatus();
    const settings = this.copySettings();
    const refreshing = this.filterSettings !== this.pathFilterSettings() ? this.refreshPathFilter() : undefined;
    if (!settings.enabled) this.clearSyncTimers();
    else if (this.dirty && this.quietTimer === undefined && this.maxWaitTimer === undefined) this.scheduleSync();
    await this.saveData(settings);
    await refreshing;
  }

  private copySettings(): PluginSettings {
    const { s3, webdav } = this.settings;
    return { ...this.settings, s3: { ...s3 }, webdav: { ...webdav } };
  }

  private pathFilterSettings(): string {
    return JSON.stringify([this.settings.historyDir, this.settings.syncObsidianConfig]);
  }

  private async refreshPathFilter(): Promise<void> {
    const revision = ++this.filterRevision;
    this.filterSettings = this.pathFilterSettings();
    try {
      const filter = await this.vaultIO.loadPathFilter(this.copySettings());
      if (revision === this.filterRevision) this.pathFilter = filter;
    } catch (error) {
      if (revision === this.filterRevision) this.reportError(error, "读取 .syncignore 失败", false);
    }
  }

  private onVaultChange(file: TAbstractFile, oldPath?: string): void {
    const now = Date.now();
    for (const [path, expires] of this.suppressedPaths) {
      if (expires <= now) this.suppressedPaths.delete(path);
    }
    const paths = [normalizePath(file.path)];
    if (oldPath !== undefined) paths.push(normalizePath(oldPath));
    for (const path of paths) this.vaultIO.invalidate(path);
    if (paths.includes(".syncignore")) void this.refreshPathFilter();
    if (paths.length === 1 && this.suppressedPaths.delete(paths[0])) return;
    if (!this.settings.enabled || !paths.some(path => !this.suppressedPaths.has(path) &&
      (path === ".syncignore" || !this.pathFilter.shouldSkipPath(file instanceof TFolder ? `${path}/` : path)))) return;
    this.dirty = true;
    if (!this.task) this.setStatus("pending");
    this.scheduleSync();
  }

  private scheduleSync(): void {
    const trigger = () => void this.runSync();
    window.clearTimeout(this.quietTimer);
    this.quietTimer = window.setTimeout(trigger, this.settings.debounceSeconds * 1000);
    if (this.maxWaitTimer === undefined) {
      this.maxWaitTimer = window.setTimeout(trigger, this.settings.maxWaitSeconds * 1000);
    }
  }

  private clearSyncTimers(): void {
    window.clearTimeout(this.quietTimer);
    window.clearTimeout(this.maxWaitTimer);
    this.quietTimer = this.maxWaitTimer = undefined;
  }

  private onFocus(): void {
    const now = Date.now();
    if (!this.settings.enabled || !this.settings.syncOnFocus || now - this.lastFocusCheck < 30_000) return;
    this.lastFocusCheck = now;
    void this.checkCloud(false);
  }

  async checkCloud(manual: boolean): Promise<void> {
    if (this.task) {
      if (manual) new Notice("快照同步正在执行中，请稍候");
      return;
    }
    try {
      const { hasRemoteChanges } = await new SyncEngine(this.copySettings(), this.vaultIO).preflight();
      if (this.unloaded) return;
      if (manual) new Notice(hasRemoteChanges ? "快照同步：检测到云端有新版本" : "快照同步：云端已是最新，无更新");
      else if (hasRemoteChanges && this.settings.enabled) await this.runSync();
    } catch (error) {
      this.reportError(error, "检查云端更新失败", manual);
    }
  }

  private shouldFlush(): boolean {
    return this.dirty && this.settings.enabled && this.settings.syncOnExit;
  }

  private flushOnExit(): void {
    if (this.shouldFlush()) void this.runSync(false, true);
  }

  async runRestore(restore: () => Promise<void>): Promise<void> {
    if (this.task) throw new Error("请先等待当前任务完成");
    this.task = "restore";
    this.clearSyncTimers();
    this.setStatus("syncing", "正在恢复文件");
    try {
      await restore();
      this.setStatus(this.dirty ? "pending" : "idle");
    } catch (error) {
      this.setStatus("error", "恢复未完成，请核对本地文件");
      throw error;
    } finally {
      this.task = undefined;
      this.runPendingSync();
    }
  }

  syncNow(fullCheck = false): Promise<void> {
    return this.runSync(true, false, fullCheck);
  }

  private async runSync(manual = false, exiting = false, fullCheck = false): Promise<void> {
    this.clearSyncTimers();
    if (this.task) {
      if (manual) new Notice("请先等待当前任务完成");
      else if (this.task !== "restore") this.rerunPending = true;
      return;
    }
    this.task = "sync";
    const wasDirty = this.dirty;
    this.dirty = false;
    this.setStatus("syncing");
    try {
      const revision = this.settingsRevision;
      const settings = this.copySettings();
      const engine = new SyncEngine(settings, this.vaultIO);
      const hooks: SyncHooks = {
        fullCheck,
        isCurrent: () => revision === this.settingsRevision && (!this.unloaded || exiting),
        onSelectDirection: manual ? preview => SourceModal.ask(this.app, preview, settings, this.modalLifetime.signal) : undefined,
        onProgress: message => this.setStatus("syncing", message),
        onConfirm: (plan, reasons) => exiting ? Promise.resolve(false) :
          SyncConfirmModal.ask(this.app, plan, reasons, this.modalLifetime.signal),
        onLocalWrite: path => { this.suppressedPaths.set(path, Date.now() + 2000); },
      };
      const result = await engine.sync(hooks).catch(async (error: unknown) => {
        if (!(error instanceof CloudSyncChangedError)) throw error;
        this.setStatus("syncing", "云端状态已变化，即将自动重试");
        await new Promise<void>(resolve => window.setTimeout(resolve, 1500));
        return engine.sync(hooks);
      });
      this.setStatus(this.dirty ? "pending" : result.conflicts.length ? "conflict" : "idle");
      if (!this.unloaded && !exiting && (manual || result.conflicts.length || result.skippedLarge.length)) {
        const parts: string[] = [];
        if (result.changed) {
          parts.push(`上传 ${result.uploaded}、下载 ${result.downloaded}、本地删 ${result.deletedLocal}、云端删 ${result.deletedRemote}`);
        } else {
          parts.push("无变更");
        }
        if (result.conflicts.length) parts.push(`冲突 ${result.conflicts.length} 个（旧版本已归档）`);
        if (result.skippedLarge.length) parts.push(`跳过超大文件 ${result.skippedLarge.length} 个`);
        new Notice(`快照同步完成：${parts.join("；")}`);
      }
    } catch (error) {
      this.dirty ||= wasDirty;
      if (error instanceof SyncCancelledError) this.setStatus("pending");
      else this.reportError(error, "同步失败", !exiting);
    } finally {
      this.task = undefined;
      this.runPendingSync();
    }
  }

  async cleanCloudStorage(): Promise<void> {
    if (this.task) {
      new Notice("快照同步正在执行中，请稍候");
      return;
    }
    const revision = this.settingsRevision;
    if (!await SyncConfirmModal.confirmCleanup(this.app, this.settings.gcKeepSnapshots, this.modalLifetime.signal)) return;
    if (this.task || this.unloaded || revision !== this.settingsRevision) {
      new Notice("任务或设置已变化，请重新确认清理");
      return;
    }
    this.task = "gc";
    this.setStatus("syncing", "正在清理云端存储");
    try {
      const result = await new SyncEngine(this.copySettings(), this.vaultIO).gc(message => this.setStatus("syncing", message));
      this.setStatus(this.dirty ? "pending" : "idle");
      if (!this.unloaded) {
        new Notice(`云端清理完成：保留 ${result.keptSnapshots} 个快照，清理 ${result.deletedIndexes} 个过期索引与 ${result.deletedChunks} 个孤儿分块`);
      }
    } catch (error) {
      this.reportError(error, "云端清理失败", true);
    } finally {
      this.task = undefined;
      this.runPendingSync();
    }
  }

  private runPendingSync(): void {
    if (!this.rerunPending) return;
    this.rerunPending = false;
    if (!this.unloaded || this.shouldFlush()) void this.runSync(false, this.unloaded);
  }

  private setStatus(status: SyncStatus, detail?: string): void {
    if (this.unloaded) return;
    this.syncStatus = { state: status, message: detail || statusLabels[status] };
    this.settingsTab?.refreshStatus();
    const label = "快照同步 · " + (status === "idle" && detail ? detail : statusLabels[status]);
    this.ribbon.setAttribute("aria-label", detail ? `立即同步 · ${detail}` : `立即同步 · ${label}`);
    if (this.statusBar) {
      this.statusBar.setText(label);
      this.statusBar.title = detail ?? "快照同步 · 点击立即同步";
    }
  }

  private reportError(error: unknown, operation: string, showNotice: boolean): void {
    const message = `${operation}：${error instanceof Error ? error.message : String(error)}`;
    this.setStatus("error", message);
    if (showNotice && !this.unloaded) new Notice(`快照同步 · ${message}`);
  }
}
