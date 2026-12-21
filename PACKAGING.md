# 正式打包性能验证

桌面端和 CI 使用同一个物料准备流程与 electron-builder 配置。标题栏的「快速」按钮可切换压缩模式，蓝色高亮时启用快速压缩，默认使用标准压缩。Windows 标准模式使用 normal，快速模式设置 7-Zip 压缩等级 1，两者都关闭差分更新用的 blockmap。方德标准模式使用 XZ，快速模式使用 gzip。快速模式通常生成更大的文件。CI 默认使用标准模式。

Node.js、Python、DSH、pnpm 同时下载。Node.js 和 Python 各自在下载完成后解压，pnpm 等待自身下载和 Node.js 解压。首次安装 DSH 依赖时并行准备 Electron、NSIS 及其资源或 FPM。已有依赖时先检查成品缓存，未命中再与依赖或应用恢复并行准备构建工具。工具下载沿用 electron-builder 的缓存和校验机制。

## 复用范围

- 下载物料按来源地址复用。首次写入时记录 SHA256，再次读取前校验。没有上游摘要的物料只能检测本地内容变化。相同 URL 视为不可变版本。
- DSH 依赖按平台、架构、仓库、DSH 和 Node 发行包摘要、快捷键适配规则版本复用。新环境首次安装仍由 npm 解析传递依赖，不保证不同机器首次构建的依赖完全一致。
- 未签名 Windows 应用按模板、配置、依赖、运行时物料和构建规则版本复用。命中后仍重新生成卸载清单并执行 NSIS。成品未命中时，签名构建及 DEB 重新组装应用。
- 未配置 WIN_CSC_LINK 或 CSC_LINK 时缓存最终 EXE 和 DEB。缓存键包含输出目录以外的配置、应用输入摘要、依赖摘要、安装脚本、Builder 版本及压缩参数。命中时先校验 SHA256，再复制到目标目录的临时文件并重命名。仍需准备运行时、模板和校验依赖缓存，Linux 仍需读取 Python 发行清单。成品缓存会占用额外磁盘空间，包含鉴权地址等配置。
- 调整安装包规则时更新 builder.ts 的 installerCacheId 版本，调整应用组装规则时更新 snapshotId 版本。Electron 版本由 build-tools.ts 统一指定。升级 electron-builder 时同步核对预下载参数和 NSIS 摘要。修改快捷键或依赖处理时，更新 materials.ts 的依赖标识版本。

## 环境变量

默认使用当前用户主目录下的 .dsh-package-tool/cache-v1。DSH_PACK_CACHE 可以指定独立目录。仅使用本人可写的可信目录，预构建应用含鉴权地址等配置。归档采用未压缩 tar，首次写入会增加磁盘占用和耗时，当前不自动清理。

Windows 可同时指定 DSH_PYTHON_MIRROR 和 DSH_PYTHON_SHA256。前者是 HTTPS 基地址，后者是所选版本嵌入包的 64 位十六进制摘要。镜像目录结构为 <版本>/python-<版本>-embed-amd64.zip。镜像失败后使用同一摘要校验官方包。更换版本时同步更新摘要。

## 清理缓存

标题栏的「清理缓存」按本机和方德 Docker 分组，显示下载包、DSH 依赖、预构建应用、最终安装包及当前版本构建工具的大小。默认不选中任何项目。勾选后可查看合计大小，点击「清理所选」执行。打包期间禁用清理。工具按 cache-v1 摘要文件配对识别缓存，不删除输出目录中的正式产物。

标记为共享的 Electron 和 NSIS 或 FPM 缓存可能被其他项目复用。宿主机的全局 npm 缓存不在清理范围内。Docker 仅管理本工具的专用卷，不删除镜像或整个卷。Docker 或对应镜像不可用时仅显示已统计的大小。

## 实测

1. 选用新的 DSH_PACK_CACHE 目录，执行首次正式打包，记录 pack.log 中的总耗时和各阶段耗时。并行阶段和外层计时有重叠，不能相加。
2. 保留相同输入再次打包，检查物料、依赖、最终安装包的命中日志，确认没有启动 electron-builder，并比较两次产物的 SHA256。切换压缩模式后应重新生成安装包，未签名 Windows 应复用预构建应用并重新生成清单。
3. 更改登录地址再次构建，确认复用依赖且重新组装应用。安装后检查新地址、登录、插件、运行时和卸载行为。
4. 对比三个安装包的安装结果。完整耗时以包含构建进程退出和临时工作目录释放的总耗时为准。

小型离线测试命令为 `node --test tests/pack-performance.test.cjs`。测试使用模拟下载和模拟 Builder，不启动桌面程序。

---

# 打包参数与平台细节

## 打包参数

