const { ipcRenderer, contextBridge } = require('electron')

// 暴露原生形状的 dshDesktop 快捷键桥，让工作台的 shortcuts 服务走 desktop 分支：
// get/edit/recording/subscribe 与主进程真实偏好存储对接，keyboard.subscribe 收菜单命令，
// keyboard.closeWindow 走命令级关窗。revision 由主进程掌控，菜单命令带上它即可命中。
// 物理按键不由此桥转发（见 packs/shortcuts.ts 的 native patch），Web 分支自行 dispatch。
const BRIDGE = {
  shortcutsGet: 'dsh-desktop:shortcuts-get',
  shortcutsEdit: 'dsh-desktop:shortcuts-edit',
  shortcutsRecording: 'dsh-desktop:shortcuts-recording',
  shortcutsCloseWindow: 'dsh-desktop:shortcuts-close-window',
  shortcutsSubscribe: 'dsh-desktop:shortcuts-subscribe',
  shortcutsChanged: 'dsh-desktop:shortcuts-changed',
  shortcutsInput: 'dsh-desktop:shortcuts-input'
}
contextBridge.exposeInMainWorld('dshDesktop', {
  protocolVersion: 1,
  keyboard: {
    subscribe: listener => {
      const handle = (_event, input) => listener(input)
      ipcRenderer.on(BRIDGE.shortcutsInput, handle)
      return () => ipcRenderer.off(BRIDGE.shortcutsInput, handle)
    },
    closeWindow: revision => ipcRenderer.invoke(BRIDGE.shortcutsCloseWindow, revision)
  },
  shortcuts: {
    get: definitions => ipcRenderer.invoke(BRIDGE.shortcutsGet, definitions),
    edit: (edit, revision) => ipcRenderer.invoke(BRIDGE.shortcutsEdit, edit, revision),
    recording: active => ipcRenderer.invoke(BRIDGE.shortcutsRecording, active),
    subscribe: listener => {
      // 向主进程注册本窗口的转发器（按 sender 去重），再监听 changed 推送。
      // 取消只解绑本地监听器；主进程转发器随窗口生命周期存在，窗口关闭时清理。
      ipcRenderer.send(BRIDGE.shortcutsSubscribe)
      const handle = (_event, snapshot) => listener(snapshot)
      ipcRenderer.on(BRIDGE.shortcutsChanged, handle)
      return () => ipcRenderer.removeListener(BRIDGE.shortcutsChanged, handle)
    }
  }
})

// 在工作台首次计算侧栏布局前启用其内置的 桌面拖拽区和按钮留白。
function mark(root) {
  root.dataset.platform = process.platform
  root.dataset.windowsTitlebar = ''
  root.style.setProperty('--dsh-windows-titlebar-height', '40px')
}
if (document.documentElement) mark(document.documentElement)
else {
  const observer = new MutationObserver(() => {
    if (!document.documentElement) return
    observer.disconnect()
    mark(document.documentElement)
  })
  observer.observe(document, { childList: true })
}

ipcRenderer.on('caption:fullscreen', (_, full) => {
  const root = document.documentElement
  root.toggleAttribute('data-fullscreen', full)
  root.style.setProperty('--dsh-windows-titlebar-height', full ? '0px' : '40px')
})

