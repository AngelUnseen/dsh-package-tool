const { spawn, execFileSync } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const fs = require('node:fs')
const { join, resolve } = require('node:path')
const { tmpdir } = require('node:os')
const { setTimeout: delay } = require('node:timers/promises')

const url = 'http://127.0.0.1:18080'
const win = process.platform === 'win32'
// A stuck postgres command must fail the step instead of hanging the job until
// the runner cancels it (a cancelled pwsh step enters its interactive debugger).
const exec = (file, args, options = {}) => execFileSync(file, args, { timeout: 120000, ...options })

function postgresBin() {
  if (!win) return '/usr/lib/postgresql/16/bin'
  const root = join(process.env.ProgramFiles, 'PostgreSQL')
  const version = fs.readdirSync(root).filter(v => /^\d+$/.test(v)).sort((a,b) => b-a)[0]
  if (!version) throw new Error('PostgreSQL not installed on runner')
  return join(root, version, 'bin')
}

async function withHub(test) {
  const target = resolve('out/dshhub/server/dshhub-app/target')
  const jars = fs.readdirSync(target).filter(name => /^dshhub-app-.*\.jar$/.test(name) && !/-(sources|javadoc|tests)\.jar$/.test(name))
  if (jars.length !== 1) throw new Error('Expected one executable dshhub jar')
  const pg = postgresBin()
  const dir = fs.mkdtempSync(join(tmpdir(), 'dshhub-ci-'))
  const db = join(dir, 'pg')
  const password = 'Ci9!' + randomBytes(18).toString('hex')
  const dbPassword = randomBytes(24).toString('hex')
  const user = 'desktopci'
  const children = []
  let pgStarted = false
  function launch(cmd, args, env = {}) {
    const child = spawn(cmd, args, { cwd: dir, env: { ...process.env, ...env }, stdio: 'inherit' })
    child.on('error', error => { child.failure = error })
    children.push(child)
  }
  try {
    const pw = join(dir, 'pg-password')
    fs.writeFileSync(pw, dbPassword, { mode: 0o600 })
    exec(join(pg, 'initdb'), ['-D', db, '-U', 'dshhub', '-E', 'UTF8', '--locale=C', '-A', 'scram-sha-256', '--pwfile', pw])
    fs.unlinkSync(pw)
    // CI clients use TCP only. The runner may not own Ubuntu's default socket directory.
    if (!win) fs.appendFileSync(join(db, 'postgresql.conf'), "\nunix_socket_directories = ''\n")
    const log = join(dir, 'postgres.log')
    try {
      exec(join(pg, 'pg_ctl'), ['-D', db, '-l', log, '-o', '-h 127.0.0.1 -p 15432', '-w', 'start'])
    } catch (error) {
      if (fs.existsSync(log)) console.error(fs.readFileSync(log, 'utf8'))
      throw error
    }
    pgStarted = true
    exec(join(pg, 'createdb'), ['-h','127.0.0.1','-p','15432','-U','dshhub','dshhub'],
      { env: { ...process.env, PGPASSWORD: dbPassword } })
    launch(process.env.REDIS_SERVER || 'redis-server', ['--bind', '127.0.0.1', '--port', '16379'])
    launch('java', ['-jar', join(target, jars[0]), '--spring.profiles.active=local',
      '--server.address=127.0.0.1', '--server.port=18080', '--dshhub.auth.mock.enabled=false',
      '--spring.jpa.show-sql=false', '--spring.data.redis.host=127.0.0.1', '--spring.data.redis.port=16379'], {
      SPRING_DATASOURCE_URL: 'jdbc:postgresql://127.0.0.1:15432/dshhub',
      SPRING_DATASOURCE_USERNAME: 'dshhub', SPRING_DATASOURCE_PASSWORD: dbPassword,
      STORAGE_BASE_PATH: join(dir, 'storage'), DSHHUB_PUBLIC_BASE_URL: url,
      DSHHUB_SECURITY_SCANNER_ENABLED: 'false', BOOTSTRAP_ADMIN_ENABLED: 'true',
      BOOTSTRAP_ADMIN_USER_ID: 'desktop-ci', BOOTSTRAP_ADMIN_USERNAME: user, BOOTSTRAP_ADMIN_PASSWORD: password
    })
    const deadline = Date.now() + 180000
    while (Date.now() < deadline) {
      for (const child of children) {
        if (child.failure) throw child.failure
        if (child.exitCode !== null) throw new Error('Backend dependency exited: ' + child.spawnfile)
      }
      const health = await fetch(url + '/actuator/health', { signal: AbortSignal.timeout(3000) }).catch(() => null)
      if (health?.ok && (await health.json()).status === 'UP') {
        const me = await fetch(url + '/api/v1/auth/me', { redirect: 'manual', signal: AbortSignal.timeout(5000) })
        if (me.status !== 401) throw new Error('Anonymous /me returned ' + me.status)
        return await test({ user, password, url })
      }
      await delay(1000)
    }
    throw new Error('dshhub health check timed out')
  } finally {
    for (const child of children.reverse()) {
      if (child.exitCode !== null || !child.pid) continue
      const stopped = new Promise(resolve => child.once('exit', resolve))
      child.kill()
      const timer = setTimeout(() => child.kill('SIGKILL'), 10000)
      await stopped
      clearTimeout(timer)
    }
    if (pgStarted) exec(join(pg, 'pg_ctl'), ['-D', db, '-m', 'fast', '-w', 'stop'])
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  }
}

module.exports = { withHub }
