# dsh-package-tool

内网离线 dsh 桌面应用的可视化打包工具。在有外网的开发机上填参数、点按钮，产出可在完全离线的内网环境安装的 dsh 应用安装包。

## 解决什么问题

把「下载 DSH 与运行时物料 → 组装离线应用 → 生成 Windows/方德安装包」这条原本繁琐易错的流程，做成一个图形化工具：

- 只需要在有网开发机操作，产物是可直接拷进内网安装的离线包。
- 生成的应用自带 Node.js / pnpm / Python 运行时，不依赖目标机器环境。
- 应用启动时并行预热 `dsh web` 子进程并做企业鉴权，未登录显示登录页，通过后进入工作台；关闭窗口驻留托盘，退出时终止子进程。
- 支持 Windows x64 与方德 linux-x64.deb 两种产物。

## 技术栈

- Electron 30 + electron-vite + React 18 + TypeScript 5.7
- electron-builder 生成安装包；resedit 写 Windows 图标与版本信息
- Node.js 24.21.0（生成应用内置，主进程以 Electron Node 模式读取 ASAR）
- pnpm 11.28.5（随包携带，由随包 Node 执行）
- Python 3.12.14（python-build-standalone 完整发行版，预装 13 个库，随包携带）

以上运行时版本由 dsh 版本决定，在 `src/shared/releases.ts` 统一登记，UI 只读联动。

## 前置依赖

- Node.js ≥ 24.9.0、pnpm（开发机）
- 制作方德 DEB 时，二选一：Linux 本机，或 Windows 上启用 Linux 容器的 Docker Desktop（需访问 Docker Hub、npmmirror、GitHub）
- 首次打包物料需联网；下载源默认走 npmmirror，可在 `src/shared/constants.ts` 改
- 调试提示：启动报 `Cannot read properties of undefined (reading 'whenReady')` 是环境设了 `ELECTRON_RUN_AS_NODE=1`，先清除（PowerShell `$env:ELECTRON_RUN_AS_NODE=$null`，Git Bash `unset ELECTRON_RUN_AS_NODE`）

## 开发命令

```bash
pnpm install       # 安装依赖（含 Electron 二进制）
pnpm dev           # 启动开发环境（GUI 热更新）
pnpm typecheck     # 类型检查
pnpm build         # 构建主进程/预加载/渲染进程到 out/
pnpm dist          # 构建打包工具自身的 Windows x64 免安装版
```

`pnpm dist` 产物在 `release/dsh-package-tool-<版本>-portable-x64.exe`，双击即可运行，无需安装 Node.js 或 Electron。单元测试用 `node --test tests/*.test.cjs`。

## 目录结构

```
src/
  main/          主进程：IPC、流水线编排
    pack/        取料(materials)/组装(assemble)/构建(builder)/缓存(cache)/Docker
                 及快捷键适配(shortcuts.ts)
  preload/       预加载桥：向渲染进程暴露 packApi
  shared/        主进程与渲染进程共享的类型、常量
  renderer/      渲染进程：参数表单、进度面板、缓存管理、更新日志（React）
templates/app/   生成的应用模板：鉴权门 + dsh web 预热 + 插件挂载 + 窗口栏 + 快捷键持久化
scripts/         打包工具自身的构建与测试脚本
tests/           单元测试（node:test）
```

打包缓存、参数与两大平台的打包、安装细节，见 [运维文档.md](运维文档.md)。
