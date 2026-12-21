# dsh-package-tool

内网离线 dsh 桌面应用的**可视化打包工具**。在有外网的开发机上填参数、点按钮，产出可在完全离线的内网环境安装的 dsh 应用安装包。

产物是什么、为什么这么设计，见设计说明（同仓库 docs，后续补充）。本 README 只讲开发。

## 背景速览

- 打包对象：DSH 本体。`dsh web` 在本机起服务，浏览器加载网页。
- 打包工具本身跑在有网开发机；产出的安装包跑在内网 Win10 / 方德 x86_64。
- 安装后的应用：启动时并行预热 `dsh web` 子进程 + 请求内网鉴权接口；未登录显示企业登录页，通过后直接导航 `localhost:端口`；关闭窗口后驻留托盘，退出应用时终止子进程。

## 运行时隔离约定（生成的应用）

生成应用使用独立运行时，与官方 DSH 共用用户数据。

- 安装时直接部署运行时，设置子进程的 `DSH_PRIMARY_RUNTIME` 指向 `resources/runtime/primary-runtime/`。该目录包含 `runtime.json` 和 `dependencies/{node,pnpm,python}`。初始化 profile、启动 Web 和调用插件 CLI 时使用 Electron 的 Node 模式读取 ASAR。pnpm 仍通过绝对路径调用随包 Node，不改系统 PATH。
- DSH 服务、profile 初始化和插件安装共用用户的 `DSH_HOME`，未设置时使用 `~/.dsh`。凭据、会话、存储共用同一数据根。不同名称的 profile 各自管理配置和插件，同名 profile 的修改会互相影响。
- 清理继承来的 `NODE_OPTIONS` / `NODE_PATH`，仅在子进程 PATH 前置随包 Node 目录。
- 插件安装固定 `--registry=<内网私服>` 并使用应用私有 npm 配置，避免用户全局 `.npmrc` 污染。
- **插件安装的 Node 是另一个进程**：`dsh plugin` 通过 `execa(options.command ?? 'pnpm', ...)` 另起 pnpm。直接跑 `node dsh/lib/bin.js plugin ...` 时 `options` 为空，会取 PATH 上的 pnpm → 用的是**用户的 Node**，破坏隔离。必须改为调用 `runCli({ packageManager: { command, args, env } })`（DSH 0.2.2-rc.5 官方注入点，注释明确"打包应用提供自己的运行时而非 PATH 可执行文件"）：`command` = 随包 `node.exe`，`args` = 随包 pnpm CLI，`env` 前置随包 PATH + 内网 registry + 私有 pnpm store。因此安装包物料还需**内置 pnpm**。
- `dsh web` 端口可配置、启动前探测占用；与用户自己起的 dsh 不共端口。

## 技术栈

- Electron + electron-vite + React + TypeScript
- electron-builder 产出安装包

## 开发

```bash
pnpm install       # 安装依赖（含 Electron 二进制）
pnpm dev           # 启动开发环境（GUI 热更新）
pnpm typecheck     # 类型检查
pnpm build         # 构建主进程/预加载/渲染进程到 out/
pnpm dist          # 构建打包工具自身的 Windows x64 免安装版
```

只需复制 `release/dsh-package-tool-<版本>-portable-x64.exe`，双击即可运行。启动时会解压到临时目录，无需安装 Node.js 或 Electron。制作离线安装包时仍需联网下载物料。

> 调试提示 1：若启动时报 `Cannot read properties of undefined (reading 'whenReady')`，通常是环境里设置了 `ELECTRON_RUN_AS_NODE=1`。启动前先清除该变量（Windows PowerShell：`$env:ELECTRON_RUN_AS_NODE=$null`；Git Bash：`unset ELECTRON_RUN_AS_NODE`）。
>
> 调试提示 2：若 dev 报 `EACCES: permission denied`（含 Vite 默认端口 5173），是 Windows 保留端口段占用（本机 5167–5266 被保留）。已在 `electron.vite.config.ts` 把 renderer 端口改为 `5300` 并绑定 `127.0.0.1`；换机器若仍冲突，用 `netsh interface ipv4 show excludedportrange protocol=tcp` 查保留段后换一个未被保留的端口。

## 目录结构

