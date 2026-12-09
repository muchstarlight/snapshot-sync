# Snapshot Sync

面向 **Obsidian** 的跨平台内容寻址快照同步插件（支持桌面端、Android 与 iOS），基于纯 TypeScript + WebCrypto + Obsidian `requestUrl` 实现，支持 **S3 兼容对象存储** 与 **WebDAV** 双后端。

## 设计致谢与参考

本插件的核心同步架构明确参考了 **[思源笔记（SiYuan）](https://github.com/siyuan-note/siyuan)** 开源的数据快照与同步组件 **[siyuan-note/dejavu](https://github.com/siyuan-note/dejavu)**，并针对 Obsidian 插件生态与移动端 WebView 运行环境以纯 TypeScript 重新实现了一套轻量的 Obsidian 原生同步协议：

- 内容寻址快照仓库（`refs/latest` → `indexes/<sha256>` → `objects/<2位>/<62位>`）
- 无锁云端指针预检（Preflight）与 `lock-sync` 分布式租约锁（带心跳续租）
- 先传不可变对象、最后原子切换 `refs/latest`（S3 支持 `If-Match`/`If-None-Match` 条件写，WebDAV 走写前校验 + 写后回读校验）
- 基于 `Base / Local / Cloud` 的三路合并、落盘前本地改动复核（Recheck）以及冲突旧版本强制归档至历史目录

感谢思源团队开源的优秀同步设计思路。

## 核心特性

- **双云端后端**：轻量自实现 AWS SigV4（支持 Cloudflare R2、MinIO、Garage、阿里云 OSS、Backblaze B2 等，支持 Path-Style）与标准 WebDAV（干净的 `application/xml` 请求头与 `Depth: 1` 列举），零重型 SDK、无 CORS 问题。
- **可选端到端加密**：
  - 开启时使用 WebCrypto `PBKDF2 + AES-256-GCM` 端到端加密 + `deflate` 压缩（`SS1` 信封格式），口令仅存本地。
  - 关闭时采用仅分块压缩模式（`SS0` 信封格式），程序严格拦截加密与明文仓库混用。
- **固定分块与大文件保护**：默认 `1 MB` 分块去重传输，支持并发控制与单文件大小上限跳过（且不会误删云端已被跳过的超大文件）。
- **独立本地基线**：本地同步状态保存于 `.obsidian/plugins/snapshot-sync/sync-state.json`（强排除出同步），不依赖易失的浏览器 IndexedDB，移动库路径也不会导致删文件复活。
- **Obsidian 事件驱动同步**：支持编辑静默防抖 + 最长等待兜底、启动拉取、切回窗口无锁预检、退出前冲刷，并内置自写抑制避免循环触发。
- **安全护栏与云端 GC**：首次双端非空合并或单次批量删除超阈值时弹出确认窗口；设置页支持手动执行云端垃圾回收（保留最近 `N` 个快照并清理孤儿分块）。

## 云端仓库结构

```text
<prefix>/
├─ lock-sync               # 云端同步租约锁（TTL 65s，每 30s 续租）
├─ refs/
│  └─ latest               # 当前最新快照 ID（64 位 SHA-256）
├─ indexes/
│  └─ <snapshot-sha256>    # 快照文件清单（加密或压缩存储）
└─ objects/
   └─ <前2位>/
      └─ <后62位>           # 不可变文件分块对象（SS1 加密 / SS0 压缩）
```

## 构建与安装

### 从源码构建

```bash
npm install
npm run build
```

构建完成后会在项目根目录生成 `main.js`。

### 安装到 Obsidian

将以下 3 个文件复制到你的 Vault 目录 `<Vault>/.obsidian/plugins/snapshot-sync/` 下，然后在 Obsidian 设置 → 第三方插件中启用 **Snapshot Sync**：

- `main.js`
- `manifest.json`
- `styles.css`

## 使用说明

1. **配置后端**：在设置页选择 S3 兼容存储或 WebDAV，填写连接参数后先点击 **测试连接** 验证连通性。
2. **加密口令**：若开启「启用端到端加密」，**请务必妥善备份口令**——口令不会上传云端，一旦丢失，云端加密数据将永久无法恢复；所有同步设备需填写完全一致的口令。
3. **忽略规则**：插件始终自动排除 `workspace*.json`、本插件本地状态、`.trash/`、`.git/` 与历史备份目录；可在仓库根目录创建 `.syncignore`（gitignore 风格）添加自定义排除规则。
4. **云端清理（GC）**：内容寻址仓库会保留历史快照以便回溯，定期在设置页点击 **立即清理云端存储** 即可按保留数量清理旧快照与孤儿分块。
