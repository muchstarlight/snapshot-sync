# CAS Snapshot Sync

A lightweight, cross-platform **content-addressed snapshot sync** plugin for Obsidian (Windows, macOS, Linux, Android, iOS) supporting **S3-compatible storage** (Cloudflare R2, MinIO, Backblaze B2, Aliyun OSS, etc.) and **WebDAV**, with optional end-to-end encryption (`AES-256-GCM`), three-way merge, conflict history archival, cloud snapshot rollback, and `.zip` config export/import.

> Architectural ideas are inspired by **[SiYuan Note](https://github.com/siyuan-note/siyuan)**'s open-source sync library **[siyuan-note/dejavu](https://github.com/siyuan-note/dejavu)**. This plugin is an independent clean-room TypeScript implementation tailored for Obsidian (no shared code or repository format) released under the **MIT License**.

[简体中文说明](#简体中文)

## Quick Start

1. **Install**: Search for **CAS Snapshot Sync** in Obsidian's Community Plugins browser, or download `main.js`, `manifest.json`, and `styles.css` from Releases into `<Vault>/.obsidian/plugins/cas-snapshot-sync/`.
2. **Configure Storage**: Open **Settings → CAS Snapshot Sync**, select **S3-compatible storage** or **WebDAV**, fill in credentials, and click **Test Connection**.
3. **Encryption**: End-to-end encryption is enabled by default. **Back up your passphrase safely** — it is never uploaded to the cloud, and losing it makes encrypted cloud data permanently unrecoverable. You can also disable encryption to use compressed chunk storage only (do not mix encrypted and unencrypted modes on the same remote path).
4. **Enable Sync & Migrate**: Turn on **Automatic sync** for event-debounced syncing, startup pull, focus preflight checks, and exit flush. Use **Export/Import Config (.zip)** to migrate settings across desktop and mobile, and **Browse & Restore History** to preview or restore individual files or roll back to any cloud snapshot.

---

<a id="简体中文"></a>

## 简体中文

一个简单、可靠的 **Obsidian 多端同步插件**（支持 Windows、macOS、Linux、Android、iOS）。你可以把笔记同步到自己的 **S3 存储**（如 Cloudflare R2、阿里云 OSS、MinIO、Backblaze B2）或 **WebDAV 网盘/NAS**，支持可选端到端加密，并自动保留冲突历史与云端快照以防数据丢失。

> 同步架构思路受开源项目 **[思源笔记（SiYuan）](https://github.com/siyuan-note/siyuan)** 的同步组件 **[siyuan-note/dejavu](https://github.com/siyuan-note/dejavu)** 启发，本项目为面向 Obsidian 的独立从零实现（不共享源码与云端仓库格式），采用 **MIT** 协议开源。

### 安装插件

#### 方式一：在 Obsidian 插件市场直接安装

1. 打开 Obsidian **设置 → 第三方插件**（如提示「安全模式」，请先关闭）。
2. 点击 **浏览**，搜索 **CAS Snapshot Sync**。
3. 点击 **安装**，完成后点击 **启用**。

#### 方式二：手动下载安装

1. 打开本仓库右侧的 **Releases** 页面，下载最新版本中的 3 个文件：
   - `main.js`
   - `manifest.json`
   - `styles.css`
2. 打开你的笔记库文件夹，进入 `.obsidian/plugins/`（如果看不到 `.obsidian`，请先在系统文件管理器中开启「显示隐藏文件」）。
3. 在里面新建一个名为 `cas-snapshot-sync` 的文件夹，把刚才下载的 3 个文件放进去。
4. 重启 Obsidian，在 **设置 → 第三方插件** 中启用 **CAS Snapshot Sync**。

### 3 步开始同步

打开 Obsidian **设置 → CAS Snapshot Sync**：

1. **填写云端账号并测试连接**：选择「S3 兼容存储」或「WebDAV」，填好连接参数后点击 **测试连接**（R2、MinIO 等兼容 S3 服务建议保持开启「强制 Path-Style」）。
2. **选择是否加密**：
   - **开启端到端加密（默认）**：输入你的加密口令，笔记在本地加密后再上传。⚠️ **请务必妥善保存口令**（建议存入密码管理器），口令不会上传云端，**一旦丢失，云端数据将永久无法解密恢复**；所有同步设备必须填写完全一致的口令。
   - **关闭端到端加密**：仅分块压缩后上传，无忘口令丢失数据风险，但云端存储持有者可还原内容。同一云端路径不可混用加密与不加密模式。
3. **打开「启用自动同步」**：编辑停顿后自动防抖同步（默认 20 秒），启动/切回窗口自动检查更新、退出前冲刷未同步改动，也可随时点击左侧边栏图标或状态栏立即同步。

### 常见问题

- **多台设备同时改了同一篇笔记怎么办？**
  不会静默丢内容。被替换的旧版本会自动备份到笔记库的 `.sync-history/` 文件夹，默认还会在原笔记旁边生成 `.conflict` 副本提醒你对比。
- **如何把配置快速同步到手机或其他电脑？**
  在插件设置页顶部点击 **导出配置 (.zip)** 保存压缩包（内含完整配置 JSON），传到另一台设备后点击 **导入配置** 选择该 `.zip` 文件即可一键应用（传输完成后建议及时删除该压缩包）。
- **误删或改坏笔记怎么回退历史版本？**
  在设置页点击 **浏览与恢复历史**（或命令面板搜索「浏览与恢复历史快照」），可查看所有云端历史快照与本地 `.sync-history/` 归档，支持在线预览、单文件恢复（覆盖或另存副本）以及整库回退（覆盖前会自动备份当前版本）。
- **有些文件不想同步怎么办？**
  插件自动忽略窗口布局（`workspace*.json`）、回收站（`.trash/`）等无关文件；如需自定义排除，在笔记库根目录新建 `.syncignore`（gitignore 语法）即可。
- **用久了云端占用变大怎么办？**
  在设置页最底部点击 **立即清理云端存储**，会保留最近 30 个快照并自动清理多余的旧数据。

### 工作原理与致谢

本插件的同步思路受 **[思源笔记（SiYuan）](https://github.com/siyuan-note/siyuan)** 的开源组件 **[dejavu](https://github.com/siyuan-note/dejavu)** 启发，针对 Obsidian 桌面端与移动端以纯 TypeScript 独立从零实现（不共享代码与存储格式）：

- 云端以内容寻址方式存储分块与快照（`refs/latest`、`indexes/`、`objects/`、`lock-sync`）；
- 无变更时通过无锁指针预检直接结束；有变更时持云端租约锁上传不可变分块，并按 `Base / Local / Cloud` 三路合并后原子更新快照指针；
- 本地同步状态独立保存在 `<configDir>/plugins/cas-snapshot-sync/sync-state.json`，避免依赖易失缓存导致已删文件复活。

<details>
<summary>Developers: Build & Release</summary>

```bash
npm install
npm run build
```

Update the version in `manifest.json`, `package.json`, and `versions.json`, then push an unprefixed semver tag (e.g. `0.2.2`):

```bash
git tag 0.2.2
git push origin 0.2.2
```

GitHub Actions automatically builds, attests build provenance, and creates a Release containing `main.js`, `manifest.json`, and `styles.css`.

</details>
