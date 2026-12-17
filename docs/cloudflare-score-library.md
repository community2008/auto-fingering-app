# Cloudflare Pages + R2 在线曲谱库

在线曲谱库使用 **Cloudflare Pages（静态站点 + Pages Functions）** 和 **R2 存储桶** 实现：
访客可以浏览、分类筛选和检索 MusicXML 乐谱；上传/删除自己的乐谱需要通过 **GitHub OAuth** 登录。

## 功能与分区

- 两大分区：`乐谱`（`human`）与 `AI 乐谱`（`ai`）。
- 两个分区共用子分类：`ACG`、`练习曲`、`古典`、`流行`、`其他`（定义在 `shared/scoreLibrary.ts`，可自行增改）。
- 检索：按曲名、作者/作曲家、标签、上传者 GitHub 用户名、分区/分类名进行关键词匹配（多个关键词取交集）。
- 上传：仅支持 `.musicxml`、`.xml`、`.mxl`，会校验扩展名和内容（XML 必须包含 `score-partwise` / `score-timewise`，MXL 必须是 ZIP），单文件上限 20 MB。
- 删除：仅上传者本人可以删除自己的乐谱。
- 本地导入的私人乐谱不会自动公开到在线曲谱库；公开上传必须先在弹窗里填写标题、分区、子分类并主动提交。

## 架构

```text
浏览器 ──► Cloudflare Pages 静态资源（dist/）
   │
   └─ /api/* ─► Pages Function functions/api/[[path]].ts
                  └─► worker/index.ts（与本地 Vite 开发服务器共用）
                        ├─ /api/auth/*   GitHub OAuth + HMAC 签名 Cookie 会话
                        └─ /api/scores*  读写 R2 存储桶绑定 SCORES
```

- 只需要 **1 个 R2 存储桶绑定**（`SCORES`），不需要 D1 / KV。
- 每个乐谱存成 R2 对象 `scores/<16位id>`，文件字节作为对象内容，元数据（标题、作者、分区、分类、标签、上传者、时间等）放在对象的 `customMetadata.meta`（JSON 字符串，控制在 2 KiB 限制内）。
- 列表接口通过 `R2.list({ prefix: "scores/", include: ["customMetadata"] })` 一次读取元数据，按 `truncated` 正确翻页处理分页。
- 会话 Cookie：`af_session`，HttpOnly + SameSite=Lax + HTTPS 下 Secure，365 天有效，HMAC-SHA256 签名（`SESSION_SECRET`）；每次调用 `/api/auth/me` 时若剩余有效期不足 30 天会自动续签，原生端返回的新 Bearer 令牌由 App 双写到 localStorage 与 `@capacitor/preferences`，重装以外重启 App 不会丢登录。
- 服务端代码只依赖 Web 标准 API（Request/Response/FormData/Web Crypto），所以 `npm run dev` 用同一个 `handleApi` 运行，仅把 R2 换成磁盘适配器 `server/diskR2.ts`。

### HTTP 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/health` | 返回 `{ ok, storage, authEnabled, githubConfigured }`，不包含任何密钥 |
| `GET` | `/api/auth/me` | 当前登录用户 `{ user, authEnabled, devAuth? }` |
| `GET` | `/api/auth/login?next=/…` | 跳转 GitHub 授权（本地开发时直接模拟登录） |
| `GET` | `/api/auth/callback` | GitHub OAuth 回调，写入会话 Cookie 并跳回 `next` |
| `POST` | `/api/auth/logout` | 清除会话 Cookie |
| `GET` | `/api/scores?section=&category=&q=&limit=&offset=` | 列表 + 检索，返回 `{ version: 2, items, total, limit, offset, facets }` |
| `POST` | `/api/scores` | 上传乐谱（`multipart/form-data`：`file`、`title`、`composer`、`section`、`category`、`tags`），需要登录 |
| `GET` | `/api/scores/:id` | 下载乐谱文件（带原文件名） |
| `DELETE` | `/api/scores/:id` | 删除自己的乐谱，需要登录 |

`facets.sections` 与 `facets.categories[section][category]` 提供各分区/子分类的数量，供界面标签显示。

## 免费额度说明（以 Cloudflare 官网为准）

- **R2 Free**：每月 10 GB-month 标准存储、100 万次 Class A 操作（写入/列举）、1000 万次 Class B 操作（读取）、公网出站流量免费。
- 开通 R2 需要在 Cloudflare 账户绑定信用卡或 PayPal（即使只使用免费额度）；可开启账单提醒。
- **Workers / Pages Functions Free**：每天 10 万次请求、每次调用 10 ms CPU 时间（本项目的列表读取是网络等待，不占 CPU）。上传请求体在 Worker 免费版上限为 100 MB，本接口自行限制为 20 MB。
- 超过免费额度会按量计费；如果担心被刷，可以在 Cloudflare 控制台添加 WAF/Rate limiting 规则或给上传接口加访问限制。

