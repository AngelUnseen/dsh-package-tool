const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const nsi = fs.readFileSync(path.join(__dirname, '../templates/app/offline.nsi'), 'utf8')

test('安装器不展示用户数据保留说明', () => {
  assert.doesNotMatch(nsi, /用户数据保留/)
  assert.match(nsi, /正在升级到 \$\{VERSION\}。/)
})

test('唯一的已有安装按更新处理并跳过目录选择页', () => {
  // .onInit 枚举本应用的卸载注册项，唯一命中且 exe 存在时沿用原目录并标记为更新。
  assert.match(nsi, /EnumRegKey \$4 HKCU "\$3" \$0/)
  assert.match(nsi, /StrCmp \$5 "\$\{APP_GUID\}-" 0 enumLoop/)
  assert.match(nsi, /IfFileExists "\$5\\\$\{EXE\}" 0 enumLoop/)
  assert.match(nsi, /StrCmp \$2 1 detectFound/)
  assert.match(nsi, /detectFound:\s*\r?\n\s*;[^\r\n]*\r?\n\s*StrCpy \$INSTDIR \$1\s*\r?\n\s*StrCpy \$isUpdate 1/)
  // 目录选择页在更新时直接 Abort 跳过。
  assert.match(nsi, /Function ChooseFolder\s*\r?\n\s*\$\{If\} \$isUpdate == 1\s*\r?\n\s*Abort\s*\r?\n\s*\$\{EndIf\}/)
  assert.doesNotMatch(nsi, /更新已安装版本时直接选原目录即可/)
})

test('检测到多个安装目录时仍使用默认目录并显示目录选择页', () => {
  assert.match(nsi, /StrCmp \$2 1 detectFound\s*\r?\n\s*;[^\r\n]*\r?\n\s*StrCpy \$INSTDIR "\$LOCALAPPDATA\\Programs\\\$\{PRODUCT_NAME\}"/)
})

test('插件安装失败只告警，不弹窗阻塞安装流程', () => {
  const fn = nsi.match(/Function InstallPlugins[\s\S]*?FunctionEnd/)[0]
  assert.doesNotMatch(fn, /MessageBox/)
  assert.doesNotMatch(fn, /Abort/)
  assert.doesNotMatch(fn, /SetErrorLevel/)
  assert.match(fn, /ExecWait '"\$INSTDIR\\\$\{EXE\}" --install-plugins' \$0/)
  assert.match(fn, /警告：插件安装失败/)
})
