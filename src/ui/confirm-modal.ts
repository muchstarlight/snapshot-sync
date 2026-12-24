import { Modal, type App } from "obsidian";
import type { MergePlan } from "../types";

export class SyncConfirmModal extends Modal {
  private confirmed = false;

  constructor(
    app: App,
    private readonly plan: MergePlan,
    private readonly reasons: string[],
    private readonly resolve: (confirmed: boolean) => void,
  ) {
    super(app);
  }

  static confirmCleanup(app: App, keep: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    return new Promise(resolve => {
      const modal = new Modal(app);
      let confirmed = false;
      const close = () => modal.close();
      modal.onClose = () => {
        signal.removeEventListener("abort", close);
        resolve(confirmed);
      };
      signal.addEventListener("abort", close, { once: true });
      modal.setTitle("清理云端存储？");
      modal.contentEl.createEl("p", { text: `保留最近 ${keep} 个快照和当前快照。其余快照及失去引用的分块将永久删除。` });
      const actions = modal.contentEl.createDiv({ cls: "snapshot-sync-modal-actions" });
      actions.createEl("button", { text: "取消" }).onclick = close;
      actions.createEl("button", { text: "确认清理", cls: "mod-warning" }).onclick = () => {
        confirmed = true;
        close();
      };
      modal.open();
    });
  }

  static ask(app: App, plan: MergePlan, reasons: string[], signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise(resolve => {
      const modal = new SyncConfirmModal(app, plan, reasons, confirmed => {
        signal?.removeEventListener("abort", dismiss);
        resolve(confirmed);
      });
      const dismiss = () => modal.close();
      signal?.addEventListener("abort", dismiss, { once: true });
      modal.open();
    });
  }

  onOpen(): void {
    this.setTitle("确认执行快照同步");
    const reasons = this.contentEl.createEl("ul");
    for (const reason of this.reasons) reasons.createEl("li", { text: reason });

    const summary = this.contentEl.createDiv({ cls: "snapshot-sync-modal-summary" });
    const groups = [
      { label: "上传文件", paths: this.plan.uploadFiles.map(file => file.path) },
      { label: "下载文件", paths: this.plan.downloadFiles.map(file => file.path) },
      { label: "删除本地", paths: this.plan.deleteLocalPaths },
      { label: "删除云端", paths: this.plan.deleteRemotePaths },
      { label: "冲突处理", paths: this.plan.conflicts.map(conflict => conflict.path) },
    ];
    for (const { label, paths } of groups) summary.createDiv({ text: `${label}：${paths.length} 个` });
    const samples = summary.createEl("ul");
    for (let i = 0, shown = 0; shown < 20; i++) {
      let added = false;
      for (const { label, paths } of groups) {
        if (i >= paths.length || shown >= 20) continue;
        samples.createEl("li", { text: `${label} · ${paths[i]}` });
        shown++;
        added = true;
      }
      if (!added) break;
    }

    const actions = this.contentEl.createDiv({ cls: "snapshot-sync-modal-actions" });
    actions.createEl("button", { text: "取消" }).onclick = () => this.close();
    actions.createEl("button", { text: "确认继续", cls: "mod-cta" }).onclick = () => {
      this.confirmed = true;
      this.close();
    };
  }

  onClose(): void {
    this.contentEl.empty();
    this.resolve(this.confirmed);
  }
}