## 公开 / 私密信息边界（重要）

**可以开源（公开仓库）**

- `shared/`、`worker/`、`functions/`、`server/diskR2.ts`、`server/scoreLibrary.ts` 中的代码。
- 前端界面代码与 `docs/cloudflare-score-library.md`。
- `wrangler.toml` 占位示例（`your-pages-project`、`your-r2-bucket-name` 只是通用占位名）。
- `.dev.vars.example`（只包含占位符）。

**必须保持私密，不要提交、不要复制到公开仓库或 `auto-fingering-app` 发布目录**

- `GITHUB_CLIENT_ID`、`GITHUB_CLIENT_SECRET`、`SESSION_SECRET`。
- Cloudflare Account ID、API Token、Global API Key、邮箱等账户信息。
- 你真实使用的 Pages 项目名、R2 存储桶名、自定义域名（如果视为私密信息）。
- `.dev.vars` / `.dev.vars.*`、`.wrangler/`、`.private/`、`uploaded-scores/`（均已写入 `.gitignore`）。
- 本地测试数据与备份文件。

推荐做法：真实部署配置只写在本地 `.dev.vars`（本地调试）和 Cloudflare Dashboard 的环境变量/密钥里；个人部署备忘放在 `.private/` 目录（已被 `.gitignore` 忽略）。如果要把本功能同步到公开仓库 `auto-fingering-app`，只复制代码、文档和占位示例，复制前先确认没有上述任何私密文件。

## 部署步骤

### 1. 创建并绑定 R2 存储桶

在 Cloudflare Dashboard → R2 Object Storage 创建存储桶（例如 `auto-fingering-scores`）。

在 Cloudflare Pages 项目设置中绑定：
- Variable name：`SCORES`
- R2 bucket：你的存储桶

或者修改本地 `wrangler.toml` 中的 `name`（Pages 项目名）和 `bucket_name` 后使用 Wrangler 部署：

```toml
name = "你的-pages-项目名"
pages_build_output_dir = "dist"
compatibility_date = "2026-12-01"

[[r2_buckets]]
binding = "SCORES"
bucket_name = "你的-r2-存储桶名"
```

> 如果真实项目名/桶名属于私密信息，请只在本地修改，不要把带真实值的 `wrangler.toml` 推到公开仓库。

### 2. 创建 GitHub OAuth App

GitHub → Settings → Developer settings → OAuth Apps → New OAuth App：

- Homepage URL：`https://你的站点域名`
- Authorization callback URL：`https://你的站点域名/api/auth/callback`

记下 Client ID，并生成 Client Secret。正式环境**不要**设置 `DEV_AUTH_USER`。

### 3. 配置环境变量 / 密钥

在 Cloudflare Pages 项目 → Settings → Variables and Secrets 中添加（或使用 `wrangler pages secret put`）：

| 变量 | 类型 | 说明 |
| --- | --- | --- |
| `GITHUB_CLIENT_ID` | Secret / 变量 | GitHub OAuth App 的 Client ID |
| `GITHUB_CLIENT_SECRET` | Secret | GitHub OAuth App 的 Client Secret |
| `SESSION_SECRET` | Secret | 随机长字符串，用于签名会话 Cookie（如 `openssl rand -hex 32`） |

GitHub OAuth App 只需要 `read:user` 权限来读取公开资料（登录名、昵称、头像）。

### 4. 构建并部署

```bash
npm run build
npx wrangler pages deploy dist --project-name 你的-pages-项目名
```

也可以在 Pages 的 Git 集成里设置：构建命令 `npm run build`，输出目录 `dist`。`functions/` 目录会被自动识别为 Pages Functions 并打包。

部署后访问 `https://你的站点域名/api/health`，应返回：

```json
{ "ok": true, "storage": true, "authEnabled": true, "githubConfigured": true }
```

### 5. 本地测试

**方式 A：Vite 开发 / 预览服务器（最简单，已内置本地模拟登录）**

```bash
npm run dev        # https://localhost:5173
# 或
npm run build && npm run preview
```

- 打开首页 → “在线曲谱库” → “本地测试登录”，即可用虚拟用户 `local-dev` 上传/删除。
- 数据保存在 `uploaded-scores/.r2/`（已被忽略），不会上传到任何远程存储。
- 可通过环境变量 `SCORE_DEV_USER=名字` 修改虚拟用户名。
- 登录后会自动跳回 `?library=1` 并重新打开曲谱库弹窗，同时清理地址栏参数。

