# 显影

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-BF3B2B?style=flat-square" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/Cloudflare-Workers-F38020?style=flat-square&logo=cloudflare&logoColor=white" alt="Cloudflare Workers">
  <img src="https://img.shields.io/badge/storage-R2-F38020?style=flat-square&logo=cloudflare&logoColor=white" alt="Cloudflare R2">
  <img src="https://img.shields.io/badge/E2EE-AES--256--GCM-3C9162?style=flat-square" alt="E2EE AES-256-GCM">
</p>

<p align="center">
  <img src="docs/screenshots/homepage.png" alt="显影首页：一帧，展七天。（桌面端 1440×900）" width="100%">
</p>

端到端加密的图片与短视频分享站。一次上传只挂一帧：一张图片或一段短片；浏览器里加密，生成一个只在完成页显示一次的链接，默认七天后自动失效。上传入口只属于主人，查看者免登录。

**线上站：** <https://xy.8613800.xyz> 与 <https://xy.mx1700.com>（同一套 Worker 也可经 <https://xianying.mx1700.workers.dev> 访问）

- Cloudflare Workers + Workers Static Assets 托管前端与 API
- **Cloudflare R2**（`xianying-media` 桶，通过 Worker 的 R2 绑定 `MEDIA` 访问）保存密文对象
- 短片的播放与拖动**流式加载、流式解密**：Service Worker 拦截 `<video>` 的 Range 请求，按块向 Worker 取密文，在浏览器内 AES-256-GCM 逐块解密并认证，不会先下完整段视频
- 桌面与手机都有可拖拽的自定义进度条；图片页是白墙展厅，短片页是暗室放映
- **日间 / 夜间自动跟随系统**（`prefers-color-scheme`，无手动开关）：浅色系统是白墙展厅；深色系统下主人页、图片查看页与提示页整体进入暖黑暗房，文案、卡片、内嵌面、按钮、空画框与地址栏主题色成套切换，系统明暗变化时页面不刷新即时跟随。短片是暗室放映，无论系统明暗始终保持暗色。照片本身不会被压暗或加滤镜

## 线上部署一览

- ✅ 已部署上线：<https://xy.8613800.xyz>（`wrangler.jsonc` 的 `routes` 中 `custom_domain: true`，DNS 记录与 HTTPS 证书由 Cloudflare 自动创建，已验证 HTTP 200）；备用地址 <https://xianying.mx1700.workers.dev>
- ✅ 自定义主机名 <https://xy.mx1700.com> 已可访问（2026-12-21 修复）：Cloudflare for SaaS 自定义主机名已 active、SSL active、custom origin 指向 `xy.8613800.xyz`；在 SaaS 区域 `8613800.xyz` 增加 Worker Route `xy.mx1700.com/* → xianying` 后由 Worker 直接处理，不再走 custom origin。入口、上传、无 Cookie 查看、下载与边缘缓存 MISS→HIT 已在 `xy.mx1700.com` 上复验通过
- ✅ R2 专用桶 `xianying-media` 已建；生命周期规则 `expire-shares`：前缀 `shares/`，8 天后过期删除（Worker 仍在第 7 天整精确拒绝访问）
- ✅ 加密文件下载的 **Cloudflare 边缘缓存**已配置并线上验证（Worker 内显式 `caches.default`，详见下文「边缘缓存」）；同区现有的 `av.*` artwork 缓存规则未改动
- ✅ Worker secrets 已写入：`OWNER_CREDENTIAL`、`SESSION_SECRET`；`workers.dev` 已开，Preview URLs 已关闭
- ✅ 线上真实流程已复验：主人登录、图片与 13 块 60 秒短片加密上传进真实 R2、无 Cookie 查看、Service Worker 流式开播与拖动、下载原片 SHA-256 一致；验证用分享已从 R2 删除
- ✅ 播放过的密文分块可在「下载原片」时复用（浏览器 Cache Storage，只存密文），整段看过后下载 **0 个新增分块网络请求**；上传卡「已解锁」状态点为绿色 `#3C9162`
- 🔐 **仓库不含任何生产密钥或主人密码**：secrets 只在 Cloudflare Worker Secrets 里；本地开发凭据与测试数据写在被 `.gitignore` 忽略的 `.dev.vars`、`.local-data/` 中。部署前请运行 `pnpm set-password -- --local` 生成你自己的本地密码（不要使用任何示例值）

