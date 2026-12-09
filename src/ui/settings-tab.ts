import { Notice, PluginSettingTab, Setting, type App } from "obsidian";
import { createBackend } from "../engine";
import { normalizePath } from "../ignore";
import type SnapshotSyncPlugin from "../main";
import type { BackendType, PluginSettings } from "../types";

type NumericSetting = {
  [K in keyof PluginSettings]: PluginSettings[K] extends number ? K : never;
}[keyof PluginSettings];

type ToggleSetting = {
  [K in keyof PluginSettings]: PluginSettings[K] extends boolean ? K : never;
}[keyof PluginSettings];

export class SnapshotSyncSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: SnapshotSyncPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    const settings = this.plugin.settings;
    containerEl.empty();

    this.toggle("启用自动同步", "在笔记变动以及启用的生命周期事件（启动、切回窗口、退出）时自动同步。", "enabled");

    new Setting(containerEl)
      .setName("配置迁移（导入 / 导出）")
      .setDesc("将完整同步配置（含云端密钥与加密口令）打包为 .zip 压缩包以迁移到其他设备；导入同时支持 .zip 与 .json。请注意妥善保管导出文件，传输完成后及时清理。")
      .addButton(button => button
        .setButtonText("导出配置 (.zip)")
        .onClick(async () => {
          button.setDisabled(true);
          try {
            await this.plugin.exportConfig();
          } finally {
            button.setDisabled(false);
          }
        }))
      .addButton(button => button
        .setButtonText("导入配置")
        .setCta()
        .onClick(async () => {
          button.setDisabled(true);
          try {
            await this.plugin.importConfig(() => this.display());
          } finally {
            button.setDisabled(false);
          }
        }));

    new Setting(containerEl).setName("云端存储").setHeading();
    const backendFields = containerEl.createDiv();
    new Setting(containerEl)
      .setName("存储后端")
      .setDesc("选择 S3 兼容对象存储或 WebDAV 作为云端仓库。")
      .addDropdown(dropdown => dropdown
        .addOption("s3", "S3 兼容存储（R2 / MinIO / OSS / B2 等）")
        .addOption("webdav", "WebDAV")
        .setValue(settings.backend)
        .onChange(async value => {
          settings.backend = value as BackendType;
          this.displayBackend(backendFields);
          await this.plugin.saveSettings();
        }));
    containerEl.appendChild(backendFields);
    this.displayBackend(backendFields);

    new Setting(containerEl)
      .setName("连接测试")
      .setDesc("验证当前云端地址、鉴权信息与存储路径是否可正常访问。")
      .addButton(button => button
        .setButtonText("测试连接")
        .onClick(async () => {
          button.setDisabled(true);
          try {
            await createBackend(settings).checkConnectivity();
            new Notice("CAS Snapshot Sync：云端存储连接成功");
          } catch (error) {
            new Notice(`CAS Snapshot Sync 连接失败：${error instanceof Error ? error.message : String(error)}`);
          } finally {
            button.setDisabled(false);
          }
        }));

    new Setting(containerEl).setName("数据加密").setHeading();
    const encryptionFields = containerEl.createDiv();
    new Setting(containerEl)
      .setName("启用端到端加密")
      .setDesc("开启后使用 AES-256-GCM 在本地加密再上传；关闭后仅做分块与压缩。同一云端仓库不可混用两种模式。")
      .addToggle(toggle => toggle
        .setValue(settings.enableEncryption)
        .onChange(async value => {
          settings.enableEncryption = value;
          this.displayEncryption(encryptionFields);
          await this.plugin.saveSettings();
        }));
    containerEl.appendChild(encryptionFields);
    this.displayEncryption(encryptionFields);

    new Setting(containerEl).setName("文件与冲突策略").setHeading();
    this.number("分块大小（字节）", "默认 1048576（1 MB）。所有设备请保持一致。", "chunkSizeBytes", 1);
    this.number("单文件大小上限（MB）", "超过此大小的附件将跳过同步；填 0 表示不限制。", "maxFileSizeMB", 0, false);
    this.number("并发传输数", "同时上传或下载的最大分块数（移动端建议设为 1~3）。", "concurrency", 1);
    this.toggle(`同步 ${this.app.vault.configDir} 配置目录`, "同步主题、样式片段及其他插件配置（始终自动排除 workspace*.json 和本插件本地状态）。", "syncObsidianConfig");
    this.toggle("生成冲突副本", "发生双端同时修改冲突时，除归档到历史目录外，还在原目录旁生成 .conflict 副本提醒。", "generateConflictCopy");
    new Setting(containerEl)
      .setName("历史备份目录")
      .setDesc("相对于仓库根目录的路径，用于永久归档冲突中被覆盖的旧版本。")
      .addText(text => text
        .setValue(settings.historyDir)
        .onChange(async value => {
          const path = normalizePath(value.trim());
          const valid = path !== "" && path.split("/").every(segment => segment !== "." && segment !== "..");
          text.inputEl.setCustomValidity(valid ? "" : "请输入有效的库内相对目录路径");
          if (!valid) return;
          settings.historyDir = path;
          await this.plugin.saveSettings();
        }));
    this.number("批量删除确认阈值", "单次同步删除本地或云端文件数达到该值时弹窗确认；填 0 关闭确认。", "confirmDeleteThreshold", 0);

    new Setting(containerEl).setName("自动同步时机").setHeading();
    this.number("编辑静默防抖（秒）", "停止修改后等待多久自动触发同步。", "debounceSeconds", 0, false);
    this.number("最长等待时间（秒）", "持续编辑期间距离首次改动最长等待多久兜底同步一次。", "maxWaitSeconds", 0, false);
    this.toggle("启动时同步", "Obsidian 加载完成工作区后自动执行一次同步。", "syncOnStartup");
    this.toggle("切回窗口时检查更新", "切回 Obsidian 时执行轻量的无锁云端指针检查（30 秒内节流），有更新才拉取。", "syncOnFocus");
    this.toggle("退出前冲刷未同步修改", "关闭 Obsidian 时若仍有待同步改动，尽力执行一次同步。", "syncOnExit");

    new Setting(containerEl).setName("云端存储与历史维护").setHeading();
    new Setting(containerEl)
      .setName("历史快照与恢复")
      .setDesc("浏览云端历史快照与本地冲突/回退归档，支持预览、单文件恢复或整库回退。")
      .addButton(button => button
        .setButtonText("浏览与恢复历史")
        .onClick(() => this.plugin.openHistoryModal()));
    this.number("保留快照数量", "手动清理（GC）时保留最新的多少个历史快照（始终保留当前最新快照）。", "gcKeepSnapshots", 1);
    new Setting(containerEl)
      .setName("清理云端冗余对象（GC）")
      .setDesc("获取云端锁后，清理超出保留数量的旧快照索引以及不再被引用的孤儿分块。")
      .addButton(button => button
        .setButtonText("立即清理云端存储")
        .onClick(async () => {
          button.setDisabled(true);
          try {
            await this.plugin.cleanCloudStorage();
          } finally {
            button.setDisabled(false);
          }
        }));
  }

  private displayBackend(container: HTMLElement): void {
    container.empty();
    const { backend, s3, webdav } = this.plugin.settings;
    if (backend === "s3") {
      this.text(container, "Endpoint 地址", s3.endpoint, value => { s3.endpoint = value.trim(); }, false, "例如 https://xxx.r2.cloudflarestorage.com");
      this.text(container, "Region 区域", s3.region, value => { s3.region = value.trim(); }, false, "例如 auto 或 us-east-1");
      this.text(container, "Bucket 存储桶名称", s3.bucket, value => { s3.bucket = value.trim(); });
      this.text(container, "Access Key ID", s3.accessKeyId, value => { s3.accessKeyId = value.trim(); });
      this.text(container, "Secret Access Key", s3.secretAccessKey, value => { s3.secretAccessKey = value; }, true);
      this.text(container, "对象前缀（可选）", s3.prefix ?? "", value => { s3.prefix = value.trim(); }, false, "例如 obsidian/my-vault");
      new Setting(container)
        .setName("强制 Path-Style 路径风格")
        .setDesc("MinIO、Garage、Cloudflare R2 及多数自建 S3 兼容服务建议开启。")
        .addToggle(toggle => toggle
          .setValue(s3.forcePathStyle)
          .onChange(async value => {
            s3.forcePathStyle = value;
            await this.plugin.saveSettings();
          }));
    } else {
      this.text(container, "WebDAV 服务地址", webdav.url, value => { webdav.url = value.trim(); }, false, "例如 https://dav.example.com/dav");
      this.text(container, "用户名", webdav.username, value => { webdav.username = value; });
      this.text(container, "密码 / 应用密码", webdav.password, value => { webdav.password = value; }, true);
      this.text(container, "目录前缀（可选）", webdav.prefix, value => { webdav.prefix = value.trim(); }, false, "例如 obsidian-sync");
    }
  }

  private displayEncryption(container: HTMLElement): void {
    container.empty();
    const settings = this.plugin.settings;
    if (settings.enableEncryption) {
      this.text(container, "端到端加密口令", settings.passphrase, value => { settings.passphrase = value; }, true, "请输入强口令并务必妥善备份");
      const warning = container.createDiv({ cls: "snapshot-sync-warning" });
      warning.createEl("strong", { text: "重要安全提示：请务必妥善保存加密口令！" });
      warning.createDiv({
        text: "该口令仅保存在本机，不会上传到云端服务器。一旦丢失或遗忘口令，云端所有已加密的快照与笔记数据将永久无法解密恢复，任何人都无法找回。建议立即备份至密码管理器，并确保所有同步设备填写完全一致的口令。",
      });
    } else {
      const info = container.createDiv({ cls: "snapshot-sync-info" });
      info.createDiv({
        text: "当前为不加密模式（仅分块压缩）：无忘记口令导致数据不可恢复的风险，但拥有云端存储访问权限的服务商或账号持有者可还原笔记内容。注意：请勿将不加密模式指向已加密的云端仓库路径。",
      });
    }
  }

  private text(
    container: HTMLElement,
    name: string,
    value: string,
    update: (value: string) => void,
    secret = false,
    placeholder?: string,
  ): void {
    new Setting(container).setName(name).addText(text => {
      if (secret) text.inputEl.type = "password";
      if (placeholder) text.setPlaceholder(placeholder);
      text.setValue(value).onChange(async next => {
        update(next);
        await this.plugin.saveSettings();
      });
    });
  }

  private toggle(name: string, desc: string, key: ToggleSetting): void {
    new Setting(this.containerEl).setName(name).setDesc(desc).addToggle(toggle => toggle
      .setValue(this.plugin.settings[key]).onChange(async value => {
        this.plugin.settings[key] = value;
        await this.plugin.saveSettings();
      }));
  }

  private number(name: string, desc: string, key: NumericSetting, min: number, integer = true): void {
    new Setting(this.containerEl).setName(name).setDesc(desc).addText(text => {
      text.inputEl.type = "number";
      text.inputEl.min = String(min);
      text.inputEl.step = integer ? "1" : "any";
      text.setValue(String(this.plugin.settings[key])).onChange(async value => {
        const number = Number(value);
        if (value === "" || !Number.isFinite(number) || number < min || (integer && !Number.isSafeInteger(number))) return;
        this.plugin.settings[key] = number;
        await this.plugin.saveSettings();
      });
    });
  }
}