**方式 B：Wrangler 本地模拟 Cloudflare 环境（可选）**

复制 `.dev.vars.example` 为 `.dev.vars`（已被忽略）并填入测试用值；不配置 GitHub 时可以只保留 `DEV_AUTH_USER=local-dev` 来测试上传流程：

```bash
npm run build
npx wrangler pages dev dist
```

## 原生 App 接入（Capacitor Android）

打包后的 Android App 不直接访问 R2：R2 存储桶保持私有，App 通过部署在 Cloudflare Pages 上的 Worker 接口（`/api/*`）获取和上传乐谱。App 内的在线曲谱库入口和 GitHub 登录只在构建时配置了服务地址后显示。

### 1. 构建时配置站点地址

在项目根目录创建 `.env.local`（已被 `.gitignore` 忽略，不要提交、不要放进公开仓库）：

```bash
VITE_LIBRARY_API_BASE=https://你的站点域名
```

然后重新构建并同步 Android 工程：

```bash
npm run build
npx cap sync android
```

- 该变量只影响原生 App；浏览器访问站点时仍使用同源 `/api/*`。
- 未配置或不是 `https://` 地址时，App 会像之前一样隐藏在线曲谱库入口，其余功能不受影响。
- 地址会编译进 APK；如果域名本身也属于私密信息，不要把带真实值的 `.env.local` 或构建产物提交到公开仓库。

### 2. App 内 GitHub 登录流程

1. 用户在 App 的在线曲谱库弹窗点击「使用 GitHub 登录」。
2. App 用系统浏览器（Custom Tabs）打开 `https://你的站点域名/api/auth/login?native=1&next=…`。
3. GitHub 授权后，Worker 的 `/api/auth/callback` 不写 Cookie，而是 302 跳转到 App 的自定义协议：
   `autofingering://auth/callback?token=<30天有效的HMAC会话令牌>&next=…`。
4. Android 通过 `AndroidManifest.xml` 里的 intent-filter 把 App 唤回前台，`@capacitor/app` 的 `appUrlOpen` 事件解析 token 并同时保存到 WebView 本地存储与原生 Preferences（`af_library_token`），之后每次启动都会自动恢复会话。
5. 之后 App 调接口都会带上 `Authorization: Bearer <token>`；Worker 同时接受浏览器 Cookie 和 Bearer 令牌。退出登录只需在 App 内清除 token。

服务端已为 Capacitor WebView 来源（`https://localhost`、`http://localhost`、`capacitor://localhost`）处理 CORS 预检，并且只允许这些来源跨域访问，不需要开启 Cookie 跨域。GitHub OAuth App 的回调地址仍然只需要填 `https://你的站点域名/api/auth/callback`，无需新增回调。

可选服务端变量（一般不用设置）：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `NATIVE_AUTH_REDIRECT` | `autofingering://auth/callback` | 原生登录完成后的深链地址（必须与 App 的 scheme/host 一致） |
| `NATIVE_APP_ORIGINS` | `https://localhost,http://localhost,capacitor://localhost` | 允许跨域调用 API 的 WebView 来源，逗号分隔 |

### 3. 测试清单

- App 内打开在线曲谱库：应能浏览、按分区/子分类筛选、搜索并打开乐谱。
- 点击 GitHub 登录：跳转系统浏览器 → 授权 → 自动返回 App 并显示 GitHub 用户名。
- 登录后上传乐谱、删除自己的上传；退出后登录按钮恢复。
- 抓包/查看网络可确认 R2 域名和存储桶从未暴露给 App，只有 Pages 域名的 `/api/*` 请求。

## App 内部存储与导出

- 在 App 内从在线曲库打开或导入的乐谱会保存到 App 私有目录（Capacitor Filesystem `Directory.Data` 下的 `scores/index.json` 与 `scores/files/<id>.bin`），不需要进入公开领域，离线也能打开。
- 「我的乐谱」支持「另存/导出」：原生端写入缓存目录 `exports/` 后调起系统分享（保存到文件、发送到其他 App 等），浏览器端直接下载。
- App 内设置（指法风格、影响强度、预备拍开关、残影浓度等）持久化在本地，每次启动都会恢复。

## 关于许可与内容

- 代码遵循仓库的 Apache License 2.0。
- 请只上传你拥有分享权利的曲谱；上传者需对自己上传的内容负责。
- 在线曲谱库中的用户上传内容由上传者提供，站点维护者可以通过 R2 控制台删除违规对象。
