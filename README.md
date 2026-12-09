# Snapshot Sync

面向 **Obsidian** 的跨平台快照同步插件（支持桌面端、Android、iOS），支持 **S3 兼容存储**（Cloudflare R2、MinIO、阿里云 OSS、Backblaze B2 等）与 **WebDAV**，提供可选端到端加密、三路合并与冲突历史备份。

> 同步架构设计参考自开源项目 **[思源笔记（SiYuan）](https://github.com/siyuan-note/siyuan)** 的同步组件 **[siyuan-note/dejavu](https://github.com/siyuan-note/dejavu)**。

---

## 快速开始

### 1. 构建与安装

```bash
npm install
npm run build
```

将根目录生成的以下 3 个文件复制到你的 Vault 目录 `<Vault>/.obsidian/plugins/snapshot-sync/`：

- `main.js`
- `manifest.json`
- `styles.css`

随后在 Obsidian **设置 → 第三方插件** 中启用 **Snapshot Sync**。

### 2. 配置云端存储

打开插件设置页：

1. 选择后端（**S3 兼容存储** 或 **WebDAV**）并填写连接信息：
   - **S3**：填写 Endpoint、Region、Bucket、Access Key ID、Secret Access Key（R2 / MinIO 等自建或兼容服务建议开启「强制 Path-Style」）。
   - **WebDAV**：填写服务地址、用户名、密码（或应用密码）及可选目录前缀。
2. 点击 **测试连接**，确认提示连接成功。

### 3. 设置加密模式（重要）

- **开启端到端加密（默认）**：输入加密口令，所有数据在本地通过 `AES-256-GCM` 加密后再上传。
  - ⚠️ **口令仅保存在本机，不会上传云端。请务必妥善备份，一旦丢失，云端数据将永久无法解密恢复。**
  - 多台设备必须填写完全一致的口令。
- **关闭端到端加密**：仅分块压缩后上传，无忘口令丢失数据的风险，但云端持有者可还原内容。
- 注意：同一云端路径不可混用加密与不加密模式，插件会自动拦截提示。

### 4. 开启同步与日常使用

- 打开设置页顶部的 **启用自动同步** 即可：
  - 编辑停止后自动防抖同步（默认 20 秒静默 / 最长 3 分钟兜底）；
  - 启动自动拉取、切回窗口自动无锁检查云端更新、退出前冲刷未同步修改；
  - 也可随时点击左侧 Ribbon 图标、状态栏或通过命令面板执行 **立即同步**。
- **忽略文件**：自动排除 `workspace*.json`、本插件本地状态、`.trash/`、`.git/` 与历史目录；如需自定义排除，在 Vault 根目录新建 `.syncignore`（gitignore 语法）。
- **冲突保护**：双端同时修改时，旧版本会自动归档至 `.sync-history/`（默认同时在原路径旁生成 `.conflict` 副本），不会静默覆盖。
- **清理云端空间**：定期在设置页点击 **立即清理云端存储**，可保留最近 N 个历史快照并清理孤儿分块。

---

## 工作原理与设计参考

本插件的核心同步机制参考了 **[思源笔记（SiYuan）](https://github.com/siyuan-note/siyuan)** 的 **[dejavu](https://github.com/siyuan-note/dejavu)** 引擎，并以纯 TypeScript + WebCrypto + Obsidian `requestUrl` 针对 Obsidian 生态做了轻量化重实现：

- **内容寻址仓库**：云端仅维护 `refs/latest`、`indexes/<sha256>`、`objects/<2位>/<62位>`（默认 `1 MB` 固定分块 + `deflate` 压缩）与 `lock-sync`。
- **并发与中断安全**：无变更时无锁预检直接退出；有变更时先获取租约锁并上传不可变分块，最后原子更新 `refs/latest`（S3 走 `If-Match`/`If-None-Match` 条件写，WebDAV 走写前校验 + 写后回读校验）。
- **可靠基线与三路合并**：本地同步基线保存在 `.obsidian/plugins/snapshot-sync/sync-state.json`（不依赖易失的 IndexedDB），每次同步按 `Base / Local / Cloud` 三路比对并在落盘前复核编辑期间的新改动。
