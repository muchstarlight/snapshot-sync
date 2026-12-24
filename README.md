# CAS Snapshot Sync

A lightweight, cross-platform **content-addressed snapshot sync** plugin for Obsidian (Windows, macOS, Linux, Android, iOS) supporting **S3-compatible storage** (Cloudflare R2, MinIO, Backblaze B2, Aliyun OSS, etc.) and **WebDAV**, with optional end-to-end encryption (`AES-256-GCM`), three-way merge, conflict history archival, cloud snapshot rollback, and `.zip` config export/import.

> Architectural ideas are inspired by **[SiYuan Note](https://github.com/siyuan-note/siyuan)**'s open-source sync library **[siyuan-note/dejavu](https://github.com/siyuan-note/dejavu)**. This plugin is an independent TypeScript implementation tailored for Obsidian (no shared code or repository format) released under the **MIT License**.

[简体中文说明](#简体中文)

## Quick Start

1. **Install**: Search for **CAS Snapshot Sync** in Obsidian's Community Plugins browser, or download `main.js`, `manifest.json`, and `styles.css` from Releases into `<Vault>/.obsidian/plugins/cas-snapshot-sync/`.
2. Open **连接** (Connection), choose S3 or WebDAV, enter your credentials, then click **测试连接** (Test connection). Encryption is on by default. Back up the passphrase and use the same encryption settings on every device.
3. Click **立即同步** (Sync now). Review any prompts, then enable automatic sync in **同步**. Search across settings or open **历史恢复** to browse snapshots and local archives.

**Upgrading to 0.3.0** keeps the existing snapshot format. If the previous remote cannot be identified or you switch to another initialized remote, automatic merging pauses. Preview the changes before choosing local (upload) or remote (download) as the source of truth. This operation can overwrite and delete files. Cancel if either side has edits you still need to reconcile.

If a local deletion conflicts with a remote edit, the local deletion now wins. The remote edit is archived locally. Exported configuration ZIPs contain credentials and the passphrase. Keep them private and outside synced folders.

---

<a id="简体中文"></a>

## 简体中文

一个简单、可靠的 **Obsidian 多端同步插件**（支持 Windows、macOS、Linux、Android、iOS）。你可以把笔记同步到自己的 **S3 存储**（如 Cloudflare R2、阿里云 OSS、MinIO、Backblaze B2）或 **WebDAV 网盘/NAS**，支持可选端到端加密，并自动保留冲突历史与云端快照以防数据丢失。

> 同步架构思路受开源项目 **[思源笔记（SiYuan）](https://github.com/siyuan-note/siyuan)** 的同步组件 **[siyuan-note/dejavu](https://github.com/siyuan-note/dejavu)** 启发，本项目为面向 Obsidian 的独立 TypeScript 实现（不共享源码与云端仓库格式），采用 **MIT** 协议开源。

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

在 Obsidian 打开 **设置 → CAS Snapshot Sync**。

1. 进入 **连接**，选择 S3 兼容存储或 WebDAV，填写账号和路径，点击 **测试连接**。
2. 端到端加密默认开启。请妥善备份口令，所有设备使用相同口令和加密模式。丢失口令后无法解密云端数据。
3. 点击顶部 **立即同步**，核对提示。首次同步完成后，可在 **同步** 里启用自动同步，默认停止编辑 20 秒后触发。

### 在哪里找功能

顶部可以直接同步、恢复历史或搜索全部设置。手机上的输入框会自动排在选项说明下方。

| 分类 | 常用操作 |
| --- | --- |
| 连接 | 设置 S3 或 WebDAV、测试连接、管理加密口令、导入和导出配置 |
| 同步 | 设置自动同步开关、启动和切回时机、编辑后的等待时间 |
| 文件 | 限制附件大小、同步配置目录、管理冲突副本和删除确认 |
| 历史 | 恢复笔记、修改备份目录、设置快照保留数量、清理云端 |
| 维护 | 检查云端更新、完整校验并同步、调整并发数和分块大小 |

### 从旧版本升级或更换仓库

0.3.0 沿用原快照格式。升级前先同步各设备并备份重要笔记。保留本机的 `data.json` 和 `sync-state.json`，只替换三个插件文件。

如果切换到已有快照的仓库，或旧版同步记录与当前云端版本不一致且无法确认来源，插件会暂停自动合并。点击 **立即同步** 并展开变更列表，核对新增、覆盖和删除的文件。

- **以本地为准** 会用本地文件更新云端，云端独有文件会从当前快照移除。
- **以云端为准** 会用云端文件更新本地，本地独有文件会被删除。覆盖或删除前会先保存本地历史备份。
- 如果两端都有需要保留的独立修改，先取消并备份。预览后任一端发生变化时，重新核对方向。

忽略的文件不参与上述操作。空白远端可直接用本地文件初始化。

### 常见问题

- **多台设备同时改了同一篇笔记怎么办？**
  双端同时修改时，云端修改时间领先本地超过 7 分钟才采用云端版本，否则采用本地版本。另一份内容归档至 `.sync-history/`，默认也会生成冲突副本。
- **一边删除、一边编辑怎么办？**
  0.3.0 按本地决定处理。若本地删除、云端修改，则保留删除并归档云端修改。若本地修改、云端删除，则保留并归档本地修改。
- **怀疑某次修改没有上传怎么办？**
  选择 **维护 → 完整校验并同步**，跳过本地哈希缓存重新扫描。此操作会执行实际同步。仅查看远端是否有更新请选择 **检查更新**。
- **如何把配置快速同步到手机或其他电脑？**
  在 **连接 → 配置迁移** 导出 ZIP，在另一台设备点击 **选择文件**。压缩包包含账号凭据和加密口令，请勿放入同步目录，完成后及时删除。
- **误删或改坏笔记怎么回退历史版本？**
  在设置页顶部点击 **历史恢复**（或命令面板搜索「浏览与恢复历史快照」），可查看所有云端历史快照与本地 `.sync-history/` 归档，支持在线预览、单文件恢复（覆盖或另存副本）以及整库回退（覆盖前会自动备份当前版本）。
- **有些文件不想同步怎么办？**
  插件自动忽略窗口布局、回收站和本插件目录。旧快照中已有的数据不会自动清除。在笔记库根目录创建 `.syncignore`，每行填写一条规则，例如 `private/` 或 `*.zip`。
- **用久了云端占用变大怎么办？**
  在 **历史 → 云端空间** 调整保留数量（默认 30），点击 **清理…** 并确认。始终保留当前快照。

### 工作原理与致谢

本插件的同步思路受 **[思源笔记（SiYuan）](https://github.com/siyuan-note/siyuan)** 的开源组件 **[dejavu](https://github.com/siyuan-note/dejavu)** 启发，针对 Obsidian 桌面端与移动端以 TypeScript 独立实现（不共享代码与存储格式）：

- 云端按内容寻址存储分块和快照，使用 `refs/latest` 指向当前快照。
- 本地 `sync-state.json` 将同步来源与上次同步记录保存在一起。同步时对比基线、本地和云端三个版本，覆盖或删除前复核本地文件。
- 下载分块使用 8 MiB 内存缓存，超出部分按云端存储格式暂存至插件目录。组装单个文件和并发传输仍需要额外内存。整库回退前请预留下载和本地备份空间。

<details>
<summary>Developers: Build & Release</summary>

```bash
npm ci
npm test
npm run build
```

Update the version in `manifest.json`, `package.json`, `package-lock.json`, and `versions.json`, then push an unprefixed semver tag (e.g. `0.3.0`):

```bash
git tag 0.3.0
git push origin 0.3.0
```

GitHub Actions automatically builds, attests build provenance, and creates a Release containing `main.js`, `manifest.json`, and `styles.css`.

</details>
