# CAS Snapshot Sync

一个简单、可靠的 **Obsidian 多端同步插件**（支持 Windows、macOS、Linux、Android、iOS）。你可以把笔记同步到自己的 **S3 存储**（如 Cloudflare R2、阿里云 OSS、MinIO、Backblaze B2）或 **WebDAV 网盘/NAS**，支持可选端到端加密，并自动保留冲突历史以防数据丢失。

> 同步架构思路受开源项目 **[思源笔记（SiYuan）](https://github.com/siyuan-note/siyuan)** 的同步组件 **[siyuan-note/dejavu](https://github.com/siyuan-note/dejavu)** 启发，本项目为面向 Obsidian 的独立从零实现（不共享源码与云端仓库格式），采用 **MIT** 协议开源。

---

## 安装插件

### 方式一：在 Obsidian 插件市场直接安装（上架后最推荐）

1. 打开 Obsidian **设置 → 第三方插件**（如提示「安全模式」，请先关闭）。
2. 点击 **浏览**，搜索 **CAS Snapshot Sync**。
3. 点击 **安装**，完成后点击 **启用**。

### 方式二：通过 BRAT 插件一键安装（上架审核前推荐）

1. 在 Obsidian 插件市场搜索并安装 **BRAT** 插件。
2. 打开 BRAT 设置 → 点击 **Add Beta plugin** → 粘贴本项目的 GitHub 仓库地址。
3. 回到 **第三方插件** 列表启用 **CAS Snapshot Sync**。

### 方式三：手动下载安装（只需 3 个文件）

1. 打开本仓库右侧的 **Releases** 页面，下载最新版本中的 3 个文件：
   - `main.js`
   - `manifest.json`
   - `styles.css`
2. 打开你的笔记库文件夹，进入 `.obsidian/plugins/`（如果看不到 `.obsidian`，请先在系统文件管理器中开启「显示隐藏文件」）。
3. 在里面新建一个名为 `cas-snapshot-sync` 的文件夹，把刚才下载的 3 个文件放进去。
4. 重启 Obsidian，在 **设置 → 第三方插件** 中启用 **CAS Snapshot Sync**。

---

## 3 步开始同步

打开 Obsidian **设置 → CAS Snapshot Sync**：

### 第 1 步：填写你的云端账号并测试连接

- **如果你用 S3（推荐）**：选择「S3 兼容存储」，依次填入 Endpoint 地址、Region 区域、Bucket 名称、Access Key ID 和 Secret Access Key（使用 R2、MinIO 等服务时请保持开启「强制 Path-Style」）。
- **如果你用 WebDAV**：选择「WebDAV」，依次填入服务地址、用户名和密码（或应用密码）。
- 填完后点击 **测试连接**，看到「云端存储连接成功」提示即可继续。

### 第 2 步：选择是否加密（请仔细阅读）

- **开启端到端加密（默认）**：输入一个你自己的加密口令，笔记会先在本地加密再上传。
  - ⚠️ **请务必妥善保存这个口令**（建议存进密码管理器）。口令不会上传到云端，**一旦忘记或丢失，云端所有加密数据将永久无法恢复**。
  - 你的所有手机和电脑必须填写**完全一致**的口令。
- **关闭端到端加密**：笔记仅压缩后上传，没有忘记口令丢失数据的风险，但拥有云端存储权限的人可以查看内容。
- *提示：同一个云端目录不能混用「加密」和「不加密」模式，切勿混填。*

### 第 3 步：打开「启用自动同步」

打开页面最上方的 **启用自动同步** 开关即可：

- 平时写完笔记停顿一会儿（默认 20 秒）会自动同步，无需手动操作；
- 打开软件、切回窗口或关闭软件时也会自动检查和同步；
- 想立刻同步时，点击左侧边栏的刷新图标或右下角「快照同步」状态栏即可。

---

## 常见问题

- **多台设备同时改了同一篇笔记怎么办？**
  不会静默丢内容。被替换的旧版本会自动备份到笔记库的 `.sync-history/` 文件夹，默认还会在原笔记旁边生成一份 `.conflict` 副本提醒你对比合并。
- **有些文件不想同步怎么办？**
  软件会自动忽略窗口布局（`workspace*.json`）、回收站（`.trash/`）等无关文件。如果还有想排除的文件，在笔记库根目录新建一个名为 `.syncignore` 的文本文件，每行写一个不想同步的文件或目录即可。
- **如何把配置快速同步到手机或其他电脑？**
  在插件设置页顶部点击 **导出配置 (.zip)** 保存压缩包（内含完整配置 JSON），传到另一台设备后点击 **导入配置** 选择该 `.zip` 文件即可一键应用（传输完成后建议及时删除该压缩包）。
- **误删或改坏笔记怎么回退历史版本？**
  在设置页点击 **浏览与恢复历史**（或命令面板搜索「浏览与恢复历史快照」），可查看所有云端历史快照与本地 `.sync-history/` 归档，支持在线预览、单文件恢复（覆盖或另存副本）以及整库回退（覆盖前会自动备份当前版本）。
- **用久了云端占用变大怎么办？**
  插件会保留历史快照以便回溯。在插件设置最底部点击 **立即清理云端存储**，会自动保留最近 30 个快照并清理多余的旧数据。

---

## 工作原理与致谢

本插件的同步思路受 **[思源笔记（SiYuan）](https://github.com/siyuan-note/siyuan)** 的开源组件 **[dejavu](https://github.com/siyuan-note/dejavu)** 启发，针对 Obsidian 桌面端与移动端以纯 TypeScript 独立从零实现（不共享代码与存储格式）：

- 云端以内容寻址方式存储分块与快照（`refs/latest`、`indexes/`、`objects/`、`lock-sync`）；
- 无变更时通过无锁指针预检直接结束；有变更时持云端租约锁上传不可变分块，并按 `Base / Local / Cloud` 三路合并后原子更新快照指针；
- 本地同步状态独立保存在 `.obsidian/plugins/cas-snapshot-sync/sync-state.json`，避免依赖易失缓存导致已删文件复活。

<details>
<summary>开发者：从源码构建与发版</summary>

```bash
npm install
npm run build
```

发版时只需将 `manifest.json` 和 `package.json` 的版本号更新为一致（例如 `0.1.0`），然后推送不带 `v` 前缀的标签：

```bash
git tag 0.1.0
git push origin 0.1.0
```

GitHub Actions 会自动编译并创建一个只包含 `main.js`、`manifest.json`、`styles.css` 的 Release。

</details>
