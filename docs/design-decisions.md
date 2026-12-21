# 显影 · 设计决策记录

> 项目：端到端加密的图片与短视频分享站。生产地址：<https://xianying.mx1700.workers.dev>
> 托管：Cloudflare Workers + Workers Static Assets；存储：**Cloudflare R2**（桶 `xianying-media`，Worker 绑定 `MEDIA`）
> 记录日期：2026-12-21。风格 demo 见 [demo/](../demo/README.md)；正式实现与运维见 [README.md](../README.md)。
> 状态图例：✅ 已确认并落地　🧭 方案已定、细节待实现验证　❓ 待确认

## 1. 已确认的产品决策

1. ✅ **分享单位**：一个链接 = 一次上传的一个文件（一张图片或一段短片），打开即该文件的查看页。不做相册、多文件帖子、信息流、评论、多用户。
2. ✅ **端到端加密边界**：文件在浏览器内加密后才上传；每个文件一把随机密钥，只放在链接 `#` 之后，永不出现在请求里。文件内容、原始文件名、MIME 都加密。Worker / R2 只能看到随机 ID、密文大小与块数、上传时间。
   - 已知边界：页面代码由 Cloudflare 下发，不防「Cloudflare 主动篡改前端代码窃取密钥」；防的是存储侧、日志、抓包与被动托管方。链接丢失或 `#` 后那段被截断，内容永久不可恢复。
3. ✅ **主人认证**：全站只有一个主人，没有注册入口。**实现方式**：密码输入只在浏览器里，用 PBKDF2-HMAC-SHA256（600,000 次、16 字节随机盐）拉伸成 256-bit 凭据；Worker 的 `OWNER_CREDENTIAL` secret 只保存盐与派生结果，校验时做常量时间比较，网络与 Worker 都看不到原始密码；登录失败有 300ms 延迟与单 isolate 的按 IP 限流。登录后发 `HttpOnly; Secure; SameSite=Strict` 会话 Cookie（7 天，HMAC 签名）。所有上传接口都要求该会话。改密 = 重新运行设置脚本并更新 secret。没有注册、找回密码或网页改密入口。
   - 密码只负责「谁可以上传」的授权，不参与内容加密。
   - 把 KDF 放在浏览器是因为 Workers 按 CPU 计费/限制，600k 次 PBKDF2 不适合放在边缘函数里；服务端存的派生结果与密码哈希等价，泄漏后的离线破解成本相同。
4. ✅ **主人界面（选 B：无后台列表）**：站点根路径就是主人入口，未解锁只显示密码框；解锁 → 选文件上传 → 上传完成卡片。**分享链接只在完成页显示这一次**，不落 `localStorage`、不存服务端可读的位置；离开页面即找不回（内容仍可用链接查看，直到过期）。同一解锁会话里可以「再传一帧」。
5. ✅ **查看与下载**：持链接者免登录即可查看；无查看密码、无查看次数限制。查看页提供「下载原图 / 下载原片」按钮——E2EE 下阻止保存没有意义，且下载是明确的用户动作，与「播放/拖动必须流式」是两件事（下载才需要把完整明文落盘）。
6. ✅ **固定有效期**：环境变量 `LINK_TTL_HOURS`（小时粒度整数，≥1），默认 **168 小时 = 7 天**。到期时刻在上传时算好并固化；**改配置只影响新上传**，旧链接按各自上传时的期限走。Worker 每次取文件都检查元数据里的到期时间，到点即返回 410「分享已过期」。根页面文案（「一帧，展七天。」等）随配置变化。
   - R2 生命周期只做物理清理兜底：前缀 `shares/`、8 天后过期删除。当前规则 `expire-shares` 已于 2026-12-21 建好并列出确认。R2 清理按天运行，所以对象物理删除会比链接失效晚一些；到期拦截由 Worker 精确到秒执行。**若把 TTL 调到 ≥192 小时，必须同步调大 lifecycle 过期天数。**