| 参数 | 说明 |
| --- | --- |
| dsh 版本 | 选择要下载和内置的 DSH 主包版本 |
| 应用版本 | 必填，例如 `1.2.3`。用于应用、安装包、卸载项和安装包文件名，同一 DSH 版本可独立迭代 |
| 内网登录页地址 | 未登录时窗口加载的页面 |
| 内网鉴权接口地址 | 启动时请求，200 放行 / 401 跳登录 |
| Node.js 版本 | 默认 24.9.0 |
| pnpm 版本 | 默认 11.28.5，由随包 Node.js 执行 |
| Python 版本 | 默认 3.13.8 |
| 插件安装目标 | `dsh plugin --profile <p> add` 的安装目标列表 |
| profile | `dsh --profile` 使用的环境名 |
| 包类型 | Windows exe（x64）/ 方德 linux-x64.deb（electron-builder `linux` + `target: deb` + `arch: x64`） |

## 运行时隔离约定（生成的应用）

生成应用使用独立运行时，与官方 DSH 共用用户数据。

- 安装时直接部署运行时，设置子进程的 `DSH_PRIMARY_RUNTIME` 指向 `resources/runtime/primary-runtime/`。该目录包含 `runtime.json` 和 `dependencies/{node,pnpm,python}`。初始化 profile、启动 Web 和调用插件 CLI 时使用 Electron 的 Node 模式读取 ASAR。pnpm 仍通过绝对路径调用随包 Node，不改系统 PATH。
- DSH 服务、profile 初始化和插件安装共用用户的 `DSH_HOME`，未设置时使用 `~/.dsh`。凭据、会话、存储共用同一数据根。不同名称的 profile 各自管理配置和插件，同名 profile 的修改会互相影响。
- 清理继承来的 `NODE_OPTIONS` / `NODE_PATH`，仅在子进程 PATH 前置随包 Node 目录。
- 插件安装固定 `--registry=<内网私服>` 并使用应用私有 npm 配置，避免用户全局 `.npmrc` 污染。
- 插件安装的 Node 是另一个进程：`dsh plugin` 通过 `execa(options.command ?? 'pnpm', ...)` 另起 pnpm。直接跑 `node dsh/lib/bin.js plugin ...` 会取 PATH 上的 pnpm（用户的 Node），破坏隔离。必须调用 `runCli({ packageManager: { command, args, env } })`（DSH 0.2.2-rc.5 官方注入点）：`command` = 随包 `node.exe`，`args` = 随包 pnpm CLI，`env` 前置随包 PATH + 内网 registry + 私有 pnpm store。因此安装包物料需内置 pnpm。
- `dsh web` 端口可配置、启动前探测占用；与用户自己起的 dsh 不共端口。

## 取料与构建实现

- Windows EXE 在 Windows 本机构建。方德 DEB 可在 Linux 本机或 Windows 的 Docker Desktop 中构建。DSH 主包、Node.js、pnpm 从 npmmirror 下载，pnpm 需提供 `bin/pnpm.mjs`。Windows 使用 Python 官方嵌入包，不含 pip 和第三方库。Linux 从 uv 发行清单获取 python-build-standalone 并校验 SHA-256。
- 全部下载完成后并行解压 Python 和 Node.js，Node.js 就绪后解压 pnpm。下载节点按响应流实际字节数更新，每 MB 按 1,000,000 字节计算。DSH 下载量只统计主包，生成安装包时由随包 Node.js 执行 npm 安装依赖。生成应用使用 Electron 44.11.5，支持菜单所需的 CSS 锚点定位。

## Windows 制作方德 DEB

1. 启动 Docker Desktop 并使用本机 Linux 容器引擎，确保 docker.exe 在 PATH 中。
2. 在 Windows 打包工具选择「方德 安装包」，填写版本、鉴权、插件与输出目录，按正常流程开始打包。无需安装独立 WSL 发行版。
3. 首次构建用官方 node:24-bookworm 和 npm 镜像生成本地构建镜像，需要 Docker Hub、npmmirror 和 GitHub 网络访问。后续复用同一镜像及 `dsh-package-linux-cache-v1` 缓存卷。
4. 配置、模板和构建代码通过单次任务的只读目录传入，容器在 Linux 文件系统中组装和压缩。输出目录需允许 Docker Desktop 文件共享。dpkg-deb 校验 amd64 架构后才发布到所选 Windows 目录。

容器退出后自动移除。Windows EXE 和 Linux 本机打包不需要 Docker。构建失败可查打包工具用户数据目录的 pack.log。

## 方德 DEB 安装