## 功能与限制

| 项目 | 行为 |
| --- | --- |
| 分享单位 | 一个链接 = 一次上传的一个文件（图片或短片），无相册、列表、信息流、评论、多用户 |
| 主人入口 | `/`。只有输入主人密码才显示上传卡片；会话 Cookie 7 天，刷新不掉线 |
| 链接 | 完成后**只显示一次**，不写入 localStorage / sessionStorage / 服务端，离开页面即找不回 |
| 图片 | JPEG / PNG / WebP / GIF / AVIF，≤ 20MB；查看时整张解密显示，提供「下载原图」 |
| 短片 | MP4 / WebM / MOV，≤ 100MB；可播性取决于浏览器解码器；播放失败有明确提示与重试，仍可下载。播放/拖动中取回并认证的密文分块存入浏览器 Cache Storage，随后的「下载原片」复用它们，只补取未播放过的分块 |
| 有效期 | `LINK_TTL_HOURS`，默认 168（7 天）；到期时刻在上传初始化时固化，改配置只影响新上传；到期后 Worker 返回 410，页面显示「这一帧已经收起。」 |
| 主动删除 | 无入口；只能等到期（或主人去 R2 控制台按对象键手动删）。R2 生命周期负责物理清理兜底 |
| 浏览器 | 流式播放面向桌面 Chrome / Edge / Firefox 与 Android Chrome；本机实测 Chrome 桌面与 390×844 触屏模拟，Firefox 未装未实测。iPhone / iPad 与 Safari 不把媒体 Range 交给 Service Worker：页面明确提示暂不支持播放，只提供「下载原片」 |
| 边缘缓存 | 仅缓存公开的加密清单与密文分块（`/api/shares/:id/manifest`、`/api/shares/:id/chunks/:i`）；首次 MISS、再次 HIT，TTL 严格不超过链接剩余有效期；上传、认证、410 响应不缓存 |

## 它如何工作

### 加密

- 文件在浏览器里按固定 **1 MiB 明文块**切片，每块独立 **AES-256-GCM** 加密（密文块 = 明文 + 16 字节认证标签）。
- 每个文件一把随机 256-bit 文件密钥，只放在链接的 `#k=` 后面；`#` 后面的内容不会发给服务器。
- nonce = 4 字节 0x00 + 8 字节大端块序号；AAD 绑定格式版本、分享 ID 与块序号，块不能被调换或跨分享拼接。清单用同一密钥加密，nonce 序号为 `0xFFFFFFFFFFFFFFFF`，里面是原始文件名、MIME、类型与大小。
- Worker 与 R2 侧只能看到：随机分享 ID、块号、密文对象大小与上传时间、`customMetadata['expires-at']` 到期时间。看不到文件名、MIME 或任何密钥。R2 桶不公开，只通过 Worker 的绑定访问，不需要 S3 凭据或浏览器 CORS。
- 已知边界：页面代码由 Cloudflare 提供，因此本方案不防「Cloudflare 主动篡改前端来窃取密钥」；防的是存储侧、日志、抓包与被动托管方。链接丢失、`#k=` 被截断或被改坏，内容永久不可恢复。

### 上传

- 解锁后，浏览器调用 `POST /api/uploads` 获取随机分享 ID、到期时间与一张 HMAC 签名的上传授权（绑定分享 ID 与块数）。
- 两路并发逐块加密并 `PUT /api/uploads/<id>/chunks/<i>`；Worker 校验会话、上传授权、`Content-Length` 与分块大小后，把密文对象写入 R2：`shares/<id>/chunks/<i>`（`env.MEDIA.put(key, bytes, { customMetadata: { 'expires-at': ... } })`）。网络/5xx 失败自动重试该块。内存中最多同时存在两块明文/密文。
- 全部块完成后 `PUT /api/uploads/<id>/manifest` 写入加密清单；只有清单存在分享才可访问。