7. ✅ **不做主动删除**：没有删除入口、没有删除凭证；链接只能等到期（或主人自己去 R2 控制台按对象键手动删，分享 ID 在链接里）。发错了只能等过期。
8. ✅ **格式与上限**：图片 `JPEG / PNG / WebP / GIF / AVIF`，单文件 ≤ **20MB**；短片 `MP4 / WebM / MOV`，单文件 ≤ **100MB**。不做转码；短片能否播放取决于浏览器对容器与编码的解码能力，放不了时明确提示并保留下载，不假装成功。
9. ✅ **自定义播放器**：点画面播放/暂停；进度条用 Pointer Events 自己实现，鼠标拖动与手指拖动都支持；拖动时拇指与时间气泡跟随并预览目标时间，**松手才 seek**（流式解密，拖动途中不连续拉取分片）；显示当前/总时长、静音、全屏；支持键盘（空格/K、←/→、Shift+←/→、Home/End、M）。播放中约 2.6 秒无操作控件淡出，移动指针/触摸重新出现；暂停时控件常驻；等待分块时显示缓冲状态；播放中拖动会暂挂并松手恢复。
10. ✅ **技术栈**：单仓库、单个 Cloudflare Worker（TypeScript）+ Workers Static Assets 同时托管 API 与前端；前端 Vite + React + TypeScript + lucide-react 图标；字体 Fontsource 自托管可变字体；**R2 通过 Worker 绑定 `MEDIA` 访问**（没有 S3 密钥、没有 CORS、桶不公开）。
11. ✅ **部署与访问**：本机 `cf` CLI v0.15.0 已登录（用户授权用它操作）；项目内装 wrangler 4.176.0。本机 `cf` 的 OAuth 登录态作为进程内 `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID` 驱动 `wrangler deploy`/R2 命令，token 不落盘、不回显。Worker 名 `xianying`。`workers_dev: true`、`preview_urls: false`。尚未绑定自定义域名。
12. ✅ **风格方向（Q9 选 B）**：浅色画廊风——白底、大留白、偏摄影展陈；**短片查看页仍用深色底**。用户确认风格，只要求**去掉标题旁歪着的印章图案**；demo 与正式版都没有该元素。品牌名「显影」，主文案「一帧，展七天。」。2026-12-21 增加日间 / 夜间自动跟随系统（见第 8 节），短片暗室仍恒定暗色。
13. ✅ **先出 demo，再写正式版**：已先交付静态可交互原型确认风格，随后完成正式实现并上线。

## 2. 短片播放：流式加载 + 流式解密 ✅（已实现并线上验证）

> 用户硬性要求：视频**不能**整段下载并解密完之后才播放或拖动；必须边加载边解密播放，拖动时只取所需部分。演示原型里的 5 秒样片只是本机文件，不代表正式实现的传输方式。

### 2.1 实现路线：分块加密 + Service Worker 拦截 Range 请求流式解密

**上传（按块进行，不攒整文件）**

- 浏览器用 `File.slice` 每次只读一块明文：固定 1 MiB（`CHUNK_SIZE = 1048576`）。
- 每个文件一把随机 256-bit 密钥（只进分享链接的 `#` 片段，`#k=<base64url>`）；每块独立用 **AES-256-GCM** 加密：
  - 12 字节 nonce = 4 字节 0x00 + 8 字节大端块序号。密钥每文件唯一，因此同一密钥下 nonce 永不复用。
  - AAD = `xy:v1:chunk:<分享ID>:<块序号>`，清单 AAD = `xy:v1:manifest:<分享ID>`，防止块被交换或跨分享拼接。
  - 密文块 = 明文块 + 16 字节 GCM 标签；尾块可以更短。逐块认证，任何一块被篡改都会在解密时暴露。
- 每加密好一块就 `PUT` 给 Worker（需要主人会话 + `X-Xy-Grant` 签名授权），Worker 把该块密文作为独立对象写进 R2 绑定：`env.MEDIA.put('shares/<分享ID>/chunks/<块序号>', bytes, { customMetadata: { 'expires-at': String(expiresAt) } })`。浏览器两路上传，内存里同时最多两块明文/密文；网络失败或 5xx 自动重试该块。不在内存里攒完整明文或完整密文。
- 另有一个很小的**加密清单**（同一文件密钥、nonce 序号 `0xFFFFFFFFFFFFFFFF`）：原始文件名、MIME、类型（image/video）、原始大小、分块参数。服务端/R2 只保存：对象名（随机分享 ID 与块号）、对象大小、`customMetadata['expires-at']`。不存文件名与 MIME。
- 上传进度按已加密上传的明文字节推进；全部分块写完后最后上传加密清单，清单出现才算「生效」。未完成的分享没有清单所以不可访问，残余分块交给 R2 生命周期清理。

