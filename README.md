# dsh-package-tool

内网离线 dsh 桌面应用的**可视化打包工具**。在有外网的开发机上填参数、点按钮，产出可在完全离线的内网环境安装的 dsh 应用安装包。

产物是什么、为什么这么设计，见设计说明（同仓库 docs，后续补充）。本 README 只讲开发。

## 背景速览

- 打包对象：DSH 本体。`dsh web` 在本机起服务，浏览器加载网页。
- 打包工具本身跑在有网开发机；产出的安装包跑在内网 Win10 / 方德 x86_64。
- 安装后的应用：启动时并行预热 `dsh web` 子进程 + 请求内网鉴权接口；未登录显示企业登录页，通过后直接导航 `localhost:端口`；关闭时级联终止子进程。

## 运行时隔离约定（生成的应用）

员工机可能已装任意版本 Node.js 或 DSH，生成的应用必须与之互不干扰：

- 随包 Node 用**绝对路径**调用（`<安装目录>/runtime/node.exe <安装目录>/dsh/lib/bin.js web`），不依赖 PATH 中的 `node` / `dsh`，不改系统 PATH、不注册全局包。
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
  main/       主进程：IPC、取料、组装、调用 electron-builder
  preload/    预加载桥：向渲染进程暴露 packApi
  shared/     主进程与渲染进程共享类型
  renderer/   渲染进程：参数表单 + 进度面板（React）
```

## 七项打包参数

| 参数 | 说明 |
| --- | --- |
| dsh 版本 | 要打包的 DSH 发行版本 |
| 内网登录页地址 | 未登录时窗口加载的页面 |
| 内网鉴权接口地址 | 启动时请求，200 放行 / 401 跳登录 |
| nodejs 包 | 随包固化的 npm 依赖 |
| 插件安装目标 | `dsh plugin --profile <p> add` 的安装目标列表 |
| profile | `dsh --profile` 使用的环境名 |
| 包类型 | Windows exe（x64）/ 方德 linux-x64.deb（electron-builder `linux` + `target: deb` + `arch: x64`） |

## 实施阶段

- [x] P1 GUI 骨架：表单 + 配置落盘 + 主进程占位进度
- [ ] P2 取料与组装：联网拉 DSH/Node/依赖，按包类型产出安装包
- [ ] P3 守卫层：鉴权门 + dsh web 预热 + 级联清理（写入生成的应用模板）
- [ ] P4 插件挂载：安装后从内网私服 `dsh plugin add`
- [ ] P5 方德真机验证
- [ ] P6 双平台断网验收 + 签名分发

## P0 参数状态

| 参数 | 值 / 状态 |
| --- | --- |
| 目标 DSH 版本 | **0.2.2-rc.5**（已冻结；核实其 `engines.node >=24.9.0`，与我们的 Node 下限一致） |
| 取料源 | **npmmirror 默认**：DSH 走 `registry.npmmirror.com`、Node 走 `npmmirror.com/mirrors/node/`，代码常量可改（已冻结） |
| profile 名 / 插件目标清单 / 登录页与鉴权接口 URL / 内网私服地址 / web 端口 / 方德发行版基线 | 待用户提供；变更会触发 P2–P5 返工 |
