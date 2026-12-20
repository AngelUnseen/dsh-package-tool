const { ipcRenderer } = require('electron')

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
      nav { display:flex; align-items:center; height:40px; gap:2px;
        background:var(--dsw-specific-sidebar-fill); color:var(--dsw-alias-label-primary) }
      :host-context([data-fullscreen]) nav { display:none }
      button { font:14px var(--dsw-font-family,system-ui); color:var(--dsw-alias-label-secondary,inherit);
        border:none; border-radius:6px; padding:0 10px; height:28px; background:transparent }
      button:hover,button[aria-expanded=true] { background:var(--dsw-alias-interactive-bg-hover,#8882); color:inherit }
    </style>
    <nav><button>应用</button><button>编辑</button></nav>`
  const nav = shadow.querySelector('nav')
  const buttons = [...nav.children]
  buttons.forEach((button, i) => {
    button.setAttribute('aria-haspopup', 'menu')
    button.setAttribute('aria-expanded', 'false')
    button.onmousedown = e => e.preventDefault()
    button.onkeydown = e => {
      if (e.key === 'ArrowDown') button.click()
      if (['ArrowLeft', 'ArrowRight'].includes(e.key)) buttons[1 - i].focus()
    }
    button.onclick = async () => {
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
  const system = matchMedia('(prefers-color-scheme: dark)')
  let frame
  function refresh() {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => {
      const style = getComputedStyle(nav)
      const fill = hex(style.backgroundColor)
      const dark = system.matches
      ipcRenderer.send('caption:palette', fill || (dark ? '#1b1b1c' : '#f9fafb'),
        (fill && hex(style.color)) || (dark ? '#f9fafb' : '#0f1115'))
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