**查看与拖动**

- 查看页从 `location.hash` 读密钥，拉取并解密清单，得知 MIME、原始大小与块参数；通过 `MessageChannel` 把「分享 ID、密钥、MIME、总大小、块大小、块数」交给同源 Service Worker（只留在内存）。
- `<video>` 的 `src` 指向同源虚拟地址 `/media/<分享ID>`，由 Service Worker 接管；播放器仍是自定义控件的原生 `<video>`，继续使用浏览器自己的解复用与解码器。
- **Service Worker 拦截 `fetch`，解析 `Range` 请求**：把明文字节区间映射到需要的密文块（1 块或连续几块），只向 Worker 请求这些块（`GET /api/shares/<id>/chunks/<i>`）；Worker 校验 `expires-at` 后从 R2 绑定取密文并以流返回；Service Worker 逐块 AES-GCM 解密、校验标签，再把片段以 `206 Partial Content`（正确的 `Content-Range` / `Content-Length` / `Content-Type` / `Accept-Ranges: bytes`）流式交给 `<video>`。
- 对 `bytes=start-` 开放区间一次最多返回 4 MiB 窗口，浏览器读完继续要下一段；MP4 的 `moov` 在尾部时只取尾部那几块。拖动只预览时间，松手才 seek，只取目标附近分块。
- Service Worker 可能被浏览器休眠回收，密钥只在内存：实现为 SW 取块发现登记丢失时向受控页面发 `xy:need-media`，页面收到后用当前清单与密钥重新登记（`xy:register-media`）；已通过「清空 SW 内存后再拖动」的浏览器测试。
- 解密后的块只在 SW 内存里留一个 8 块 LRU，避免来回拖动重复取同一块。峰值内存只与单块 + 浏览器自身媒体缓冲有关，不随文件总大小线性增长。
- 下载按钮仍会完整解密并保存原文件（用户明确点击时才发生），不影响「播放与拖动必须流式」。

**为什么选这条路**

- 密文保持原文件的字节布局，原生解复用器自己处理 MP4/MOV/WebM、索引位置、关键帧查找。
- 不需要在上传时转码或重封装，保留「上传即加密即完成」。
- 逐块 AES-GCM 提供可定位的完整性校验；每块一个 R2 对象、Worker 按序号取，不需要密文偏移换算。

### 2.2 浏览器支持范围 ✅（Q14 选 A）

首版面向桌面 Chrome / Edge / Firefox 与 Android Chrome。本机已实测 Chrome 桌面与 390×844 触屏模拟；Firefox 本机未安装，未实测。iPhone / iPad 与其他 Safari 不把 `<video>` 的媒体分段加载交给 Service Worker：页面通过 UA/能力识别后不启动播放器，明确提示暂不支持流式播放，并保留「下载原片」（由页面直接取块、整段解密后保存）。Safari 分支已用 Chromium 模拟 iPhone UA 验证，真机 Safari 未测；不实现 MSE/fMP4 的 Safari 路线。

## 3. 当前状态（2026-12-21）

1. ✅ 风格与设计令牌定稿；正式前端、Worker、Service Worker、脚本、测试完成。
2. ✅ **R2 存储落地**（用户更正：最早口述为 Backblaze B2，后更正为 Cloudflare R2）：`ObjectStore` 抽象保留，生产实现从 B2 S3 适配改为 `R2Store`（Worker 绑定 `MEDIA` → 桶 `xianying-media`）；`aws4fetch` 与 B2 凭据/配置已移除。桶私有、无公开访问、无 S3 密钥、无浏览器 CORS。
3. ✅ **已部署上线**：<https://xianying.mx1700.workers.dev>，Worker `xianying`，绑定 `MEDIA`（xianying-media）、`ASSETS`、`LINK_TTL_HOURS=168`。
4. ✅ **线上 secrets 已配置**：`OWNER_CREDENTIAL` 与 `SESSION_SECRET`（经 `wrangler secret put` 从 stdin 写入，不经过对话/仓库）。正式站主人密码由站点所有者保存在自己的密码管理器；仓库与文档不记录任何生产密码或本机凭据路径。
5. ✅ **R2 生命周期**：`expire-shares`，前缀 `shares/`，8 天后过期；`wrangler r2 bucket lifecycle list` 已确认。
6. ✅ **验证**：Vitest 30 项（含边缘缓存 4 项）；本地真实浏览器 E2E 57 项（含日间 / 夜间 10 项）；workerd + 本地模拟 R2 绑定烟测 9 项；线上真实环境分阶段复验 13 + 10 + 10 + 8 项全部通过（细节见 README）。
7. ⏳ 未做：自定义域名；Firefox / 真机 Safari 实测；线上到期 410 与 R2 生命周期物理删除的实时等待验证（由单元测试、E2E 410、R2 控制面列出规则覆盖）。

