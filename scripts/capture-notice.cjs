// 生成自动更新提示卡片的实际界面截图（浅色 / 深色），供验收使用。
// 使用本机 Chrome 加载真实 templates/app/update-notice.html，并置于模拟工作台右上角。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { pathToFileURL } = require('node:url')

const ROOT = path.join(__dirname, '..')
const NOTICE_FILE = path.join(ROOT, 'templates/app/update-notice.html')
const OUT_DIR = path.join(ROOT, 'output')
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const WIDTH = 1280
const HEIGHT = 820

function harnessHtml(noticeUrl) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  :root {
    color-scheme: light dark;
    --surface: oklch(100% 0 0);
    --surface-2: oklch(98.2% 0.008 250);
    --surface-3: oklch(95.5% 0.012 250);
    --ink: oklch(25% 0.025 255);
    --ink-2: oklch(44% 0.018 255);
    --ink-3: oklch(53% 0.014 255);
    --line: oklch(91% 0.010 250);
    --line-strong: oklch(84% 0.014 250);
    --brand: oklch(32% 0.035 255);
    --brand-soft: oklch(96.5% 0.025 256);
    --font: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "PingFang SC", system-ui, sans-serif;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --surface: #1b1b1c;
      --surface-2: #232324;
      --surface-3: #2b2b2d;
      --ink: #f9fafb;
      --ink-2: #d8dade;
      --ink-3: #adb1bb;
      --line: #35363a;
      --line-strong: #48494e;
      --brand: oklch(55% 0.090 255);
      --brand-soft: #393d45;
    }
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; font: 14px/1.5 var(--font); color: var(--ink); background: var(--surface); }
  .caption { height: 40px; display: flex; align-items: center; justify-content: space-between; padding: 0 16px; border-bottom: 1px solid var(--line); background: var(--surface); font-size: 12px; color: var(--ink-3); }
  .caption .dots { display: flex; gap: 8px; }
  .caption .dots i { width: 10px; height: 10px; border-radius: 50%; background: var(--line-strong); }
  .layout { display: flex; height: calc(100% - 40px); }
  aside { width: 260px; flex: none; border-right: 1px solid var(--line); padding: 18px 14px; background: var(--surface-2); }
  aside .new { display: block; width: 100%; height: 36px; border: 0; border-radius: 10px; background: var(--brand); color: #fff; font: inherit; font-size: 13px; }
  aside .item { margin-top: 12px; padding: 9px 10px; border-radius: 8px; font-size: 13px; color: var(--ink-2); }
  aside .item.active { background: var(--surface-3); color: var(--ink); }
  main { flex: 1; display: flex; flex-direction: column; min-width: 0; }
  header { height: 64px; display: flex; align-items: center; gap: 12px; padding: 0 28px; border-bottom: 1px solid var(--line); }
  .mark { width: 36px; height: 36px; border-radius: 11px; background: linear-gradient(155deg, var(--brand), var(--brand-hover)); }
  header h1 { margin: 0; font-size: 16px; font-weight: 650; }
  header .pill { margin-left: auto; padding: 5px 12px; border-radius: 7px; background: var(--brand-soft); color: var(--brand); font-size: 12px; }
  .content { flex: 1; padding: 32px 28px; }
  .msg { max-width: 660px; margin-bottom: 20px; padding: 12px 16px; border-radius: 14px; background: var(--surface-2); border: 1px solid var(--line); color: var(--ink-2); }
  .msg.me { margin-left: auto; background: var(--brand-soft); border-color: transparent; color: var(--ink); }
  .composer { margin: 0 28px 24px; min-height: 68px; border: 1px solid var(--line-strong); border-radius: 14px; padding: 14px 16px; color: var(--ink-3); font-size: 13px; }
  /* 与 main.js layoutNotice 完全一致：右上角，距右 16px、标题栏下方 16px，320x132 */
  iframe { position: fixed; top: 56px; right: 16px; width: 320px; height: 132px; border: 0; background: transparent; }
</style>
</head>
<body>
  <div class="caption"><span>DeepSeek Harness</span><span class="dots"><i></i><i></i><i></i></span></div>
  <div class="layout">
    <aside>
      <span class="new">+ 新建会话</span>
      <div class="item active">接口联调与发布准备</div>
      <div class="item">安装包缓存策略梳理</div>
      <div class="item">方德桌面兼容性回归</div>
    </aside>
    <main>
      <header><div class="mark"></div><h1>接口联调与发布准备</h1><span class="pill">pmx</span></header>
      <div class="content">
        <div class="msg">请帮我核对一下内网更新接口的字段与校验规则。</div>
        <div class="msg me">已确认：hasUpdate 为 true 时返回版本号、下载地址、SHA-256 与包大小。</div>
        <div class="msg">收到，接下来把新版本提示接入工作台右上角。</div>
      </div>
      <div class="composer">向 DeepSeek Harness 发送消息…</div>
    </main>
  </div>
  <iframe src="${noticeUrl}" title="发现新版本"></iframe>
</body>
</html>`
}

async function waitFor(file, timeout = 15000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8')
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error('等待 Chrome 调试端口超时')
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('未找到 Chrome：' + CHROME)
  fs.mkdirSync(OUT_DIR, { recursive: true })
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-notice-shot-'))
  const harness = path.join(profile, 'preview.html')
  const noticeUrl = pathToFileURL(NOTICE_FILE).href + '?version=1.2.4'
  fs.writeFileSync(harness, harnessHtml(noticeUrl), 'utf8')

  const chrome = spawn(CHROME, [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--hide-scrollbars', '--allow-file-access-from-files', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, `--window-size=${WIDTH},${HEIGHT}`,
    '--force-device-scale-factor=1', 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe'] })

  try {
    const port = Number((await waitFor(path.join(profile, 'DevToolsActivePort'))).split('\n')[0])
    const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
    const page = targets.find(item => item.type === 'page')
    if (!page) throw new Error('未找到 Chrome 页面目标')
    const ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    let seq = 0
    const pending = new Map()
    ws.addEventListener('message', event => {
      const msg = JSON.parse(event.data)
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      }
    })
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })

    await send('Page.enable')
    await send('Emulation.setDeviceMetricsOverride', {
      width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false
    })
    const waitLoad = () => new Promise(resolve => {
      const listener = event => {
        if (JSON.parse(event.data).method === 'Page.loadEventFired') {
          ws.removeEventListener('message', listener)
          resolve()
        }
      }
      ws.addEventListener('message', listener)
    })
    for (const theme of ['light', 'dark']) {
      await send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: theme }]
      })
      const waiting = waitLoad()
      await send('Page.navigate', { url: pathToFileURL(harness).href })
      await waiting
      await new Promise(resolve => setTimeout(resolve, 250))
      const { data } = await send('Page.captureScreenshot', { format: 'png', fromSurface: true })
      const out = path.join(OUT_DIR, `update-notice-${theme}.png`)
      fs.writeFileSync(out, Buffer.from(data, 'base64'))
      console.log('已生成', out)
    }
    ws.close()
  } finally {
    const exited = new Promise(resolve => chrome.once('exit', resolve))
    chrome.kill()
    await exited
    for (let i = 0; i < 10; i++) {
      try {
        fs.rmSync(profile, { recursive: true, force: true })
        break
      } catch {
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    }
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