window.addEventListener('DOMContentLoaded', () => {
  const root = document.documentElement
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;left:var(--dsh-windows-menu-start,48px);top:0;z-index:1100;-webkit-app-region:no-drag'
  const shadow = host.attachShadow({ mode: 'closed' })
  shadow.innerHTML = `
    <style>
      [role=menubar] { display:flex; align-items:center; height:40px; gap:2px;
        background:var(--dsw-specific-sidebar-fill); color:var(--dsw-alias-label-primary) }
      :host-context([data-fullscreen]) [role=menubar] { display:none }
      button { font:14px var(--dsw-font-family,system-ui); color:var(--dsw-alias-label-secondary,inherit);
        border:none; border-radius:6px; padding:0 10px; height:28px; background:transparent; cursor:default }
      button:hover,button[aria-expanded=true] { background:var(--dsw-alias-interactive-bg-hover,#8882); color:inherit }
      button:focus-visible { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:-2px }
      :host-context(html[data-input-modality='pointer']) button:focus-visible { outline-color:transparent }
    </style>
    <div role="menubar" aria-label="应用菜单"><button role="menuitem">应用</button><button role="menuitem">编辑</button></div>`
  const nav = shadow.querySelector('[role=menubar]')
  const buttons = [...nav.children]
  // 弹原生菜单会让渲染窗口失焦，编辑器里的光标/选区随之丢失。
  // 原生 desktop 在 focusout 捕获阶段记住输入框与选区，关闭菜单后恢复，
  // 这样主进程发出的真实按键才落在用户原来编辑的位置。
  let restoreEditor = () => {}
  const rememberEditor = event => {
    const target = event.composedPath()[0]
    if (!(target instanceof HTMLElement) || target === host || shadow.contains(target)) return
    if (!(target instanceof HTMLInputElement) && !(target instanceof HTMLTextAreaElement) &&
        !target.matches('[contenteditable="true"]')) return
    const selection = document.getSelection()
    const ranges = selection === null ? [] : Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i).cloneRange())
    const input = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement ? target : undefined
    const start = input?.selectionStart
    const end = input?.selectionEnd
    const direction = input?.selectionDirection
    restoreEditor = () => {
      if (!target.isConnected) return
      target.focus({ preventScroll: true })
      if (input !== undefined && start != null && end != null) input.setSelectionRange(start, end, direction ?? undefined)
      else if (selection !== null && ranges.length > 0) {
        selection.removeAllRanges()
        for (const range of ranges) selection.addRange(range)
      }
    }
  }
  document.addEventListener('focusout', rememberEditor, true)
  buttons.forEach((button, i) => {
    button.type = 'button'
    button.setAttribute('aria-haspopup', 'menu')
    button.setAttribute('aria-expanded', 'false')
    button.tabIndex = i === 0 ? 0 : -1
    button.addEventListener('pointerdown', e => e.preventDefault())
    button.onmousedown = e => e.preventDefault()
    button.onkeydown = e => {
      if (e.key === 'ArrowDown') button.click()
      if (['ArrowLeft', 'ArrowRight'].includes(e.key)) {
        const next = buttons[1 - i]
        button.tabIndex = -1
        next.tabIndex = 0
        next.focus()
      }
    }
    button.onclick = async () => {
      if (button.getAttribute('aria-expanded') === 'true') return
      if (document.activeElement === host) restoreEditor()
      const box = button.getBoundingClientRect()
      button.setAttribute('aria-expanded', 'true')
      try {
        await ipcRenderer.invoke('caption:menu', i ? 'edit' : 'app', box.left, box.bottom)
      } finally {
        button.setAttribute('aria-expanded', 'false')
      }
    }
  })
  document.body.append(host)

  // 将 CSS 主题色转换为 Electron 支持的十六进制颜色，包括现代 CSS 色彩空间。
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 1
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  function hex(value) {
    ctx.clearRect(0, 0, 1, 1)
    ctx.fillStyle = value
    ctx.fillRect(0, 0, 1, 1)
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data
    return a ? '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('') : null
  }
  // 按 WCAG 相对亮度判断标题栏底色深浅，与工作台自定义主题配色保持一致。
  function isDark(value) {
    if (!value) return null
    const linear = n => {
      const c = n / 255
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    }
    const r = linear(parseInt(value.slice(1, 3), 16))
    const g = linear(parseInt(value.slice(3, 5), 16))
    const b = linear(parseInt(value.slice(5, 7), 16))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.5
  }
  const system = matchMedia('(prefers-color-scheme: dark)')
  let frame
  function refresh() {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => {
      const style = getComputedStyle(nav)
      const fill = hex(style.backgroundColor)
      // 工作台换肤只改 CSS 变量，不会改变 prefers-color-scheme；
      // 由实际底色判定深浅并同步给主进程，驱动关于、检查更新等原生窗口换肤。
      const dark = isDark(fill) ?? system.matches
      ipcRenderer.send('caption:palette', fill || (dark ? '#1b1b1c' : '#f9fafb'),
        (fill && hex(style.color)) || (dark ? '#f9fafb' : '#0f1115'))
      ipcRenderer.send('theme:sync', dark)
    })
  }
  const changes = new MutationObserver(refresh)
  changes.observe(root, { attributes: true })
  changes.observe(document.body, { attributes: true })
  changes.observe(document.head, { childList: true, subtree: true, characterData: true })
  system.addEventListener('change', refresh)
  window.addEventListener('load', refresh)
  refresh()
})
