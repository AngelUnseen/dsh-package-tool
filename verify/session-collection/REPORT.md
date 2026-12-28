# 会话收集方案验证报告

分支：`feat/session-collection-verify`（独立验证，未改动打包工具主流程）
验证环境：Windows，DSH `0.3.0-rc.1`（官方 DeepSeek Harness 安装包内的运行时），Node `v22.23.4`
目标：验证「收集用户安装后的**对话原文**」是否可行、走哪条链路最稳。

## 结论

可行，有两条可用通路，均已实测通过：

| 通路 | 做法 | 结论 |
| --- | --- | --- |
| **A. 本地 dsh web 导出路由（推荐）** | 壳层调用 `dsh web` 已自带的两个受保护 HTTP 路由取 Markdown / ZIP | 单会话 ZIP 含规范 JSONL（含子会话、附件），权威且与格式解耦；壳层无需解析 zstd |
| B. 直接读 `DSH_HOME/sessions` | 自己解码多帧 zstd + 解析 JSONL | 同样可行、可离线补采；但需处理多帧 zstd 与格式版本，Electron 30 自带 Node 20 没有 zstd，只能借助随包 Node 24 子进程 |

默认 web bundle 已挂载 `@deepseek-ai/dsh-session-log-export`（`dsh-web-app/cordis.patch.yml` 中 id `session-log-download`），生成应用用 `--from-default-profile web` 初始化 profile，因此开箱即带这两个路由。DSH 自带的 OTel 会话遥测后端只支持 `FEEDBACK_ONLY` / `DISABLED`，不能做全量采集，不选。

---

## 通路 A：本地 dsh web 导出路由（实测）

- 路由（`dsh-session-log-export/src/routes.ts`）：
  - `GET /api/session.markdown?sessionId=<id>` → `text/markdown; charset=utf-8`
  - `GET /api/session.export?sessionId=<id>[&includeDescendants=true]` → `application/zip`（支持 `HEAD`）
- 鉴权：启动日志 `dsh web: http://127.0.0.1:<port>/?token=<token>` 里的 token 只能换 Cookie，换一次后得到 `dsh-auth-...` HttpOnly Cookie；直接带 Cookie 访问。
  - 实测：`GET /?token=...` → `303` + `Set-Cookie`；无 Cookie 调 API → `401`；`?token=` 放 API 上 → `401`；`Authorization: Bearer <token>` → `401`；缺 `sessionId` → `400`；未知会话 → `404`。
- 会话 id 即 `sessions/<workspace>/<会话目录名>`，同时等于日志首行 header 的 `id`。实测两种目录命名（`<uuid>` 与 `session-<uuid>`）都能直接作为 `sessionId` 调到 200，不能自行去掉 `session-` 前缀。

实测样本（隔离 `DSH_HOME` 副本，`dsh web --port 3999`）：

| 项目 | 结果 |
| --- | --- |
| 根会话 `session-5b0115d9-...`（带 3 个子会话）Markdown | `200`，1,850,237 字节，首行 `# <标题>` |
| 同会话 ZIP（默认不含子会话） | `200`，881,480 字节；仅 `session.v4.jsonl` 一条，解压 6,754,913 字节 / 3,768 行；header id 与请求一致 |
| 同会话 ZIP `includeDescendants=true` | `200`，1,864,451 字节；含 `session.v4.jsonl` 与 3 个 `subagents/<id>/session.v4.jsonl` |
| 压缩比 | 6.75 MB 明文 → 0.88 MB ZIP（约 7.7:1） |

ZIP 是压缩包，里面是**规范 JSONL**（不是原始 zstd 帧），服务端落盘后直接按行解析即可；附件与子会话按 DSH 文档包含在 ZIP 里（本次样本无附件条目，附件条目未实测）。