### 边缘缓存（CDN）

你说得对：Cloudflare 默认按扩展名/静态规则缓存，`/api/shares/<id>/chunks/<n>` 这种无后缀动态路径**不会**被默认缓存。这里没有用按扩展名的 Cache Rule，而是在 Worker 内对公开的加密数据做了显式边缘缓存：

- **只缓存两类公开 GET**：加密清单 `/api/shares/:id/manifest` 与密文分块 `/api/shares/:id/chunks/:i`。上传 `/api/uploads/**`、认证 `/api/auth/**`、`/media/**` 虚拟流地址、404/410 一概不进缓存。
- 存储对象本身就是密文（分块各自 AES-GCM 认证），缓存里没有密钥、文件名或明文，命中缓存不改变 E2EE 边界。缓存键 = 请求的 origin + pathname（忽略查询串），所以 `xy.8613800.xyz` 与 `xy.mx1700.com` 各自独立缓存，互不串数据（两个主机名都已实测 MISS→HIT）。
- 写入：首次读（MISS）取回 R2 对象并验证未到期后，把响应副本用 `caches.default.put` 存进 Cloudflare 边缘缓存；该副本带 `Cache-Control: public, max-age=<剩余整秒>, immutable` 与内部到期时间头，`TTL = floor((expiresAt - 现在)/1000)`，剩余不足 1 整秒不缓存。
- 命中：先取边缘缓存副本、读取内部到期时间，只有 `now < expiresAt` 才返回；否则立即删除该缓存并回落 R2（R2 元数据检查会返回 410）。因此即使边缘缓存副本还残留在节点上，过了分享到期时刻也绝不会被返回。
- 返回给浏览器/播放器的响应无论 MISS 还是 HIT 都是 `Cache-Control: no-store`；内部到期头不暴露，命中时可见 `X-Xy-Cache: HIT`，首读为 `X-Xy-Cache: MISS`，Cloudflare 同时加 `CF-Cache-Status: HIT`。
- 不需要为该路径新增 Zone Cache Rule，也不会影响同区其他站点（如 `av.*` 的 artwork 规则）；缓存 API 的运行时层只作用于本 Worker 的这两个 GET 路由。
- 线上实测（`https://xy.8613800.xyz` 与 `https://xy.mx1700.com` 各 10 项）：加密清单首读 `X-Xy-Cache: MISS`、二读 `HIT`；密文分块首读 `MISS`、带查询串再读仍 `HIT`，`cf-cache-status: HIT`，两次密文字节完全一致且仍是 `no-store`；未登录 POST `/api/uploads` 返回 401 且无缓存头；两域名均完成主人登录、上传、无 Cookie 查看与下载 SHA-256 校验。

### 查看

