import { Modal, type App } from "obsidian";
import type { Direction, SourcePreview } from "../sync-source";
import type { PluginSettings } from "../types";

export class SourceModal extends Modal {
  private choice: Direction | null = null;

  private constructor(
    app: App,
    private readonly preview: SourcePreview,
    private readonly settings: PluginSettings,
    private readonly finish: (choice: Direction | null) => void,
  ) {
    super(app);
  }

  static ask(app: App, preview: SourcePreview, settings: PluginSettings, signal: AbortSignal): Promise<Direction | null> {
    if (signal.aborted) return Promise.resolve(null);
    return new Promise(resolve => {
      const modal = new SourceModal(app, preview, settings, choice => {
        signal.removeEventListener("abort", dismiss);
        resolve(choice);
      });
      const dismiss = () => modal.close();
      signal.addEventListener("abort", dismiss, { once: true });
      modal.open();
    });
  }

  onOpen(): void {
    this.setTitle("确认同步方向");
    const { backend, s3, webdav } = this.settings;
    const url = new URL(backend === "s3" ? s3.endpoint : webdav.url);
    const folder = backend === "s3" ? [s3.bucket, s3.prefix] : [webdav.prefix];
    this.contentEl.createDiv({ cls: "snapshot-sync-source-path",
      text: [url.host + url.pathname.replace(/\/+$/, ""), ...folder].filter(Boolean).join("/") });
    this.contentEl.createEl("p", { text: "云端位置已更换，或旧版本记录无法确认来源。请选择以哪一端为准。忽略的文件不参与此次同步。" });
    const confirm = this.contentEl.createEl("button", { text: "确认同步", cls: "mod-warning" });
    confirm.disabled = true;
    const options = this.contentEl.createDiv({ cls: "snapshot-sync-directions" });
    let selected: Direction | undefined;
    for (const direction of ["upload", "download"] as const) {
      const plan = this.preview[direction];
      const upload = direction === "upload";
      const changes = upload ? plan.uploadFiles : plan.downloadFiles;
      const removes = upload ? plan.deleteRemotePaths : plan.deleteLocalPaths;
      const existing = new Set(this.preview[upload ? "download" : "upload"].finalFiles.map(file => file.path));
      const overwrite = changes.filter(file => existing.has(file.path)).length;
      const side = upload ? "云端" : "本地";
      const label = options.createEl("label", { cls: "snapshot-sync-direction" });
      const radio = label.createEl("input", { type: "radio" });
      radio.name = "snapshot-sync-direction";
      radio.onchange = () => {
        selected = direction;
        confirm.disabled = false;
        confirm.setText(upload ? "确认更新云端" : "确认更新本地");
      };
      const body = label.createDiv();
      body.createEl("strong", { text: upload ? "以本地为准，上传到云端" : "以云端为准，下载到本地" });
      body.createDiv({ text: `${side}新增 ${changes.length - overwrite} · 覆盖 ${overwrite} · 删除 ${removes.length}` });
      if (changes.length || removes.length) {
        const detail = options.createEl("details");
        detail.createEl("summary", { text: "查看" + side + "变更" });
        const list = detail.createEl("ul", { cls: "snapshot-sync-modal-summary" });
        for (const path of removes) list.createEl("li", { text: "删除 · " + path });
        for (const file of changes) list.createEl("li", { text: (existing.has(file.path) ? "覆盖 · " : "新增 · ") + file.path });
      }
    }
    this.contentEl.createDiv({ cls: "snapshot-sync-warning", text: "本地被覆盖或删除的文件会先归档。上传会替换当前云端快照，确认前请核对方向。" });
    const actions = this.contentEl.createDiv({ cls: "snapshot-sync-modal-actions" });
    actions.createEl("button", { text: "取消" }).onclick = () => this.close();
    actions.appendChild(confirm);
    confirm.onclick = () => {
      if (!selected) return;
      this.choice = selected;
      this.close();
    };
  }

  onClose(): void {
    this.contentEl.empty();
    this.finish(this.choice);
  }
}