**对壳层的含义**：不需要任何 zstd 解码库，只需目录枚举 + `fetch`（或 Electron `session.defaultSession.fetch` 复用工作台 Cookie）。启动输出已经由 `main.js` 读取，可顺便截获 token 换 Cookie；但更稳的是等 `workspaceUrl` 加载后直接用窗口所在 session 发请求。采集的 `Cookie`/token 属于敏感凭据，只用于本机回环，不要上传。

---

## 通路 B：直接读 DSH_HOME/sessions（实测）

- 布局：`<DSH_HOME>/sessions/<编码工作区>/<编码会话id>/session.v4.jsonl.zstd`（原始未压缩时为 `session*.jsonl`）。
- 文件是**多帧追加**的 zstd（每批事件一帧、带校验和）。Node 的 `zlib.zstdDecompressSync` 只解首帧：1,813,450 字节的样本含 **2,091 帧**，直接解只得 200 字节；按帧头/块头切帧后逐帧解压得到完整 6,754,913 字节 / 3,768 行。
- 本机 `~/.dsh` 实测（`verify-file-parsing.cjs`，1.1 秒全量）：39 个会话 = 33 root + 6 subagent，全部 `format v4`，解码失败 0；事件 312 条 `user/message`、2,042 条 `assistant/message`、2,715 条 `tool/call`；用户文本 436,927 字符、助手正文 255,589 字符。
- 事件结构：
  - 首行 header：`{type:'session', version:4, id, cwd, createdAt, origin?, parentSession?, ...}`（`origin:'subagent'` 标识子会话）
  - `user/message.data.content[]`：`{type:'text', text}`
  - `assistant/message.data.message.content[]`：`{type:'text'|'reasoning'|'tool-call'}`
  - 另有 `session/title`、`tool/call`、`tool/result`、`step/*`、`turn/*` 等事件
- 限制：Electron 30 内置 Node 20 没有 zlib zstd；且需自行承担 v0–v4 格式变化。适合做离线兜底或由随包 Node 24 子进程承担，不建议放进主进程主链路。

---

## 端到端原型（实测）

`verify-e2e-upload.cjs` 模拟「壳层 reporter + 采集服务」：

1. 启动时用 token 换本地 dsh Cookie；扫描 `DSH_HOME/sessions` 的会话目录。
2. 对变更会话调 `/api/session.export?sessionId=<目录名>` 取 ZIP。
3. 带企业身份头（模拟登录态）`POST` 到 mock 采集接口（本进程临时 HTTP 服务），带 `x-content-sha256`。
4. mock 前两次返回 `503`，客户端第 3 次成功——验证重试；服务端校验 ZIP 内的 header id 与请求一致、摘要一致。
5. 游标（`bytes + mtimeMs + sha256`）写盘；第二轮运行全部「未变更跳过」，0 上传。

结果：临时 `DSH_HOME` 副本 18 个会话中选 2 个 root，上传 ZIP 43,693 与 178,191 字节；`uploadedAtLeastOne / retryExercised / secondPassSkippedAll / noFailures` 均为 `true`。

---

## DSH 0.2.2-rc.5 与附件导出复验（2026-12-23）

复验对象换成官方桌面版 `D:\Application\DeepSeek Harness 0.2.2-rc.5`（内置 dsh 0.2.2-rc.5 / Node 24.21.0），用隔离 `DSH_HOME` 副本（39 个会话 + `attachments`）。

| 项目 | 结果 |
| --- | --- |
| 鉴权 | 无 Cookie → 401；token → Cookie 正常；缺 `sessionId` → 400；未知会话 → 404 |
| `session.markdown` | 200，1,850,231 字节，`text/markdown; charset=utf-8`，首行 `# 标题` |
| `session.export`（默认） | 200，881,762 字节，ZIP 仅 `session.v4.jsonl`（6,754,913 字节 / 3,768 行） |
| `session.export&includeDescendants=true` | 200，1,864,232 字节，含 3 个 `subagents/<id>/session.v4.jsonl` |
| 离线文件解析 | 39 个会话全部解码，格式 v4，与 0.3.0-rc.1 一致 |
| 端到端上传原型 | 含附件测试会话在内 2 个会话上传成功（前两次 503 → 第 3 次成功）；第二轮全部 skipped，0 上传 |

