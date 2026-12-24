import { Notice, PluginSettingTab, Setting, setIcon, type App } from "obsidian";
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

const categories = [
  { name: "连接", icon: "cloud" },
  { name: "同步", icon: "refresh-cw" },
  { name: "文件", icon: "folder" },
  { name: "历史", icon: "history" },
  { name: "维护", icon: "sliders-horizontal" },
] as const;
type Category = typeof categories[number]["name"];

export class SnapshotSyncSettingTab extends PluginSettingTab {
  private active: Category = "连接";
  private search!: HTMLInputElement;
  private status?: HTMLElement;
  private subtitle!: HTMLElement;
  private syncButton!: HTMLButtonElement;
  private empty!: HTMLElement;
  private readonly tabs = new Map<Category, HTMLButtonElement>();
  private readonly groups = new Map<HTMLElement, Category>();

  constructor(app: App, private readonly plugin: SnapshotSyncPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl: root } = this;
    root.empty();
    root.addClass("snapshot-sync-settings");
    this.groups.clear();
    this.tabs.clear();

    const overview = root.createDiv({ cls: "snapshot-sync-overview" });
    const summary = overview.createDiv({ cls: "snapshot-sync-overview-text" });
    this.status = summary.createDiv({ cls: "snapshot-sync-live" });
    this.status.setAttribute("role", "status");
    this.subtitle = summary.createDiv({ cls: "snapshot-sync-subtitle" });
    const actions = overview.createDiv({ cls: "snapshot-sync-quick" });
    this.syncButton = actions.createEl("button", { text: "立即同步", cls: "mod-cta" });
    this.syncButton.onclick = () => void this.plugin.syncNow();
    actions.createEl("button", { text: "历史恢复" }).onclick = () => this.plugin.openHistoryModal();
    this.refreshStatus();