```
src/
  main/          主进程：IPC、流水线编排
    pack/        materials（取料）/ assemble（模板注入）/ builder（electron-builder）
  preload/       预加载桥：向渲染进程暴露 packApi
  shared/        主进程与渲染进程共享类型与常量
  renderer/      渲染进程：参数表单 + 进度面板（React）
templates/app/   生成的应用模板：鉴权门 + dsh web 预热 + 插件挂载入口
```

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

### P2 实现说明

- Windows EXE 在 Windows 本机构建。方德 DEB 可在 Linux 本机或 Windows 的 Docker Desktop 中构建。DSH 主包、Node.js、pnpm 从 npmmirror 下载，pnpm 需提供 `bin/pnpm.mjs`。Windows 使用 [Python 官方嵌入包](https://www.python.org/ftp/python/3.13.8/)，不含 pip 和第三方库。Linux 从 uv 发行清单获取对应的 python-build-standalone 并校验 SHA-256。
- DSH 主包、Node.js、pnpm、Python 全部下载完成后，并行解压 Python 和 Node.js，待 Node.js 就绪后解压 pnpm。下载节点按响应流的实际字节数更新，每 MB 按 1,000,000 字节计算。DSH 下载量只统计主包，生成安装包时由随包 Node.js 执行 npm 安装依赖。生成应用使用 Electron 44.11.5，支持 DSH 菜单所需的 CSS 锚点定位。

### Windows 制作方德 DEB

1. 启动 Docker Desktop 并使用本机 Linux 容器引擎，确保 docker.exe 在 PATH 中。
2. 在 Windows 打包工具选择「方德 安装包」，填写版本、鉴权、插件与输出目录，按正常流程开始打包。无需安装独立 WSL 发行版。
3. 首次构建会使用官方 node:24-bookworm 和 npm 镜像生成本地构建镜像。需要 Docker Hub、npmmirror 和 GitHub 网络访问。后续使用同一镜像及 dsh-package-linux-cache-v1 缓存卷。
4. 配置、模板和构建代码通过单次任务的只读目录传入，容器在 Linux 文件系统中组装和压缩。输出目录需允许 Docker Desktop 文件共享。dpkg-deb 校验 amd64 架构后才发布到所选 Windows 目录。

容器退出后自动移除。Windows EXE 和 Linux 本机打包不需要 Docker。构建失败可查打包工具用户数据目录的 pack.log。

### 方德 DEB 安装

- 安装后从应用菜单打开 **DeepSeek Harness**，或在终端运行 `deepseek-harness`。为兼容旧版升级，包管理器仍使用 `dsh-offline-app`。

- 使用系统安装器。解包前检查程序是否正在运行，配置时以发起安装的普通用户身份初始化 profile 并挂载插件。安装日志列出插件及执行结果，配置插件时需要能访问包源。
- 插件只写入该用户的 DSH_HOME。自定义目录时使用 `sudo --preserve-env=DSH_HOME,XDG_CONFIG_HOME dpkg -i ./安装包.deb`。图形安装器无法识别用户或挂载失败时，排除问题后以目标用户登录，运行 `sudo env DSH_INSTALL_USER="$(id -un)" dpkg --configure dsh-offline-app` 重试。
- 工作台使用与 Windows 相同的 40px 标题栏和主题同步，窗口控制按钮由 Electron 绘制。Ubuntu 24.04 用于验证安装和启动。

### Windows 安装与启动

- 安装器内嵌离线应用压缩包，安装时将其释放至 NSIS 临时目录再解压到选定路径。应用文件可离线解压。配置了插件时，安装器会列出目标并等待挂载完成，此时需能访问插件源。运行时仍需访问企业鉴权服务。

- 安装包文件名示例为 `dsh-1.2.3-pmx-win-x64.exe`。应用默认目录为 `%LOCALAPPDATA%\Programs\DeepSeek Harness`，点击“浏览”选择父目录时，自动追加一次 `DeepSeek Harness`。也可直接输入完整路径。最终目录须为空。每个路径有独立卸载项。可分别勾选桌面和开始菜单快捷方式，名称固定为 `DeepSeek Harness`，已有同名快捷方式会保留。
- 卸载器通过 Windows PowerShell 检查本目录的应用及随包 Node 进程，通知托盘应用退出。进程未退出时会停止卸载。清理阶段使用临时复制的 Node.js 按清单并发删除文件，再逐层清理空目录，保留新增文件和非空目录。仅 Node 缺失、复制失败或无法启动时使用 NSIS 逐项清理。
- 并行清理仅重试失败项，最多重试三次。仍有失败时保留卸载入口，可解除占用后重试。卸载详情显示已处理条数，耗时及失败记录见 `%TEMP%\dsh-uninstall-<安装路径哈希前八位>.log`。
- 与本机官方 Desktop 分开安装。请勿用旧版安装器覆盖新目录，也不要将个人文件保存在旧版安装目录内，旧卸载器仍可能递归清理目录。
- 主程序和卸载程序分别为 `DeepSeek Harness.exe` 和 `Uninstall DeepSeek Harness.exe`。图标取自本机 DeepSeek Harness，内网应用使用独立的 AppUserModelID。未配置证书时由 resedit 写入主程序图标和版本信息。自定义 NSIS 脚本生成的卸载器未单独签名。
- 打包工具使用独立 Node 子进程运行 electron-builder。主进程、鉴权配置、状态页和 `dsh/node_modules` 一起打入 `resources/app.asar`。原生模块、外部程序和配套依赖按 `src/main/pack/builder.ts` 的 `asarUnpack` 规则放在 `resources/app.asar.unpacked/dsh/node_modules`，具体数量随平台和 DSH 版本变化。afterPack 将运行时和 CLI 启动器移到 `resources/runtime`。不复制官方更新通道或签名。
- 默认配置路径为 `%USERPROFILE%\.dsh\profiles\<profile>`。初始化时优先使用已有 profile。目标目录不存在时，若旧版私有目录中有对应配置，复制该 profile 并保留原件，否则从 web 模板初始化自定义 profile。旧版私有凭据、会话和存储保留在 `%APPDATA%\dsh-offline\<profile>\dsh-home`，不自动合并到官方数据。企业登录 Cookie 和启动日志仍放在 `%APPDATA%\dsh-offline\<profile>`。
- 企业鉴权窗口与隐藏的工作台窗口使用独立会话，同时启动鉴权检查和本地预热。工作台使用本地服务提供的会话地址。鉴权返回 200 且工作台加载完成后才显示，401 打开登录页，网络异常和其他状态码提供重试。鉴权通过后，同一进程从托盘恢复直接显示工作台。通过托盘菜单“退出”关闭本地服务，下次启动重新鉴权。Windows 和方德均在安装时挂载插件，启动时不再安装。启动异常请检查 `startup.log`。

## 实施阶段

- [x] P1 GUI 骨架：表单 + 配置落盘 + 主进程占位进度
- [ ] P2 取料与组装：Windows x64 已从头取料、构建 NSIS 安装包并核对内嵌压缩包，已验证自选目录和多目录共存，目标机待验收
- [ ] P3 守卫层：鉴权门 + dsh web 预热 + 级联清理（写入生成的应用模板）
- [x] P4 Windows 插件挂载：安装时从内网私服 `dsh plugin add`
- [ ] P5 方德真机验证
- [ ] P6 双平台断网验收 + 签名分发

## P0 参数状态

| 参数 | 值 / 状态 |
| --- | --- |
| 目标 DSH 版本 | **0.2.2-rc.5**（核实 `engines.node >=24.9.0`） |
| 取料源 | **npmmirror 默认**：DSH 走 `registry.npmmirror.com`、Node 走 `npmmirror.com/mirrors/node/`，代码常量可改 |
| profile | **pmx** |
| 插件目标 | **dsh-mcp-connector**（测试用；需要私服时在目标后直接带 `--registry=<内网私服地址>`，不新增 UI 字段） |
| 登录页 / 鉴权接口 | `http://10.20.8.15:8080/login` / `http://10.20.8.15:8080/api/v1/auth/me`（用户已提供，按环境换地址需重新打包） |
| web 端口 | **默认 3080**（`127.0.0.1:3080`，来自 dsh-web-app 配置；代码常量 `DSH_WEB_PORT`，非 UI 字段） |
| 方德发行版基线 | 不指定具体发行版，按通用 **linux-x64.deb** 产出；真机适配留到 P5 |