- 页面读取 `#k=`，取回并解密清单，判断是图片还是短片。
- **图片**（≤20MB，≤20 块）：页面取回并逐块解密为 Blob 后显示/下载（整张图必须完整才能绘制，可接受）。
- **短片**：页面不整段取块。它把分享 ID、密钥、MIME、大小、块参数交给同源 Service Worker（只留内存），再把 `<video>` 指向同源虚拟地址 `/media/<id>`。
  - Service Worker 拦截媒体请求，解析 `Range`；把明文字节区间映射到块号，只向 Worker 请求需要的分块（`GET /api/shares/<id>/chunks/<i>`，Worker 校验过期后从 R2 流式读密文）。
  - 每块在 Service Worker 内用 AES-GCM 解密并校验标签，然后以 `206 Partial Content`（正确的 `Content-Range` / `Content-Length`）流式交给 `<video>`。
  - 对 `bytes=start-` 这类开放区间一次最多返回 4 MiB（窗口），浏览器读完会继续要下一段；MP4 的 `moov` 在尾部时只需尾部那几块。拖动时只预览目标时间，**松手才 seek**，只取目标位置附近分块。
  - 解密后的明文块只在 Service Worker 内存里留一个 8 块的小 LRU；同时把每个**认证通过的密文分块**（不含明文/密钥）写入浏览器 Cache Storage `xy-cipher-v1`，供同一页面稍后下载复用。离开短片页时 SW 会尽力清掉该分享的密文缓存；写缓存失败（配额/隐私模式）不影响播放，下载会自动回退网络。SW 被浏览器回收后，下次取块会向页面要一次密钥登记，页面自动重新交接，无需刷新。
  - 只有用户主动点「下载原片」时，页面才把全部分块解密为 Blob 保存：先从 Cache Storage 读播放时已取回并验证过 GCM 的密文（命中即不再请求网络），缺的块才回落 `/api/shares/<id>/chunks/<i>`；下载前会校验密文长度，GCM 认证失败仍会报错。这不影响播放/拖动始终流式。
  - 线上实测：13 块 60 秒短片依次 seek 覆盖整段（Cache Storage 收齐 13/13）后点击下载，SHA-256 与源文件一致，下载期间新增分块网络请求 **0**；本地 E2E 中只播放/拖动过部分分块时，下载只补取未看过的块（例如缓存已有 `[8,9,10]`，下载期间零重复请求、新取 `[4,5,6,7,11]`）。

### 主人认证

- 密码只在浏览器内进入 PBKDF2-HMAC-SHA256（600,000 次、16 字节随机盐）得出 256-bit 凭据；网络与 Worker 都看不到原始密码。
- Worker 的 `OWNER_CREDENTIAL` secret 只保存盐与派生结果，登录时做常量时间比较；失败有 300ms 延迟、同一 isolate 内同一 IP 15 分钟最多 10 次失败（429）。密码错误返回 401。
- 登录成功签发 `HttpOnly; Secure; SameSite=Strict` 的 HMAC 会话 Cookie，7 天有效；状态变更请求校验 `Origin` / `Sec-Fetch-Site`。
- 不提供注册、找回密码、网页改密；改密 = 重新生成凭据并更新 secret。

## 本地运行

需要 Node 24、pnpm、Chrome（仅端到端测试需要）。

```powershell
pnpm install
pnpm set-password -- --local    # 交互式输入本地主人密码（至少 10 位），写入 .dev.vars（被 gitignore）
pnpm build                      # vite 构建前端 + 单独构建 Service Worker sw.js 到 dist/client
pnpm local                      # http://127.0.0.1:8787 （文件系统对象存储，数据在 .local-data/store）
```

本地查看者链接形如 `http://127.0.0.1:8787/s/<分享ID>#k=<密钥>`；在新无痕窗口打开即查看者视图。

## 验证

```powershell
pnpm typecheck       # 前端与 Worker/Service Worker 两套 TS 配置
pnpm test            # Vitest 30 项：加密格式、认证、上传/取回、到期、R2Store、边缘缓存与到期失效
pnpm build
pnpm test:e2e        # 真实 Chrome + 本地服务器：57 项断言
pnpm test:workerd    # 可选：workerd 运行时 + 本地模拟 R2/缓存，9 项；需设置 XY_WORKERD_PASSWORD=<你的本地主人密码>
```