## 4. 线上验证记录（2026-12-21）

对 <https://xianying.mx1700.workers.dev> 用真实 Chrome 验证（13 项通过，随后清理了 16 个测试 R2 对象）：

- 主人密码登录成功；会话 Cookie 为 HttpOnly + Secure + SameSite=Strict，7 天有效。
- 上传图片（`潮汐之间.jpg`，2200×1467，370KB）与 13 块、12.8MB、`moov` 在尾部的 60 秒短片到真实 R2。
- 无 Cookie 的查看者上下文可解密查看图片；下载原图 SHA-256 与源文件一致。
- HTTPS 下 Service Worker 接管 `/media/<id>`，元数据加载出 60.08 秒；点击播放后启动；开播时只请求分块 `[0, 1, 12]`（共 13 块）；拖到 55% 后累计请求 `[0, 1, 6, 7, 12]`；从拖动位置继续播放成功；下载原片 SHA-256 与源文件一致。
- 刷新主人页后回到上传卡，之前的一次性链接不在页面中。
- 测试分享已通过 `wrangler r2 object delete --remote` 逐个删除（图片 1 块 + 清单；短片 13 块 + 清单，共 16 个对象）。

## 5. 运维备忘

- 部署/运维命令与 cf 登录态→wrangler 环境变量的写法见 [README.md](../README.md#部署与运维)。
- 改主人密码：`pnpm set-password` 生成凭据，再 `wrangler secret put OWNER_CREDENTIAL` / `SESSION_SECRET`（本机交互，不经对话）。改密会使所有旧会话失效。
- `_headers` 不能写成 CSS 注释 `/* … */`；Cloudflare 只接受 `/*` 规则块下缩进的 `Name: value` 行。本次部署第一次失败即因此，修正后成功。
- `wrangler.jsonc` 显式 `workers_dev: true`、`preview_urls: false`；重新部署后已不再出现默认开启 Preview URLs 的警告。

## 6. 自定义域名、边缘缓存与 `xy.mx1700.com`（2026-12-21 稍后）

- ✅ **自定义域名**：`xy.8613800.xyz` 通过 `wrangler.jsonc` 的 `routes: [{ pattern: "xy.8613800.xyz", custom_domain: true }]` 绑定 Worker `xianying`；Cloudflare 自动建 DNS、签发证书；线上 HTTPS 200 已验证。`workers.dev` 继续可用。
- ✅ **自定义主机名 `xy.mx1700.com`**：用户在 SaaS 区域 `8613800.xyz` 配置的 custom hostname（custom origin `xy.8613800.xyz`）active 且 SSL active；访问时返回 **522**。
  - 根因：`xy.8613800.xyz` 是 Workers Custom Domain（DNS AAAA `100::`，没有可让 SaaS 连的真实源站 IP）；custom origin 被 Cloudflare 当作 origin 直连时超时，返回 522。DNS CNAME `singgcdn.singgnetworkcdn.com` 只是 Cloudflare 边缘入口，不是此次 522 的直接原因。
  - 修复：在 zone `8613800.xyz` 添加 Worker Route `xy.mx1700.com/* → xianying`（已用 API 添加并经 wrangler 部署同步进 `wrangler.jsonc`，`zone_name: "8613800.xyz"`，无重复路由）。按 Cloudflare for SaaS 文档，Worker Route 命中后请求由 Worker 直接处理，`custom_origin_server` 被绕过。zone 原有路由 `m2t.8613800.xyz/* → mail2telegram` 未动。
  - 结果：`https://xy.mx1700.com/`、`/api/config` 返回 200；在该主机名上完成主人登录、上传、缓存 MISS→HIT、无 Cookie 查看、下载 SHA-256、刷新后链接消失等 10 项实测（测试的 2 个 R2 对象已清理）。
- ✅ **边缘缓存（Cloudflare Cache API）**：用户指出扩展名为空的下载路径不会被 CF 默认缓存；改为 Worker 内显式 `caches.default`：
  - 仅 `/api/shares/:id/manifest` 与 `/api/shares/:id/chunks/:i` 的公开 GET 参与；上传、认证、`/media/*`、错误响应不缓存。
  - 缓存键 = 请求 origin + pathname（忽略查询串）；每个主机名独立缓存（`xy.8613800.xyz` 与 `xy.mx1700.com` 均已验证）。
  - MISS：校验 R2 对象未到期后，将副本以 `Cache-Control: public, max-age=floor(剩余秒数), immutable` + 内部 `X-Xy-Expires-At` 写入边缘缓存；剩余不足 1 秒不写。
  - HIT：检查 `now < expiresAt` 才返回；否则删除缓存并回落 R2（得到 410）。返回浏览器的响应始终 `no-store`，内部到期头被剥离，带 `X-Xy-Cache: MISS|HIT` 与 Cloudflare 的 `CF-Cache-Status: HIT`。
  - 实测：两主机名各 10 项通过；首读清单/分块 `X-Xy-Cache: MISS`，二次 `HIT` 且 `cf-cache-status: HIT`，密文字节完全一致；未登录上传 401 无缓存头。新增 `tests/cache.test.ts` 4 项；workerd 烟测加入真实缓存命中检查，共 9 项通过；单元/集成共 30 项通过。
- 现有 Zone Cache Rule（`av.mx1700.com`/`av.8613800.xyz` 的 artwork 规则）未修改；本应用缓存不依赖 Zone Cache Rule。

## 7. 后续小修：解锁绿点与播放/下载共用密文缓存（2026-12-21 稍后）

- ✅ **解锁状态点改绿**：上传卡「已解锁」前的小点由朱砂红改为 `--live: #3C9162`（正式 `src/styles.css` 与 `demo/styles.css` 同步；仅 `.live-dot`）。线上实测 computed style = `rgb(60, 145, 98)`、5×5px。
- ✅ **下载原片复用播放缓存**：用户反馈短片已播放后点下载仍重新请求网络。
  - 方案：Service Worker 在**每块 GCM 认证解密成功后**，把该块密文（不是明文）写入浏览器 Cache Storage `xy-cipher-v1`，键为同源绝对 URL `/api/shares/<id>/chunks/<i>`；仍保留 8 块明文 LRU 用于回拖，不把整段明文常驻内存。
  - 页面 `decryptWholeMedia` 新增 `reusePlaybackCipherCache`：下载时先按同 URL 查 Cache Storage，校验密文长度后直接本地解密；未命中/长度不符才请求 `/api/shares/<id>/chunks/<i>` 并走既有网络路径。仅传密文，密钥与明文仍只在内存；Cache Storage 被清空/配额失败自动回退网络，不影响播放。
  - 清理：`xy:forget-media`（组件卸载等）同时清内存 LRU 与该分享的密文缓存；换密钥重新登记也清。标签页被强杀等场景可能留下密文缓存（只有密文），由浏览器配额/用户清理回收。
  - 验证：本地 E2E 增 1 项至 47 项——播放/拖动后 Cache Storage 实有 `[8,9,10]`，下载期间这 3 块零重复网络请求，仅新取 `[4,5,6,7,11]`，哈希一致。线上 `xy.8613800.xyz` 8 项通过：正常开播后依次 seek 覆盖整段，Cache Storage 收齐 `[0..12]`，点击下载期间新增 chunk 请求 **0**，SHA-256 与源文件一致；14 个测试 R2 对象已清理。期间额外的上传探测对象也已删除。
- ⚠️ **顺带发现（未改业务代码）**：经 `xy.mx1700.com` 这个 SaaS 自定义主机名上传较大请求体很慢（300KB PUT 约 5–9 秒；`xy.8613800.xyz` 约 0.6 秒，Worker 执行只占约 0.5s）。曾尝试清空 custom origin 测试无改善，已恢复原 `custom_origin_server: xy.8613800.xyz`；查看/播放/下载的 GET 正常。主人上传大文件请用主域名 `https://xy.8613800.xyz`。

## 8. 日间 / 夜间模式：自动跟随系统（2026-12-21）

- **范围与原则**：全站不增加手动开关或额外顶栏，完全由 `prefers-color-scheme` 自动决定。浅色系统保持原来的白墙展厅；深色系统下主人页（锁卡 / 上传卡 / 上传中 / 完成卡）、图片查看页、加载页、过期 / 不存在 / 坏密钥 / 未知路径提示页整体进入暖黑暗房。**短片查看页是「暗室放映」，无论系统明暗都保持暗色**；照片本身不压暗、不加滤镜。
- **令牌**：亮色语义令牌（`--wall` / `--mount` / `--well` / `--ink` / `--ink-soft` / `--muted` / `--faint` / `--line` / `--line-strong` / `--seal-deep`）在 `:root[data-tone="dark"]` 下整套换成暗室值：墙 `#0F0F0E`、卡片 `#171715`、内嵌面 `#0C0C0B`、主文字 `#F2EEE6`、次级文字 `#D8D2C6`、弱文字 `#9C978D`、最弱文字 `#8A857B`、分隔线 `rgba(242,238,230,.11/.22)`、正文红字 `#F09688`。朱砂印章保持 `#BF3B2B`（浅字对红底仍约 4.9:1）；主按钮在夜间反成纸白底 `#F2EEE6` + 深字 `#171715`（悬停 `#FFFFFF`），复制成功态仍为朱砂底 + 浅字。配套值抽为 `--on-ink` / `--ink-hover` / `--on-seal` / `--placeholder` / `--line-hover` / `--well-hover` / `--well-over` / `--frame` / `--print-mat` 与三组投影变量；照片衬底夜间为 `#1B1B19`，空画框 `#171715`、内衬 `#0C0C0B`、幽灵印章透明度提到 `.34`。暗色卡片、内嵌面、按钮、空画框上文字均按对比度核对（主文字 15:1、次级 11:1、弱文字 6:1、最弱 4.9:1）。
- **实现**：`src/lib/hooks.ts` 的 `useTone` 接受 `'auto' | 'light' | 'dark'`；`auto` 解析系统偏好并用 `matchMedia('(prefers-color-scheme: dark)')` 的 `change` 监听实时跟随（组件卸载 / 偏好变化时移除监听）。生效色调同时写到 `html`（CSS 令牌挂载点）与 `body`（兼容既有 `data-tone` 观测），并同步 `<meta name="theme-color">` 为 `#FBFBF8` / `#0F0F0E`；`color-scheme` 随令牌切换，让原生控件与滚动条也跟随。`OwnerPage`、`NotFoundPage` 与 `ViewerPage` 的非短片状态用 `auto`，`VideoViewer` 状态用 `dark` 强制暗室。`index.html` 头部内联脚本在首帧前先按系统设定 `data-tone` 与主题色，避免深色系统下的白墙闪烁；随后由 React hook 接管。组件主题切换走背景 / 文字 / 边框 / 投影过渡，既有 `prefers-reduced-motion` 规则会将其压到最短。`demo/` 原型同步了令牌、首帧脚本与系统变化监听。
- **验证**：`pnpm typecheck`、`pnpm build` 通过；`tests/e2e.mjs` 新增 10 项，共 **57 项全部通过**。覆盖深色系统下手机锁卡、桌面上传卡与完成卡、图片查看页、过期与未知路径提示页的实际计算颜色（包括卡片、按钮、链接内嵌面、复制按钮、画框、地址栏主题色与 `color-scheme`）；在页面不刷新的情况下 `emulateMedia` 深→浅→深与完成卡停留时切浅色均实时生效；浅色系统下短片页仍为暗色。用 `XY_E2E_SHOTS` 导出并人工查看了深色手机锁卡、桌面上传 / 完成卡、深色图片页与过期提示页截图；`demo/` 另用真实 Chrome 检查了深色主人页 / 图片页、浅色切换与短片强制暗色。未做线上部署与真机系统切换验证。