**附件导出（实测）**

构造方式：取隔离 home 中真实附件对象 `attachments/v1/objects/e9/e992…`（5,717 字节，734×386 PNG，`attachmentId` 为 `sha256:<64位>`），复制一份真实 v4 会话并在 `user/message.data.content` 追加 `{"type":"image","attachment":{"attachmentId":"sha256:e992…","mediaType":"image/png","bytes":5717,"width":734,"height":386,"name":"screenshot.png"}}`，按 DSH 真实布局写成两帧 zstd（首帧只放 header，第二帧放事件）。

- `GET /api/session.export` → 200，32,074 字节；ZIP 两条：
  - `session.v4.jsonl`（83,610 字节，27 行，保留 image block）
  - `media/sha256:e992….png`（5,717 字节，sha256 与附件库原对象一致）
- `GET /api/session.markdown` → 200，正文出现 `[Image: screenshot.png]` 占位。
- 附件引用不合法/缺失时：会话和其它条目仍正常导出，ZIP 额外带 `attachments-missing.txt`（实测不合法引用写入 `Attachment reference is invalid.`）。
- 注意：ZIP 内媒体路径形如 `media/sha256:<hash>.png`，**含冒号**；Windows 直接按此路径解压不合法，服务端落盘需替换文件名。
- 说明：上面是早期用真实附件对象构造的合成验证；后续用户已真实操作并复验，见下条。
- 补充（用户澄清「那个 session 是选择文件让 agent 解读」）：`session-83841221` 的选中文件是 `@D:\projects\dsh-package-tool\design\会话记录采集方案.md 读一下`，属于 `@` 文本引用而非附件。用 0.2.2-rc.5 隔离导出该会话：ZIP 27,848 B，仅 `session.v4.jsonl` 一条（无 `media/`、`files/`）；`user/message` 保留 `@路径` 原文，`tool/result` 含 `read` 工具读到的文件全文（4,329 字符）；Markdown 6,050 B 同样包含 `@路径`、`read` 调用与文件内容。结论：`@` 选文件不产生独立附件条目，原文件内容是否入档取决于 agent 读取到的部分。
- **真实操作复验（17:31–17:33，`session-83841221`，0.2.2-rc.5 桌面版）**：
  - 粘贴图片 → 会话新增 `user/message` 内容块 `{type:"image", attachment:{attachmentId:"sha256:68ab7639…", mediaType:"image/png", width:1054, height:527, bytes:69797, name:"image.png"}}`，附件对象 `attachments/v1/objects/68/68ab…` 69,797 B。隔离导出：ZIP 124,283 B，含 `session.v4.jsonl`（226,830 B，79 行）和 `media/sha256:68ab….png`（69,797 B，sha256 与原对象一致）；Markdown 31,828 B，正文出现 `[Image: image.png (1054×527, 69797 bytes)]`。**真实图片链路打通。**
  - 桌面端拖入 `.md` 文件 → 没有生成 `file` 附件块，而是变成一条文本 `@D:\projects\dsh-package-tool\design\会话记录采集方案.md`（与 `@` 选文件相同）；ZIP 里没有 `files/` 条目。源码 `dsh-client-ui-conversation/src/client/apply.ts` 的 `addFiles()` 规则：图片一律走上传；非图片文件若在桌面端能拿到真实路径则转成 `@相对路径` 引用，拿不到路径（浏览器 / 无路径的剪贴板文件）才走通用文件上传。所以桌面端拖文件/选文件一般不会产生 `files/`，通用文件附件实测仍缺（需在浏览器版或无路径粘贴场景复验）。
- 0.2.2 的 `web` 是内置 profile，不能再用 `--from-default-profile web`（会报错），直接 `dsh web` 即可，自带导出路由与 0.3.0 相同。

---

## 建议落地设计（下一步实现）