- **本地真实浏览器 E2E（57 项）**：真实 Chrome、真实 WebCrypto、真实 Service Worker，9 块 8.6MB PNG 与 13 块 12.8MB、`moov` 在尾部的 60 秒 MP4。本地服务器给每个分块 GET 人为加 320ms 延迟时：开播前只请求分块 `[0, 12]`；画面出现时只请求分块 `[0, 1, 12]`；拖到 72% 后累计请求 `[0, 1, 2, 3, 8, 9, 12]`，没有等 13 块全部下载/解密。图片与短片下载的 SHA-256 均与上传前一致；下载复用播放密文缓存：以 Cache Storage 实际键为准，播放中已取回的密文块在下载期间不被重复请求，只新取未看过的块。模拟清空 Service Worker 内存后拖动可自动恢复；篡改某块密文后拖到对应位置会触发 GCM 认证失败并报错；iPhone Safari UA 分支走不支持提示 + 下载；390×844 触屏下进度条可拖、松手后从目标位置恢复播放。错误/缺失密钥、链接不存在、到期 410 各有提示页。日间 / 夜间 10 项：深色系统下手机与桌面主人页（锁卡、上传卡、完成卡）、图片查看页、过期与未知路径提示页的计算样式均使用暗色令牌；系统切到浅色 / 再切回深色时页面不刷新实时跟随；浅色系统下短片页仍强制为暗色。
- **workerd 烟测（9 项）**：先 `pnpm set-password -- --local` 生成本地 `.dev.vars`，再设置 `XY_WORKERD_PASSWORD` 为你输入的本地主人密码，运行 `pnpm test:workerd`。Wrangler 在真实 workerd 运行时里启用 Worker、Static Assets 路由、本地模拟的 R2 绑定（`MEDIA`）与本地缓存 + Service Worker，验证图片/13 块短片的 R2 写入与取回、边缘缓存 MISS→HIT、流式播放/拖动、下载哈希一致。
- **线上复验（13 项，2026-12-21）**：对 <https://xianying.mx1700.workers.dev> 用真实 Chrome 跑通：生产登录、会话 Cookie 属性、真实 R2 的图片与 13 块短片上传递增/解密查看/流式开播/拖动/再播放/下载哈希一致；开播时只见 `[0,1,12]` 分块、拖到 55% 后累计 `[0,1,6,7,12]`；刷新后一次性链接消失。测试分享随后已删除（16 个 R2 对象）。
- `tests/fixtures/still-noise.png`（9MB）与 `tests/fixtures/clip.mp4`（12.8MB，由 `demo/assets/bloom.mp4` 循环拼成 60 秒）仅用于测试。
- 本机未安装 Firefox，Firefox 未实测；Safari 分支用 Chromium 模拟 iPhone UA 验证，真机 Safari 未测。

## 目录

```
src/                      前端（Vite + React + TS）
  App.tsx                 路由：/ 主人页；/s/:id 查看页
  components/             OwnerPage / ImageViewer / VideoViewer / SiteHeader / MessageExhibit
  lib/                    api、crypto-core、files、upload、preview、support、hooks
  shared/                 格式常量与 base64url（页面 / SW / Worker / 测试共用）
  sw.ts                   Service Worker：Range 映射、取块、解密、缓存与密钥重新交接
  styles.css              设计令牌与全部界面样式
worker/                   Cloudflare Worker
  index.ts                入口
  app.ts                  /api 路由：认证、分块上传、清单/分块读取、过期判断
  auth.ts                 PBKDF2 凭据解析、HMAC 会话与上传授权、登录限流
  storage.ts              R2 绑定实现（env.MEDIA）与 ObjectStore 工厂
  http.ts / env.ts        JSON、Cookie、跨站检查、环境类型与 ObjectStore 接口
scripts/
  local-server.ts         本地完整运行：Worker app + 文件系统对象存储 + 构建产物
  file-store.ts           文件系统版 ObjectStore（仅开发/测试，接口与 R2Store 一致）
  set-owner-password.mjs  交互式设置主人密码 → .dev.vars 或输出 secret 行
public/                   favicon、_headers、robots.txt
tests/                    30 项单元/集成（含边缘缓存）、fixtures、e2e.mjs、workerd-smoke.mjs
demo/                     风格原型（静态 HTML；已同步去掉歪斜印章与日间 / 夜间跟随系统）
docs/                     设计决策与正式实现截图
wrangler.jsonc            Worker + Static Assets + R2 绑定 + vars.LINK_TTL_HOURS=168
```

## 部署与运维

线上资源都在用户 Cloudflare 账号下，用本机 `cf` CLI 的登录态驱动项目内 `wrangler` 操作（`CLOUDFLARE_API_TOKEN` 取自 `cf` 配置，不回显、不落盘）：