    const nav = root.createDiv({ cls: "snapshot-sync-nav" });
    nav.setAttribute("role", "group");
    nav.setAttribute("aria-label", "设置分类");
    for (const { name, icon } of categories) {
      const button = nav.createEl("button");
      setIcon(button.createSpan(), icon);
      button.createSpan({ text: name });
      button.onclick = () => {
        this.active = name;
        this.search.value = "";
        this.filter();
      };
      this.tabs.set(name, button);
    }
    const field = root.createDiv({ cls: "snapshot-sync-find" });
    setIcon(field.createSpan(), "search");
    this.search = field.createEl("input", { type: "search", placeholder: "搜索所有设置，如口令、附件、导入…" });
    this.search.setAttribute("aria-label", "搜索所有设置");
    this.search.oninput = () => this.filter();
    this.empty = root.createDiv({ cls: "snapshot-sync-history-empty", text: "没有匹配的设置，请更换关键词。" });
    this.connection();
    this.schedule();
    this.files();
    this.history();
    this.maintenance();
    this.filter();
  }

  refreshStatus(): void {
    if (!this.status) return;
    const { backend, s3, webdav, enabled, enableEncryption } = this.plugin.settings;
    const configured = backend === "s3" ? s3.endpoint && s3.bucket : webdav.url;
    const { state, message } = this.plugin.syncStatus;
    this.status.dataset.state = state;
    this.status.setText(!configured && state === "idle" ? "请先连接云端" : message);
    this.subtitle.setText([backend === "s3" ? "S3" : "WebDAV", enableEncryption ? "端到端加密" : "未加密",
      enabled ? "自动同步" : "手动同步"].join(" · "));
    this.syncButton.disabled = state === "syncing" || !configured;
  }

  private group(category: Category, title: string): HTMLElement {
    const group = this.containerEl.createDiv({ cls: "snapshot-sync-group" });
    this.groups.set(group, category);
    group.createEl("h3", { text: title });
    return group.createDiv({ cls: "snapshot-sync-fields" });
  }

  private filter(): void {
    const query = this.search.value.trim().toLowerCase();
    let hits = 0;
    for (const [name, button] of this.tabs) {
      button.setAttribute("aria-pressed", String(!query && name === this.active));
    }
    for (const [group, category] of this.groups) {
      const title = category + group.querySelector("h3")?.textContent;
      let visible = false;
      for (const row of Array.from(group.querySelectorAll<HTMLElement>(".setting-item"))) {
        const content = (title + " " + row.textContent).toLowerCase();
        const match = query ? query.split(/\s+/).every(word => content.includes(word)) : category === this.active;
        row.hidden = !match;
        visible ||= match;
      }
      group.hidden = !visible;
      if (visible) hits++;
    }
    this.empty.hidden = hits > 0;
  }

  private connection(): void {
    const settings = this.plugin.settings;
    const cloud = this.group("连接", "云端存储");
    new Setting(cloud).setName("存储服务").setDesc("切换仓库后，请手动同步并核对方向。")
      .addDropdown(dropdown => dropdown.addOption("s3", "S3 兼容存储").addOption("webdav", "WebDAV")
        .setValue(settings.backend).onChange(async value => {
          settings.backend = value as BackendType;
          this.displayBackend(fields);
          this.filter();
          await this.plugin.saveSettings();
        }));
    const fields = cloud.createDiv();
    this.displayBackend(fields);
    this.action(cloud, "检查连接", "验证地址、账号和存储路径。", "测试连接", async () => {
      await createBackend(this.plugin.getSettingsSnapshot()).checkConnectivity();
      new Notice("云端存储连接成功");
    });

    const encryption = this.group("连接", "数据加密");
    this.toggle(encryption, "启用端到端加密", "同一仓库内所有设备应使用相同的加密模式和口令。", "enableEncryption", () => {
      this.displayEncryption(secret);
      this.filter();
    });
    const secret = encryption.createDiv();
    this.displayEncryption(secret);
    const transfer = this.group("连接", "配置迁移");
    this.action(transfer, "导入配置", "从另一台设备导入 ZIP 或 JSON，替换当前设置。", "选择文件",
      () => this.plugin.importConfig(() => this.display()));
    this.action(transfer, "导出配置", "ZIP 包含云端凭据和口令，请妥善保管，迁移后及时删除。", "导出 ZIP",
      () => this.plugin.exportConfig());
  }

  private schedule(): void {
    const timing = this.group("同步", "自动同步");
    this.toggle(timing, "启用自动同步", "关闭后仍可用顶部按钮或命令面板手动同步。", "enabled");
    this.toggle(timing, "启动时同步", "打开笔记库并加载完成后同步。", "syncOnStartup");
    this.toggle(timing, "切回窗口时检查更新", "检测到新快照时同步，每 30 秒最多检查一次。", "syncOnFocus");
    this.toggle(timing, "退出前尝试同步", "关闭时尽量提交待同步修改。系统强制退出可能中断传输。", "syncOnExit");
    const delay = this.group("同步", "编辑后的等待时间");
    this.number(delay, "停止编辑后（秒）", "每次编辑都会重新计时。", "debounceSeconds", 0, false);
    this.number(delay, "最长等待（秒）", "持续编辑时，从首次改动开始计算。", "maxWaitSeconds", 0, false);
  }

  private files(): void {
    const scope = this.group("文件", "同步范围");
    this.number(scope, "单文件上限（MB）", "跳过过大的附件。填 0 不限制。", "maxFileSizeMB", 0, false);
    this.toggle(scope, "同步 " + this.app.vault.configDir + " 配置目录",
      "包括主题和其他插件配置，也会包含隐藏文件。始终排除本插件和窗口布局文件。", "syncObsidianConfig");
    new Setting(scope).setName("排除文件和目录").setDesc("在笔记库根目录创建 .syncignore，每行一条规则，例如 private/ 或 *.zip。");
    const safety = this.group("文件", "冲突与删除");
    this.toggle(safety, "生成冲突副本", "冲突版本会归档。开启后还会在原文件旁生成 .conflict 副本。", "generateConflictCopy");
    this.number(safety, "批量删除确认阈值", "本地或云端删除数量达到此值时先确认。填 0 关闭。", "confirmDeleteThreshold", 0);
  }

  private history(): void {
    const history = this.group("历史", "快照与恢复");
    this.action(history, "浏览与恢复历史", "预览云端快照和本地归档，恢复单个文件或回退整个库。", "浏览历史",
      () => this.plugin.openHistoryModal());
    const settings = this.plugin.settings;
    new Setting(history).setName("历史备份目录").setDesc("库内相对路径。这里的备份不会自动同步。")
      .addText(text => text.setValue(settings.historyDir).onChange(async value => {
        const path = normalizePath(value.trim());
        const valid = path && path.split("/").every(part => part !== "." && part !== "..");
        text.inputEl.setCustomValidity(valid ? "" : "请输入有效的库内相对目录路径");
        if (!valid) return;
        settings.historyDir = path;
        await this.plugin.saveSettings();
      }));
    const cleanup = this.group("历史", "云端空间");
    this.number(cleanup, "保留快照数量", "仅在手动清理时生效，始终保留当前快照。", "gcKeepSnapshots", 1);
    this.action(cleanup, "清理云端存储", "移除过期快照和未被引用的分块，无法撤销。", "清理…",
      () => this.plugin.cleanCloudStorage());
  }

  private maintenance(): void {
    const tools = this.group("维护", "检查与校验");
    this.action(tools, "检查云端更新", "只比较云端版本，不修改文件。", "检查更新", () => this.plugin.checkCloud(true));
    this.action(tools, "完整校验并同步", "忽略本地缓存，重新计算文件哈希并同步。大库需要更长时间。", "校验并同步",
      () => this.plugin.syncNow(true));
    const tuning = this.group("维护", "传输性能");
    this.number(tuning, "并发传输数", "限制同时上传或下载的任务数。移动端建议 1–3。", "concurrency", 1);
    this.number(tuning, "分块大小（字节）", "默认 1048576（1 MB）。建议所有设备保持一致。", "chunkSizeBytes", 1);
  }

  private action(container: HTMLElement, name: string, desc: string, label: string, run: () => void | Promise<void>): void {
    new Setting(container).setName(name).setDesc(desc).addButton(button => button.setButtonText(label).onClick(async () => {
      button.setDisabled(true);
      try {
        await run();
      } catch (error) {
        new Notice(name + "失败：" + (error instanceof Error ? error.message : String(error)));
      } finally {
        button.setDisabled(false);
      }
    }));
  }

  private displayBackend(container: HTMLElement): void {
    container.empty();
    const { backend, s3, webdav } = this.plugin.settings;
    if (backend === "s3") {
      this.text(container, "Endpoint 地址", s3.endpoint, value => { s3.endpoint = value.trim(); }, false, "https://…");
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
      this.text(container, "WebDAV 服务地址", webdav.url, value => { webdav.url = value.trim(); }, false, "https://…/dav");
      this.text(container, "用户名", webdav.username, value => { webdav.username = value; });
      this.text(container, "密码 / 应用密码", webdav.password, value => { webdav.password = value; }, true);
      this.text(container, "目录前缀（可选）", webdav.prefix, value => { webdav.prefix = value.trim(); }, false, "例如 obsidian-sync");
    }
  }

  private displayEncryption(container: HTMLElement): void {
    container.empty();
    const settings = this.plugin.settings;
    if (settings.enableEncryption) {
      this.text(container, "端到端加密口令", settings.passphrase, value => { settings.passphrase = value; }, true, "输入加密口令");
      new Setting(container).setName("备份加密口令").setDesc("丢失口令后无法解密。请将口令另存到密码管理器。");
    } else {
      new Setting(container).setName("未加密").setDesc("任何能读取云端数据的人都可以还原笔记。");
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

  private toggle(container: HTMLElement, name: string, desc: string, key: ToggleSetting, changed?: () => void): void {
    new Setting(container).setName(name).setDesc(desc).addToggle(toggle => toggle
      .setValue(this.plugin.settings[key]).onChange(async value => {
        this.plugin.settings[key] = value;
        changed?.();
        await this.plugin.saveSettings();
      }));
  }

  private number(container: HTMLElement, name: string, desc: string, key: NumericSetting, min: number, integer = true): void {
    new Setting(container).setName(name).setDesc(desc).addText(text => {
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
