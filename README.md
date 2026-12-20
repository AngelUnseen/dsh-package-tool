# dsh-package-tool

内网离线 dsh 桌面应用的**可视化打包工具**。在有外网的开发机上填参数、点按钮，产出可在完全离线的内网环境安装的 dsh 应用安装包。

产物是什么、为什么这么设计，见设计说明（同仓库 docs，后续补充）。本 README 只讲开发。

## 背景速览

- 打包对象：DSH 本体。`dsh web` 在本机起服务，浏览器加载网页。
- 打包工具本身跑在有网开发机；产出的安装包跑在内网 Win10 / 方德 x86_64。
- 安装后的应用：启动时并行预热 `dsh web` 子进程 + 请求内网鉴权接口；未登录显示企业登录页，通过后直接导航 `localhost:端口`；关闭时级联终止子进程。

## 运行时隔离约定（生成的应用）

员工机可能已装任意版本 Node.js 或 DSH，生成的应用必须与之互不干扰：

- 首次启动按版本解压到应用私有目录，设置子进程的 `DSH_PRIMARY_RUNTIME` 指向 `primary-runtime/`。该目录包含 `runtime.json` 和 `dependencies/{node,pnpm,python}`。通过绝对路径调用随包 Node，不改系统 PATH。
- 子进程设 `DSH_HOME` 指向应用私有目录，使 profile / 凭据 / 插件与用户自己的 `~/.dsh` 隔离。已核实 DSH 0.2.2-rc.5 支持该变量，且它是 bootstrap-only（只能从继承环境传入，`.env` 无法覆盖）。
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
pnpm dist          # 构建并打出打包工具自身的安装包
```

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
| dsh 版本 | 同时用于应用版本、安装包版本及文件名 |
| 内网登录页地址 | 未登录时窗口加载的页面 |
| 内网鉴权接口地址 | 启动时请求，200 放行 / 401 跳登录 |
| Node.js 版本 | 默认 24.9.0 |
| pnpm 版本 | 默认 11.28.5，由随包 Node.js 执行 |
| Python 版本 | 默认 3.13.8 |
| 插件安装目标 | `dsh plugin --profile <p> add` 的安装目标列表 |
| profile | `dsh --profile` 使用的环境名 |
| 包类型 | Windows exe（x64）/ 方德 linux-x64.deb（electron-builder `linux` + `target: deb` + `arch: x64`） |

### P2 实现说明

- 在目标系统上构建 x64 包。DSH 主包、Node.js、pnpm 从 npmmirror 下载，pnpm 需提供 `bin/pnpm.mjs`。Windows 使用 [Python 官方嵌入包](https://www.python.org/ftp/python/3.13.8/)，不含 pip 和第三方库。Linux 从 uv 发行清单获取对应的 python-build-standalone 并校验 SHA-256。
- 下载节点按响应流的实际字节数更新，每 MB 按 1,000,000 字节计算。等待时仅显示节点名，下载时实时显示已下载量和总量。总量未知时显示“125MB / —”，完成后按实际大小显示“300MB / 300MB”。DSH 下载量只统计主包，生成安装包时由 npm 安装依赖，详情见运行日志。
- 物料以单个压缩包随安装包分发，生成的应用首次启动时解压到应用私有目录；避免安装器逐文件复制大量 EXE。
- 生成应用模板在 `templates/app/`：先显示加载页 → 解压 → 显示企业登录页 → 并行预热本机 `dsh web`（`127.0.0.1:3080`）→ 登录通过直接导航；`DSH_HOME` 隔离、退出级联终止子进程、插件安装通过 `runCli({ packageManager })` 注入随包运行时。
- 打包工具自身使用普通文件目录，便于独立的 Node 子进程加载构建依赖。子进程关闭 Electron 的 ASAR 虚拟文件系统，生成的应用仍使用 ASAR。生成应用的构建配置统一放在 `src/main/pack/builder.ts`。electron-builder 24.13.3 通过 `extraResources` 复制 `app-config.json` 和 `plugin-launcher.js`。大物料在 `afterPack` 中硬链接到 `resources/`，跨卷等不支持硬链接的情况使用流式写入。这样可以避开本机反复报 EBUSY 的 `copyfile` 路径。构建期间不要修改物料。
- 只导出目标安装包，忽略 `.blockmap`。先写输出目录下的临时文件，再重命名。未设置 `WIN_CSC_LINK` 或 `CSC_LINK` 时跳过 Windows 主程序签名和资源编辑，避免 winCodeSign 解压符号链接需要额外权限。此时主程序保留 Electron 默认图标和版本资源。

## 实施阶段

- [x] P1 GUI 骨架：表单 + 配置落盘 + 主进程占位进度
- [ ] P2 取料与组装：Windows x64 已从头取料、构建 NSIS 安装包并核对内嵌压缩包，已用旧配置从 GUI 点击打包验证产出，目标机安装待验收
- [ ] P3 守卫层：鉴权门 + dsh web 预热 + 级联清理（写入生成的应用模板）
- [ ] P4 插件挂载：安装后从内网私服 `dsh plugin add`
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
