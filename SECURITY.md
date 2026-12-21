# 安全说明

## 报告问题

请使用 GitHub 仓库的 **Private vulnerability reporting**（Security → Report a vulnerability）私下报告，不要先开公开 issue。报告里不需要附带任何真实的主人密码、分享链接密钥或 Cloudflare 凭据；用你自己的测试部署复现即可。

## 威胁模型与已知边界

- **端到端加密范围**：文件内容、原始文件名与 MIME 在浏览器内加密后才上传。每个文件使用独立随机 256-bit 密钥与 AES-256-GCM 分块认证；密钥只出现在分享链接的 `#k=` 片段，浏览器不会把它放进 HTTP 请求。Worker 与 R2 只看到随机分享 ID、密文分块/清单、大小与到期时间。
- **不防恶意托管方篡改前端**：页面代码由 Cloudflare 下发。如果 Cloudflare 主动篡改前端代码来窃取密钥，本方案无法防御；它防的是存储侧、日志、抓包与被动托管方。
- **链接是持有者凭证**：拿到完整链接（含 `#k=`）的人都能查看与下载，直到到期；没有查看密码、查看次数限制或提前撤销接口。链接丢失或被截断后即使分享者也救不回。
- **过期**：Worker 按 R2 对象元数据里的到期时间精确拒绝访问（410）；R2 生命周期只做物理清理兜底，按天运行，可能滞后。
- **浏览器范围**：短视频流式解密依赖 Service Worker 接管媒体 Range 请求，桌面 Chromium / Firefox 与 Android Chrome 走这条路线；Safari / iOS 不启动播放，只提供整段解密下载。Firefox 与真机 Safari 未在本项目作者的 Windows 环境实测。
- **下载缓存**：播放时 Service Worker 会把已认证的**密文**分块写入浏览器 Cache Storage 供下载复用；不存明文或密钥。本地缓存可能被浏览器配额或用户清理；分享到期后 Worker 不再提供数据。
- **部署侧**：生产 secrets（`OWNER_CREDENTIAL`、`SESSION_SECRET`）只在 Cloudflare Worker Secrets 中；R2 通过 Worker 绑定访问，没有静态 S3 密钥；浏览器不直接访问 R2。仓库不含任何生产密钥或主人密码。

## 自部署注意

- 不要在 issue、PR、日志或截图中粘贴真实 `.dev.vars`、主人密码、Cloudflare 账号凭据或带 `#k=` 的有效分享链接。
- 上线前设置强主人密码与高熵 `SESSION_SECRET`，并限制 Cloudflare 账号权限。
- 如果怀疑凭据泄漏：立即更换主人密码（重新生成 `OWNER_CREDENTIAL` 并 `wrangler secret put`）、更换 `SESSION_SECRET`、撤销可疑的 Cloudflare / GitHub 凭据，并清空 R2 桶里不再需要的对象。