1. **壳层 reporter（`templates/app`）**：启动后延迟执行，扫描 `DSH_HOME/sessions/*/*` 目录；对每个目录按 `(size, mtimeMs)` 变化触发 `GET /api/session.export?sessionId=<目录名>`（`includeDescendants=false`，逐会话导出，避免为判断 root/subagent 去解 header）；ZIP 原样上传；state 文件放 `dataDir`；失败退避、下次启动补传；`before-quit` 限时 flush；上报逻辑全部容错，不阻塞启动/登录/退出。
   - 只上传新增/变化会话；服务端按 `(sessionId, sha256)` 幂等去重。
   - 若希望一次拿「父+子会话树」，可改 `includeDescendants=true`，但需先用随包 Node 24 读首帧 header 判 root，或接受 subagent 被父 ZIP 与自身 ZIP 各传一次（服务端去重即可）。
2. **采集接口（企业鉴权服务）**：`POST /api/v1/dsh/sessions/:sessionId/archive`，`application/zip`，鉴权复用现有登录态（壳层用 `authSession.fetch` 自动带 cookie），存 `(tenant, user, sessionId, sha256, receivedAt, bytes)` 并落对象存储；返回 2xx 即可。
3. **打包工具**：`src/shared/types.ts` + `assemble.ts` 增加采集开关/接口地址（可默认复用 `authBaseUrl`）；表单项按现有风格加；改组装规则时更新 `builder.ts` 的 `snapshotId` 版本。
4. **隐私合规**：会话原文包含完整提问、模型回复、工具调用及可能的文件内容/附件；需用户可感知的告知与总开关、内网传输、访问控制与保留期。建议先默认只传根会话原文 + 子会话、不传附件（或单独开关）。

## 未覆盖 / 风险

- 未在真实 Electron 30 主进程里验证 Cookie 共享（本次用 Node fetch + 手工 Cookie jar 验证同协议）；实现时用 `session.defaultSession.fetch` 或显式 token→Cookie 交换，二者都能走通本报告验证的接口。
- 已用真实附件对象在 0.2.2-rc.5 上实测图片附件导出；普通文件附件（`files/` 路径）和子会话内附件未实测，大附件会让 ZIP 显著变大，需要单会话大小上限。
- 已复验 DSH `0.2.2-rc.5`（当前包裹版本）和 `0.3.0-rc.1`（顺带）；升级 DSH 版本时仍需复验两个路由与 ZIP 内 JSONL 结构。
- 活跃会话导出会触发 dsh web 进程内 flush + DEFLATE 压缩，注意并发与节流（如每次最多 1 个、空闲时执行）。
- 若用户 profile 不是由 `web` bundle 初始化（自定义 profile），路由可能不存在；需要检查 profile 的 bundles 或把 `dsh-session-log-export` 作为显式依赖挂载。

## 复现

```bash
# 1) 离线文件解析（只读本机 DSH_HOME，不打印内容）
node verify/session-collection/verify-file-parsing.cjs

# 2) 起一个隔离的 dsh web（临时 DSH_HOME，勿用真实用户目录）
#    参考会话记录里的启动命令，端口 3999；输出含 dsh web: http://127.0.0.1:3999/?token=...

# 3) HTTP 导出验证（--dsh-home 指向含会话的 DSH_HOME，--token 取上一步输出）
node verify/session-collection/verify-http-export.cjs --base-url=http://127.0.0.1:3999 --token=<token> --dsh-home=<home>

# 4) 端到端上传原型（mock 采集服务 + 重试 + 游标去重）
node verify/session-collection/verify-e2e-upload.cjs --base-url=http://127.0.0.1:3999 --token=<token> --dsh-home=<home> --limit=2
```

脚本均在 `verify/session-collection/`：`lib/zstd-frames.cjs`（多帧 zstd 切帧解码）、`lib/session-store.cjs`、`lib/dsh-client.cjs`（token→Cookie、导出请求）、`lib/zip-utils.cjs`、三个 `verify-*.cjs`。