```powershell
# 用 cf 的 OAuth 登录态给 wrangler 使用（在当前 shell 进程里）
$cf = Get-Content -Raw (Join-Path $env:APPDATA 'xdg.config\cloudflare\config\default.json') | ConvertFrom-Json
$env:CLOUDFLARE_API_TOKEN = $cf.oauth_token
$env:CLOUDFLARE_ACCOUNT_ID = (cf auth whoami | ConvertFrom-Json).accounts[0].id
pnpm build
pnpm exec wrangler deploy
```

- **R2 桶**：`xianying-media`（私有，仅 Worker 绑定 `MEDIA` 访问）。建桶：`pnpm exec wrangler r2 bucket create xianying-media`。
- **生命周期兜底**：`wrangler r2 bucket lifecycle add xianying-media expire-shares shares/ --expire-days 8 --force`（已配置；R2 的对象过期清理按天运行，Worker 的到期判断精确到秒，物理删除可能滞后）。**若把 `LINK_TTL_HOURS` 调到 192 小时（8 天）以上，必须同步调大过期天数（至少 TTL 天数 + 1）**。
- **Secrets**：`OWNER_CREDENTIAL`（主人密码在浏览器端 PBKDF2 拉伸后的派生凭据）与 `SESSION_SECRET` 通过 `wrangler secret put` 写入，不在仓库里。改主人密码：重新运行 `pnpm set-password` 得到新的 `OWNER_CREDENTIAL` / `SESSION_SECRET`，分别 `pnpm exec wrangler secret put OWNER_CREDENTIAL`、`pnpm exec wrangler secret put SESSION_SECRET`（本机交互，不经过对话），然后把新密码存进你的密码管理器并删除本机临时文件。
- **路由/自定义主机**（`wrangler.jsonc` 的 `routes`，部署时由 wrangler 同步）：
  - `xy.8613800.xyz`：`custom_domain: true`，Workers Custom Domain（DNS AAAA `100::` 由 Cloudflare 维护，HTTPS 自动）。
  - `xy.mx1700.com/*`：`zone_name: "8613800.xyz"` 的 Worker Route → `xianying`。`xy.mx1700.com` 是 SaaS 区域 `8613800.xyz` 下的 active custom hostname（custom origin `xy.8613800.xyz`）。**522 的根因**：把 Worker Custom Domain 当作 SaaS custom origin 时，origin 解析到无真实后端的 `100::`，Cloudflare 连源站超时返回 522；按 Cloudflare for SaaS 文档，给 SaaS 区域加一条匹配该自定义主机名的 Worker Route 后，Worker 在 origin 解析之前就直接处理请求，`custom_origin_server` 被绕过。加上该 Route 后 `xy.mx1700.com` 全流程与缓存均正常（实测 10 项）。
- **配置**：`wrangler.jsonc` 中 `workers_dev: true`、`preview_urls: false`，`routes` 包含上述两条，`LINK_TTL_HOURS` 默认 `168`。
- **上传性能注意**：实测经 `xy.mx1700.com`（SaaS 自定义主机名）上传较大请求体明显慢于主域名：300KB PUT 约 5–9 秒，而 `xy.8613800.xyz` 约 0.6 秒（Worker 执行只占 ~0.5s，延迟在自定义主机名入口；清掉 custom origin 测试仍未改善，已恢复原设置）。查看/播放/下载的 GET 路径正常。**主人上传请用 <https://xy.8613800.xyz>**；若要在 `xy.mx1700.com` 上传大文件，需要进一步改接入方式而不是改业务代码。
- **`_headers` 的坑**：Cloudflare 的 `_headers` 文件不要写 CSS 风格的 `/* … */`，规则块就是 `/*` 开头加缩进头列表，否则部署会报 `Invalid _headers configuration`。

## 素材与许可

- 字体：Noto Serif SC / Noto Sans SC 可变字体，来自 `@fontsource-variable/*`（SIL Open Font License 1.1），已自托管切片。
- 图标：`lucide-react`（ISC License）。
- Demo 与测试样片来自 [MDN CC0 示例视频](https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4)；图片 `demo/assets/tide.jpg` 来自 [Unsplash](https://images.unsplash.com/photo-1518837695005-2083093ee35b)（Unsplash License），仅作演示占位。
