const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const postinst = fs.readFileSync(path.join(__dirname, '../templates/app/deb-postinstall.sh'), 'utf8')
  .replace(/\r\n/g, '\n')

test('方德 postinst 插件安装失败只告警，不返回非零退出码', () => {
  // 插件安装以 if 包裹，失败走告警分支；脚本只允许以 0 退出。
  assert.match(postinst, /if runuser -u "\$name" -- env/)
  assert.match(postinst, /警告：插件安装失败/)
  assert.doesNotMatch(postinst, /\n\s*exit 1\b/)
  assert.match(postinst, /\nexit 0\s*$/)
  // 无法确定用户时跳过插件安装并告警，同样不阻塞 dpkg 配置。
  assert.match(postinst, /无法确认插件所属用户[\s\S]*?\n\s*fi\n\s*exit 0\nfi/)
})
