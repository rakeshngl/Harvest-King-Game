import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from 'node:net'
import { COOKIE, SEAT_COOKIE, SEAT_HEADER } from '../server/visitor.js'

const VISITOR_SECRET = 'restart-test-secret'
const dataDir = mkdtempSync(join(tmpdir(), 'hk-restart-'))
const children = new Set()

after(() => {
  children.forEach((child) => {
    if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL')
  })
})

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close((err) => (err ? reject(err) : resolve(port)))
    })
    s.on('error', reject)
  })
}

function startServer(port) {
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      DRAIN_MS: '3',
      TURN_MS: '90',
      TRUST_PROXY: '0',
      VISITOR_SECRET,
      USER_LLM_API_KEY: '',
      USER_LLM_BASE_URL: '',
      USER_LLM_MODEL: ''
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let log = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => { log += chunk })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => { log += chunk })
  children.add(child)
  return { child, read: () => log }
}

async function waitHealth(port, read) {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`)
      if (res.ok) return
    } catch { /* not up */ }
    await delay(50)
  }
  throw new Error('server did not become healthy\n' + read())
}

async function api(port, method, path, body, cookie) {
  const headers = {}
  if (body) headers['Content-Type'] = 'application/json'
  if (cookie) headers.Cookie = cookie
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  })
  const json = await res.json()
  const cookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : [])
  return { status: res.status, json, cookies }
}

function cookiePair(setCookies, name) {
  const row = (setCookies || []).find((c) => String(c).startsWith(name + '='))
  return row ? String(row).split(';')[0] : ''
}

async function waitExit(child) {
  if (child.exitCode != null || child.signalCode != null) return
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 6000)
    child.once('exit', () => {
      clearTimeout(t)
      resolve()
    })
  })
}

test('a restarted server resumes seats from hk-seat hashes on disk', async () => {
  const port = await freePort()
  const first = startServer(port)
  await waitHealth(port, first.read)

  const created = await api(port, 'POST', '/api/create', { name: 'A' })
  assert.equal(created.status, 200)
  const code = created.json.code
  const hostTok = created.json.token
  const seatCookie = cookiePair(created.cookies, SEAT_COOKIE)
  assert.ok(seatCookie.startsWith(SEAT_COOKIE + '='))

  const joined = await api(port, 'POST', '/api/join', { code, name: 'B' })
  assert.equal(joined.status, 200)
  const guestTok = joined.json.token
  assert.ok(guestTok && guestTok !== hostTok)
  const visitorCookie = cookiePair(joined.cookies, COOKIE)
  assert.ok(visitorCookie)

  await api(port, 'POST', '/api/cpu', { code, token: hostTok })
  await delay(400)

  const saved = JSON.parse(readFileSync(join(dataDir, 'rooms.json'), 'utf8'))
  const stored = saved.rooms.find((r) => r.code === code)
  assert.ok(stored)
  const humans = stored.players.filter((p) => !p.cpu)
  assert.equal(humans.length, 2)
  humans.forEach((p) => {
    assert.equal(p.token, undefined)
    assert.match(p.tokenHash, /^[0-9a-f]{64}$/)
    assert.notEqual(p.tokenHash, hostTok)
    assert.notEqual(p.tokenHash, guestTok)
  })
  assert.equal(JSON.stringify(saved).includes(hostTok), false)
  assert.equal(JSON.stringify(saved).includes(guestTok), false)

  first.child.kill('SIGTERM')
  await waitExit(first.child)

  const second = startServer(port)
  await waitHealth(port, second.read)

  const hostResume = await api(port, 'GET', `/api/session?code=${code}`, null, seatCookie)
  assert.equal(hostResume.status, 200)
  assert.equal(hostResume.json.code, code)
  assert.equal(hostResume.json.you, 0)

  const guestResume = await api(port, 'POST', '/api/join', { code, token: guestTok }, visitorCookie)
  assert.equal(guestResume.status, 200)
  assert.equal(guestResume.json.resumed, true)
  assert.equal(guestResume.json.you, 1)
  assert.equal(guestResume.json.token, guestTok)

  const badHeader = await fetch(`http://127.0.0.1:${port}/api/session?code=${code}`, {
    headers: { [SEAT_HEADER]: 'f'.repeat(32) }
  })
  assert.equal(badHeader.status, 404)

  second.child.kill('SIGTERM')
  await waitExit(second.child)
})