- 安装后从应用菜单打开 **DeepSeek Harness**，或终端运行 `deepseek-harness`。包名同为 `deepseek-harness`。
- 使用系统安装器。解包前检查程序是否运行，配置时以发起安装的普通用户身份初始化 profile 并挂载插件。安装日志列出插件及执行结果，配置插件时需能访问包源。
- 插件只写入该用户的 DSH_HOME。自定义目录时用 `sudo --preserve-env=DSH_HOME,XDG_CONFIG_HOME dpkg -i ./安装包.deb`。图形安装器无法识别用户或挂载失败时，以目标用户登录后运行 `sudo env DSH_INSTALL_USER="$(id -un)" dpkg --configure deepseek-harness` 重试。
- 工作台使用与 Windows 相同的 40px 标题栏和主题同步，窗口控制按钮由 Electron 绘制。Ubuntu 24.04 用于验证安装和启动。

## Windows 安装与启动

- 安装器内嵌离线应用压缩包，安装时释放至 NSIS 临时目录再解压到选定路径，应用文件可离线解压。配置插件时安装器会等待挂载完成，此时需能访问插件源；运行时仍需访问企业鉴权服务。
- 安装包文件名示例 `dsh-1.2.3-pmx-win-x64.exe`。默认目录 `%LOCALAPPDATA%\Programs\DeepSeek Harness`，选父目录时自动追加一次 `DeepSeek Harness`，最终目录须为空。可分别勾选桌面和开始菜单快捷方式，名称固定且同名保留。
- 卸载器通过 PowerShell 检查本目录应用及随包 Node 进程并通知托盘退出，未退出则停止卸载。清理阶段用临时复制的 Node.js 按清单并发删除，再逐层清理空目录，保留新增文件和非空目录；仅 Node 缺失/复制失败/无法启动时用 NSIS 逐项清理。
- 并行清理仅重试失败项，最多三次。仍有失败时保留卸载入口。详情见 `%TEMP%\dsh-uninstall-<安装路径哈希前八位>.log`。
- 与本机官方 Desktop 分开安装。勿用旧版安装器覆盖新目录，勿将个人文件放进旧安装目录。
- 主程序和卸载程序为 `DeepSeek Harness.exe` / `Uninstall DeepSeek Harness.exe`。图标取自本机 DeepSeek Harness，内网应用用独立 AppUserModelID。未配置证书时由 resedit 写入图标和版本信息，自定义 NSIS 卸载器未单独签名。
- 打包工具用独立 Node 子进程运行 electron-builder。主进程、鉴权配置、状态页和 `dsh/node_modules` 打入 `resources/app.asar`；原生模块和外部程序按 `builder.ts` 的 `asarUnpack` 放到 `resources/app.asar.unpacked/dsh/node_modules`。afterPack 将运行时和 CLI 启动器移到 `resources/runtime`。不复制官方更新通道或签名。
- 默认配置路径 `%USERPROFILE%\.dsh\profiles\<profile>`。初始化优先用已有 profile；目标不存在时若旧版私有目录有对应配置则复制并保留原件，否则从 web 模板初始化。旧版凭据保留在 `%APPDATA%\dsh-offline\<profile>\dsh-home`，企业登录 Cookie 和启动日志在 `%APPDATA%\dsh-offline\<profile>`。
- 鉴权窗口与隐藏工作台窗口使用独立会话，同时启动鉴权检查和本地预热。200 且工作台加载完成后才显示，401 打开登录页，其他状态可重试。通过托盘“退出”关闭本地服务，下次启动重新鉴权。Windows 和方德均在安装时挂载插件，启动时不再安装。启动异常查 `startup.log`。

## 实施阶段

- [x] P1 GUI 骨架：表单 + 配置落盘 + 主进程占位进度
- [ ] P2 取料与组装：Windows x64 已从头取料、构建 NSIS 安装包并核对内嵌压缩包，已验证自选目录和多目录共存，目标机待验收
- [ ] P3 守卫层：鉴权门 + dsh web 预热 + 级联清理（写入生成的应用模板）
- [x] P4 Windows 插件挂载：安装时从内网私服 `dsh plugin add`
- [ ] P5 方德真机验证
- [ ] P6 双平台断网验收 + 签名分发

## 当前参数状态

| 参数 | 值 / 状态 |
| --- | --- |
| 目标 DSH 版本 | **0.2.2-rc.5**（核实 `engines.node >=24.9.0`） |
| 取料源 | **npmmirror 默认**：DSH 走 `registry.npmmirror.com`、Node 走 `npmmirror.com/mirrors/node/`，代码常量可改 |
| profile | **pmx** |
| 插件目标 | **dsh-mcp-connector**（测试用；需要私服时在目标后直接带 `--registry=<内网私服地址>`，不新增 UI 字段） |
| 登录页 / 鉴权接口 | `http://10.20.8.15:8080/login` / `http://10.20.8.15:8080/api/v1/auth/me`（按环境换地址需重新打包） |
| web 端口 | **默认 3080**（`127.0.0.1:3080`，常量 `DSH_WEB_PORT`，非 UI 字段） |
| 方德发行版基线 | 不指定具体发行版，按通用 **linux-x64.deb** 产出；真机适配留到 P5 |
