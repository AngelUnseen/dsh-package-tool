const fs = require('node:fs')
const path = require('node:path')
const pkg = require('../package.json')

// electron-builder is also used at runtime. Keep its dependency tree separate
// from the manifest validated by the outer electron-builder invocation.
const stage = path.resolve('out/portable')
fs.rmSync(stage, { recursive: true, force: true })
fs.mkdirSync(stage)
const { name, version, main, description } = pkg
fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ name, version, main, description }))

const copies = new Map()
function include(name, parent, dest, optional = false) {
  const paths = require('node:module').createRequire(path.join(parent, 'package.json')).resolve.paths('package-search')
  const dir = paths.map(p => path.join(p, name)).find(p => fs.existsSync(path.join(p, 'package.json')))
  if (!dir && optional) return
  if (!dir) throw new Error('Missing dependency ' + name + ' in ' + parent)
  const real = fs.realpathSync(dir)
  let target = path.join(stage, 'node_modules', name)
  if (copies.get(target) === real) return
  if (copies.has(target)) target = path.join(dest, 'node_modules', name)
  copies.set(target, real)
  fs.cpSync(real, target, {
    recursive: true,
    filter: file => path.basename(file) !== 'node_modules'
  })
  const meta = require(path.join(real, 'package.json'))
  for (const dep of Object.keys({ ...meta.dependencies, ...meta.optionalDependencies })) {
    include(dep, real, target, !!meta.optionalDependencies?.[dep])
  }
}
for (const name of ['electron-builder', 'resedit']) include(name, process.cwd(), stage)
