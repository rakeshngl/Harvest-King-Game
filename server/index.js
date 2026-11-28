import http from 'node:http'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  createGame, applyMove, rollDice, buyFarm, leaseFarm, buyInfra, prepareLand,
  seedLand, irrigate, insure, harvest, tendCrop, sellToFci, takeLoan, repayLoan,
  declineAction, nextTurn, skipTurn, unmortgage, openFarmWork, actingSeat,
  raiseLot, giveUpRaise, mortgageFarm, chooseLabour,
  bidAuction, passAuction, offerTrade, acceptTrade, rejectTrade, finalStandings,
  presetById, LOG_CAP
} from '../src/engine.js'
import {
  blankProfile, normalizeProfile, applyMatch, publicProfile as buildPublicProfile
} from '../src/profile.js'
import { LOAN_STEP, DEFAULT_PRESET } from '../src/data.js'
import { dailyCode } from '../src/rng.js'
import { PERSONAS, CPU_NAMES, chooseAction } from '../src/ai.js'
import { COOKIE as VISITOR_COOKIE, SEAT_COOKIE, SEAT_HEADER, mintId, pack, unpack, parseCookies } from './visitor.js'
import { polishGazette, llmConfigured } from './gazette-llm.js'

const PORT = Number(process.env.PORT) || 3001
const rooms = new Map()
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const ONLINE_MS = 25000
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(process.cwd(), 'data')
const STATS_FILE = path.join(DATA_DIR, 'stats.json')
const ROOMS_FILE = path.join(DATA_DIR, 'rooms.json')
const PROFILES_FILE = path.join(DATA_DIR, 'profiles.json')
const KEEP_OVER_MS = 24 * 60 * 60 * 1000
const KEEP_WAIT_MS = 6 * 60 * 60 * 1000
const KEEP_IDLE_MS = 48 * 60 * 60 * 1000
const HOST_AWAY_MS = 45000
const TURN_MS = Math.max(20, Number(process.env.TURN_MS) || 90) * 1000
const CPU_MS = 700
const CPU_ROLL_MS = 1800
const CREATE_LIMIT = 8
const JOIN_LIMIT = 20
const GAZETTE_LIMIT = 30
const RATE_WINDOW_MS = 10 * 60 * 1000
const DRAIN_MS = Math.max(3, Number(process.env.DRAIN_MS) || 25) * 1000
const PROFILE_CAP = 5000
const MAX_BODY = 64 * 1024
const TRUST_PROXY = process.env.TRUST_PROXY !== '0' && process.env.TRUST_PROXY !== 'false'
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*'
const SECRET_FILE = path.join(DATA_DIR, 'visitor.secret')

function loadVisitorSecret() {
  if (process.env.VISITOR_SECRET) return String(process.env.VISITOR_SECRET)
  try {
    const s = fs.readFileSync(SECRET_FILE, 'utf8').trim()
    if (s) return s
  } catch { /* mint below */ }
  const s = crypto.randomBytes(32).toString('hex')
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    fs.writeFileSync(SECRET_FILE, s, { mode: 0o600 })
  } catch { /* memory-only */ }
  return s
}

const VISITOR_SECRET = loadVisitorSecret()
const presence = new Map()
const rateBuckets = new Map()
let persistOk = true
let draining = false
const startedAt = Date.now()

function logEvent(event, fields = {}) {
  const row = { ts: new Date().toISOString(), event, ...fields }
  try {
    process.stdout.write(JSON.stringify(row) + '\n')
  } catch {
    /* ignore */
  }
}

function persistWritable() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    fs.accessSync(DATA_DIR, fs.constants.W_OK)
    return persistOk
  } catch {
    return false
  }
}

function roomCounts() {
  let waiting = 0
  let playing = 0
  let finished = 0
  rooms.forEach((room) => {
    if (!room.started) waiting += 1
    else if (room.state && room.state.phase === 'over') finished += 1
    else playing += 1
  })
  return { waiting, playing, finished }
}

function streamCount() {
  let n = 0
  rooms.forEach((room) => { n += (room.streams || []).length })
  return n
}

function loadStats() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'))
    return {
      visits: Number(raw.visits) || 0,
      ids: Array.isArray(raw.ids) ? raw.ids.slice(0, 20000) : []
    }
  } catch {
    return { visits: 0, ids: [] }
  }
}

const statsStore = loadStats()
const knownVisitors = new Set(statsStore.ids)

function saveStats() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    const tmp = `${STATS_FILE}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({
      visits: statsStore.visits,
      ids: [...knownVisitors].slice(-20000)
    }))
    fs.renameSync(tmp, STATS_FILE)
  } catch {
    /* ignore */
  }
}

const profiles = new Map()

function loadProfiles() {
  try {
    const raw = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8'))
    const list = Array.isArray(raw.profiles) ? raw.profiles : []
    list.forEach((p) => {
      if (p && p.id) profiles.set(String(p.id), normalizeProfile(p))
    })
  } catch {
    /* empty store */
  }
}

function pruneProfiles() {
  if (profiles.size <= PROFILE_CAP) return
  const ordered = [...profiles.values()].sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))
  const drop = profiles.size - PROFILE_CAP
  for (let i = 0; i < drop; i++) profiles.delete(ordered[i].id)
}

function saveProfiles() {
  try {
    pruneProfiles()
    fs.mkdirSync(DATA_DIR, { recursive: true })
    const payload = { savedAt: Date.now(), profiles: [...profiles.values()] }
    const tmp = `${PROFILES_FILE}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(payload))
    fs.renameSync(tmp, PROFILES_FILE)
  } catch {
    /* ignore */
  }
}

function ensureProfile(id, name) {
  const key = String(id || '').slice(0, 64)
  let prof = profiles.get(key)
  if (!prof) {
    prof = blankProfile(key, name || 'Farmer')
    profiles.set(key, prof)
  }
  return prof
}

function recordMatch(room) {
  if (!room || room.recorded) return
  const state = room.state
  if (!state || state.phase !== 'over') return
  room.recorded = true
  const bySeat = new Map()
  room.players.forEach((p) => bySeat.set(p.seat, p))
  const standings = finalStandings(state)
  let changed = false
  standings.forEach((row) => {
    const member = bySeat.get(row.id)
    const visitor = member && member.visitor
    if (!visitor) return
    const prof = ensureProfile(visitor, member.name)
    profiles.set(prof.id, applyMatch(prof, {
      at: Date.now(),
      code: state.daily ? dailyCode(state.daily) : room.code,
      seats: state.players.length,
      rank: row.rank,
      net: row.net,
      won: row.won,
      bankrupt: row.bankrupt,
      name: member.name,
      seasons: (state.seasonIndex || 0) + 1
    }))
    changed = true
  })
  if (changed) saveProfiles()
}

loadProfiles()

function capRoomLog(state) {
  if (state && Array.isArray(state.log) && state.log.length > LOG_CAP) {
    state.log.length = LOG_CAP
  }
  return state
}

function tokenDigest(tok) {
  return crypto.createHmac('sha256', VISITOR_SECRET).update(String(tok)).digest('hex')
}

function legacyToken(p) {
  const tok = String(p && p.token || '')
  return /^[0-9a-f]{32}$/i.test(tok) ? tok.toLowerCase() : ''
}

function restoreSeatSecrets(p, cpu) {
  if (cpu) return { token: token(), tokenHash: '' }
  const tok = legacyToken(p)
  const tokenHash = String(p && p.tokenHash || '') || (tok ? tokenDigest(tok) : '')
  return { token: tok, tokenHash }
}

function persistTokenHash(p) {
  if (!p || p.cpu) return ''
  if (p.tokenHash) return String(p.tokenHash)
  return p.token ? tokenDigest(p.token) : ''
}

function safeTokenEqual(a, b) {
  const x = Buffer.from(String(a))
  const y = Buffer.from(String(b))
  if (!x.length || x.length !== y.length) return false
  return crypto.timingSafeEqual(x, y)
}

function tokenMatches(p, tok) {
  if (!p || !tok) return false
  if (p.token && safeTokenEqual(p.token, tok)) return true
  const stored = persistTokenHash(p)
  return !!stored && safeTokenEqual(stored, tokenDigest(tok))
}

function claimToken(p, tok) {
  if (p && tok && !p.token) p.token = tok
  return p
}

function serializableRoom(room) {
  return {
    code: room.code,
    started: room.started,
    seq: room.seq,
    rollSeq: room.rollSeq,
    lastDice: room.lastDice,
    state: capRoomLog(room.state),
    players: room.players.map((p) => {
      const row = {
        seat: p.seat,
        name: p.name,
        seen: p.seen,
        cpu: !!p.cpu,
        persona: p.persona || null,
        visitor: p.visitor || null
      }
      if (p.cpu) row.token = ''
      else row.tokenHash = persistTokenHash(p)
      return row
    }),
    spectators: (room.spectators || []).map((p) => ({
      seat: -1,
      name: p.name,
      tokenHash: persistTokenHash(p),
      seen: p.seen,
      spectator: true
    })),
    hostSeat: Number.isInteger(room.hostSeat) ? room.hostSeat : 0,
    passHash: room.passHash || '',
    turnEndsAt: room.turnEndsAt || 0,
    cpuDifficulty: room.cpuDifficulty || 'normal',
    preset: room.preset || DEFAULT_PRESET,
    recorded: !!room.recorded,
    updatedAt: room.updatedAt || Date.now()
  }
}

function shouldKeepRoom(room, now) {
  const updated = Number(room.updatedAt) || 0
  const over = !!(room.state && room.state.phase === 'over')
  if (over) return now - updated <= KEEP_OVER_MS
  if (!room.started) return now - updated <= KEEP_WAIT_MS
  return now - updated <= KEEP_IDLE_MS
}

function pruneRooms(now = Date.now()) {
  rooms.forEach((room, code) => {
    if (!shouldKeepRoom(room, now)) rooms.delete(code)
  })
}

function saveRooms() {
  try {
    pruneRooms()
    fs.mkdirSync(DATA_DIR, { recursive: true })
    const now = Date.now()
    const payload = {
      savedAt: now,
      rooms: [...rooms.values()].map(serializableRoom)
    }
    const tmp = `${ROOMS_FILE}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(payload))
    fs.renameSync(tmp, ROOMS_FILE)
    persistOk = true
  } catch (err) {
    persistOk = false
    logEvent('persist.error', { error: String(err && err.message || err) })
  }
}

let saveRoomsTimer = 0
const SAVE_ROOMS_MS = 250

function scheduleSaveRooms() {
  if (saveRoomsTimer) return
  saveRoomsTimer = setTimeout(() => {
    saveRoomsTimer = 0
    saveRooms()
  }, SAVE_ROOMS_MS)
  if (saveRoomsTimer.unref) saveRoomsTimer.unref()
}

function flushSaveRooms() {
  if (saveRoomsTimer) {
    clearTimeout(saveRoomsTimer)
    saveRoomsTimer = 0
  }
  saveRooms()
}

function loadRooms() {
  try {
    const raw = JSON.parse(fs.readFileSync(ROOMS_FILE, 'utf8'))
    const list = Array.isArray(raw.rooms) ? raw.rooms : []
    const now = Date.now()
    list.forEach((r) => {
      if (!r || !r.code) return
      if (!shouldKeepRoom(r, now)) return
      rooms.set(String(r.code).toUpperCase(), {
        code: String(r.code).toUpperCase(),
        started: !!r.started,
        seq: Number(r.seq) || 1,
        rollSeq: Number(r.rollSeq) || 0,
        lastDice: Array.isArray(r.lastDice) ? r.lastDice : [1, 1],
        state: capRoomLog(r.state || null),
        waiters: [],
        streams: [],
        players: Array.isArray(r.players) ? r.players.map((p) => {
          const secrets = restoreSeatSecrets(p, !!p.cpu)
          return {
            seat: Number(p.seat),
            name: farmerName(p.name, 'Farmer'),
            token: secrets.token,
            tokenHash: secrets.tokenHash,
            seen: Number(p.seen) || 0,
            cpu: !!p.cpu,
            persona: p.persona ? String(p.persona) : null,
            visitor: p.visitor ? String(p.visitor).slice(0, 64) : null
          }
        }) : [],
        spectators: Array.isArray(r.spectators) ? r.spectators.map((p) => {
          const secrets = restoreSeatSecrets(p, false)
          return {
            seat: -1,
            name: farmerName(p.name, 'Watcher'),
            token: secrets.token,
            tokenHash: secrets.tokenHash,
            seen: Number(p.seen) || 0,
            spectator: true
          }
        }) : [],
        hostSeat: Number.isInteger(r.hostSeat) ? r.hostSeat : 0,
        passHash: String(r.passHash || ''),
        turnEndsAt: Number(r.turnEndsAt) || 0,
        cpuDifficulty: ['easy', 'normal', 'hard'].includes(r.cpuDifficulty) ? r.cpuDifficulty : 'normal',
        preset: presetById(r.preset).id,
        recorded: !!r.recorded,
        updatedAt: Number(r.updatedAt) || now
      })
    })
  } catch {
    /* empty store */
  }
}

loadRooms()

function prunePresence(now = Date.now()) {
  presence.forEach((p, id) => {
    if (now - p.seen > ONLINE_MS) presence.delete(id)
  })
}

function publicStats() {
  prunePresence()
  let online = 0
  let playing = 0
  presence.forEach((p) => {
    online += 1
    if (p.playing) playing += 1
  })
  return { visits: statsStore.visits, online, playing }
}

function publicProfile(id) {
  const key = String(id || '')
  const prof = key ? profiles.get(key) : null
  return buildPublicProfile(prof || { id: key, name: '' })
}

function publicLobby() {
  pruneRooms()
  return [...rooms.values()]
    .filter((room) => !room.started && !room.passHash && room.players.length > 0 && room.players.length < 4)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, 24)
    .map((room) => {
      ensureHost(room)
      const host = room.players.find((p) => p.seat === room.hostSeat) || room.players[0]
      return {
        code: room.code,
        seats: room.players.length,
        host: host ? host.name : 'Host',
        names: room.players.map((p) => p.cpu ? `${p.name} (computer)` : p.name),
        preset: room.preset || DEFAULT_PRESET
      }
    })
}

function visitorCookieFlags() {
  const bits = ['Path=/', 'HttpOnly', 'Max-Age=31536000']
  if (CORS_ORIGIN !== '*') bits.push('SameSite=None', 'Secure')
  else bits.push('SameSite=Lax')
  return bits.join('; ')
}

function corsHeaders() {
  const h = {
    'Access-Control-Allow-Origin': CORS_ORIGIN,
    'Access-Control-Allow-Headers': 'Content-Type, X-Seat-Token',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
  }
  if (CORS_ORIGIN !== '*') h['Access-Control-Allow-Credentials'] = 'true'
  return h
}

function readVisitor(req) {
  return unpack(parseCookies(req.headers.cookie)[VISITOR_COOKIE], VISITOR_SECRET)
}

function withVisitor(req) {
  const id = readVisitor(req)
  if (id) return { id, headers: {} }
  const minted = mintId()
  return {
    id: minted,
    headers: { 'Set-Cookie': `${VISITOR_COOKIE}=${pack(minted, VISITOR_SECRET)}; ${visitorCookieFlags()}` }
  }
}

function seatCookieName(code) {
  const c = String(code || '').toUpperCase()
  return c ? `${SEAT_COOKIE}-${c}` : SEAT_COOKIE
}

function seatCookieHeader(tok, code) {
  const flags = visitorCookieFlags()
  const named = `${seatCookieName(code)}=${tok}; ${flags}`
  if (!code) return named
  return [`${SEAT_COOKIE}=${tok}; ${flags}`, named]
}

function mergeHeaders(...parts) {
  const out = {}
  const cookies = []
  for (const part of parts) {
    if (!part) continue
    for (const [k, v] of Object.entries(part)) {
      if (k.toLowerCase() === 'set-cookie') {
        if (Array.isArray(v)) cookies.push(...v)
        else if (v) cookies.push(v)
      } else {
        out[k] = v
      }
    }
  }
  if (cookies.length === 1) out['Set-Cookie'] = cookies[0]
  else if (cookies.length > 1) out['Set-Cookie'] = cookies
  return out
}

function withSeat(tok, extra = {}, code) {
  if (!tok) return extra
  return mergeHeaders(extra, { 'Set-Cookie': seatCookieHeader(tok, code) })
}

function readSeatToken(req, code) {
  const header = String(req.headers[SEAT_HEADER] || '').trim()
  if (/^[0-9a-f]{32}$/i.test(header)) return header.toLowerCase()
  const jar = parseCookies(req.headers.cookie)
  const named = String(jar[seatCookieName(code)] || '').trim()
  if (/^[0-9a-f]{32}$/i.test(named)) return named.toLowerCase()
  const latest = String(jar[SEAT_COOKIE] || '').trim()
  if (/^[0-9a-f]{32}$/i.test(latest)) return latest.toLowerCase()
  return ''
}

function touchPresence(visitor, playing) {
  const id = String(visitor || '').slice(0, 64)
  if (!id) return publicStats()
  const now = Date.now()
  presence.set(id, { seen: now, playing: !!playing })
  if (!knownVisitors.has(id)) {
    knownVisitors.add(id)
    statsStore.visits += 1
    saveStats()
  }
  return publicStats()
}

function code() {
  let c = ''
  for (let i = 0; i < 4; i++) c += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]
  return rooms.has(c) ? code() : c
}

function token() {
  return crypto.randomBytes(16).toString('hex')
}

function json(res, status, body, extra = {}) {
  const data = JSON.stringify(body)
  const headers = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...corsHeaders()
  }
  const cookies = []
  for (const [k, v] of Object.entries(extra || {})) {
    if (k.toLowerCase() === 'set-cookie') {
      if (Array.isArray(v)) cookies.push(...v)
      else if (v) cookies.push(v)
    } else {
      headers[k] = v
    }
  }
  if (cookies.length === 1) headers['Set-Cookie'] = cookies[0]
  else if (cookies.length > 1) headers['Set-Cookie'] = cookies
  res.writeHead(status, headers)
  res.end(data)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > MAX_BODY) {
        req.destroy()
        reject(new Error('body too large'))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8') || '{}'
        resolve(JSON.parse(raw))
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

function clientIp(req) {
  if (TRUST_PROXY) {
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    if (fwd) return fwd.slice(0, 64)
  }
  return req.socket.remoteAddress || 'unknown'
}

function rateLimited(key, limit) {
  const now = Date.now()
  let bucket = rateBuckets.get(key)
  if (!bucket || now - bucket.start > RATE_WINDOW_MS) {
    bucket = { start: now, n: 0 }
    rateBuckets.set(key, bucket)
  }
  bucket.n += 1
  return bucket.n > limit
}

function snapshot(room, seat) {
  ensureHost(room)
  return {
    seq: room.seq,
    started: room.started,
    code: room.code,
    hostSeat: room.hostSeat,
    you: seat,
    spectator: seat < 0,
    players: room.players.map((p) => ({
      seat: p.seat,
      name: p.name,
      connected: p.cpu ? true : Date.now() - p.seen < 20000,
      cpu: !!p.cpu,
      persona: p.persona || null
    })),
    state: room.state,
    lastDice: room.lastDice,
    rollSeq: room.rollSeq,
    locked: !!room.passHash,
    preset: room.preset || DEFAULT_PRESET,
    turnEndsAt: room.turnEndsAt || 0,
    turnMs: TURN_MS,
    cpuDifficulty: room.cpuDifficulty || 'normal',
    draining
  }
}

function farmerName(value, fallback) {
  const raw = String(value || '').replace(/[<>]/g, '').trim().slice(0, 16)
  return raw || fallback
}

const SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_KEYLEN = 32
const SCRYPT_PREFIX = 'scrypt$'

function passHash(value) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  const salt = crypto.randomBytes(16)
  const hash = crypto.scryptSync(raw, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
  return SCRYPT_PREFIX + salt.toString('hex') + '$' + hash.toString('hex')
}

function passOk(room, value) {
  const stored = String(room && room.passHash || '')
  if (!stored) return true
  const raw = String(value || '').trim()
  if (!raw) return false
  if (stored.startsWith(SCRYPT_PREFIX)) {
    const parts = stored.split('$')
    if (parts.length !== 3) return false
    const salt = Buffer.from(parts[1], 'hex')
    const expected = Buffer.from(parts[2], 'hex')
    if (salt.length !== 16 || expected.length !== SCRYPT_KEYLEN) return false
    const actual = crypto.scryptSync(raw, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
    return crypto.timingSafeEqual(expected, actual)
  }
  if (/^[0-9a-f]{64}$/i.test(stored)) {
    const legacy = crypto.createHash('sha256').update(raw).digest('hex')
    return crypto.timingSafeEqual(Buffer.from(stored, 'hex'), Buffer.from(legacy, 'hex'))
  }
  return false
}

function writeSse(res, event, body) {
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(body)}\n\n`)
  } catch {
    /* closed */
  }
}

function bump(room) {
  recordMatch(room)
  room.seq += 1
  room.updatedAt = Date.now()
  const waiters = (room.waiters || []).splice(0)
  waiters.forEach((w) => w.resolve(true))
  const live = []
  ;(room.streams || []).forEach((s) => {
    const member = s.token ? memberByToken(room, s.token) : null
    if (!member) {
      writeSse(s.res, 'snapshot', { code: room.code, kicked: true, you: -1, spectator: true, seq: room.seq })
      try { s.res.end() } catch { /* closed */ }
      return
    }
    s.seat = member.seat
    writeSse(s.res, 'snapshot', snapshot(room, member.seat))
    live.push(s)
  })
  room.streams = live
  scheduleSaveRooms()
}

function memberByToken(room, tok) {
  const t = String(tok || '').trim().toLowerCase()
  if (!/^[0-9a-f]{32}$/.test(t)) return null
  const p = room.players.find((x) => tokenMatches(x, t))
    || (room.spectators || []).find((x) => tokenMatches(x, t))
  return claimToken(p, t)
}

function playerByToken(room, tok) {
  const t = String(tok || '').trim().toLowerCase()
  if (!/^[0-9a-f]{32}$/.test(t)) return null
  return claimToken(room.players.find((x) => tokenMatches(x, t)), t)
}

function ensureHost(room) {
  if (!room.players.length) {
    room.hostSeat = 0
    return
  }
  if (room.players.some((p) => p.seat === room.hostSeat && !p.cpu)) return
  const human = room.players.find((p) => !p.cpu)
  room.hostSeat = human ? human.seat : room.players[0].seat
}

function isHost(room, player) {
  ensureHost(room)
  return !!(player && player.seat === room.hostSeat)
}

function maybePassHost(room) {
  ensureHost(room)
  const host = room.players.find((p) => p.seat === room.hostSeat)
  if (host && Date.now() - host.seen < HOST_AWAY_MS) return false
  const next = room.players
    .filter((p) => p !== host && !p.cpu)
    .sort((a, b) => b.seen - a.seen)[0]
  if (!next || next.seat === room.hostSeat) return false
  room.hostSeat = next.seat
  return true
}

function armTurn(room) {
  if (!room.started || !room.state || room.state.phase === 'over') {
    room.turnEndsAt = 0
    return
  }
  room.turnEndsAt = Date.now() + TURN_MS
}

function skipAfk(room) {
  const state = room.state
  if (!room.started || !state || state.phase === 'over') {
    room.turnEndsAt = 0
    return false
  }
  if (!room.turnEndsAt) {
    armTurn(room)
    bump(room)
    return false
  }
  if (Date.now() < room.turnEndsAt) return false
  const skipped = state.turn
  skipTurn(state, 'did not act in time')
  armTurn(room)
  bump(room)
  playCpuSoon(room)
  logEvent('turn.skip', { code: room.code, seat: skipped })
  return true
}

function isCpuSeat(room, seat) {
  const p = room.players.find((x) => x.seat === seat)
  return !!(p && p.cpu)
}

function cpuActing(room) {
  if (!room || !room.state) return false
  return isCpuSeat(room, actingSeat(room.state))
}

function nextCpuPersona(room) {
  const used = new Set(room.players.map((p) => p.persona).filter(Boolean))
  return PERSONAS.find((x) => !used.has(x.id)) || PERSONAS[room.players.length % PERSONAS.length]
}

function playCpuSoon(room, wait) {
  if (!room || room.cpuTimer) return
  if (!room.started || !room.state || room.state.phase === 'over') return
  if (!cpuActing(room)) return
  if (room.state.players[actingSeat(room.state)]?.bankrupt) return
  if (draining && room.state.phase === 'roll') return
  const delay = draining ? 0 : (wait != null ? wait : (room.cpuRolled ? CPU_ROLL_MS : CPU_MS))
  room.cpuRolled = false
  room.cpuTimer = setTimeout(() => {
    room.cpuTimer = 0
    playCpuNow(room)
  }, delay)
  if (room.cpuTimer && room.cpuTimer.unref) room.cpuTimer.unref()
}

function playCpuNow(room) {
  const state = room.state
  if (!room.started || !state || state.phase === 'over') return
  if (!cpuActing(room)) return
  const actor = actingSeat(state)
  if (state.players[actor]?.bankrupt) return
  room.cpuGuard = (room.cpuGuard || 0) + 1
  if (room.cpuGuard > 24) {
    skipTurn(state, 'could not finish the turn')
    room.cpuGuard = 0
    armTurn(room)
    bump(room)
    playCpuSoon(room)
    return
  }
  const action = chooseAction(state, room.cpuDifficulty || 'normal')
  const turnBefore = state.turn
  const actorBefore = actor
  const result = applyAction(room, actor, action)
  if (result.error) {
    if (state.phase === 'action') declineAction(state)
    else skipTurn(state, 'could not finish the turn')
  }
  if (result.rolled) room.cpuRolled = true
  if (!room.state || room.state.phase === 'over' || room.state.turn !== turnBefore || actingSeat(room.state) !== actorBefore) {
    room.cpuGuard = 0
    armTurn(room)
  }
  bump(room)
  playCpuSoon(room)
}

function beginMatch(room) {
  if (room.players.length < 2) return 'Need at least 2 farmers'
  if (!room.players.some((x) => !x.cpu)) return 'Need at least one human farmer'
  room.state = createGame(room.players.length, room.players.map((x) => x.name), {
    cpu: room.players.map((x) => !!x.cpu),
    persona: room.players.map((x) => x.persona || null),
    preset: room.preset || DEFAULT_PRESET
  })
  room.started = true
  room.recorded = false
  room.lastDice = room.state.lastDice
  room.rollSeq = 0
  armTurn(room)
  return null
}

function compactWaiting(room) {
  const host = room.players.find((p) => p.seat === room.hostSeat)
  room.players.sort((a, b) => a.seat - b.seat)
  room.players.forEach((p, i) => { p.seat = i })
  room.hostSeat = host ? host.seat : (room.players[0] ? room.players[0].seat : 0)
}

function applyAction(room, seat, action) {
  const state = room.state
  if (!state) return { error: 'Game has not started' }
  if (state.phase === 'over') return { error: 'The game is over' }
  if (actingSeat(state) !== seat) return { error: 'Not your turn' }
  if (state.players[seat].bankrupt) return { error: 'You are insolvent' }

  const pending = state.pending
  switch (action.type) {
    case 'roll': {
      if (state.phase !== 'roll') return { error: 'Cannot roll now' }
      const dice = rollDice(state)
      applyMove(state, dice)
      room.lastDice = dice
      room.rollSeq += 1
      return { ok: true, rolled: dice }
    }
    case 'endTurn':
      if (state.phase !== 'end') return { error: 'Cannot end turn now' }
      nextTurn(state)
      return { ok: true }
    case 'skip':
      if (state.phase !== 'action') return { error: 'Nothing to skip' }
      declineAction(state)
      return { ok: true }
    case 'labourpay':
    case 'labourskip': {
      if (!pending || pending.kind !== 'labour') return { error: 'No labour choice' }
      if (!chooseLabour(state, action.type === 'labourpay')) return { error: 'Cannot choose' }
      return { ok: true }
    }
    case 'buy':
      if (!pending || pending.kind !== 'acquire') return { error: 'No land to buy' }
      if (!buyFarm(state, pending.tileId)) return { error: 'Cannot buy' }
      return { ok: true }
    case 'lease':
      if (!pending || pending.kind !== 'acquire') return { error: 'No land to lease' }
      if (!leaseFarm(state, pending.tileId)) return { error: 'Cannot lease' }
      return { ok: true }
    case 'buyinfra':
      if (!pending || pending.kind !== 'buyInfra') return { error: 'No yard to buy' }
      if (!buyInfra(state, pending.tileId, pending.map)) return { error: 'Cannot buy' }
      return { ok: true }
    case 'prepare':
      if (!pending || pending.kind !== 'farmWork') return { error: 'No field selected' }
      if (!prepareLand(state, pending.tileId)) return { error: 'Cannot prepare' }
      return { ok: true }
    case 'tend':
      if (!pending || pending.kind !== 'farmWork') return { error: 'No field selected' }
      if (!tendCrop(state, pending.tileId)) return { error: 'Cannot tend' }
      return { ok: true }
    case 'harvest':
      if (!pending || pending.kind !== 'farmWork') return { error: 'No field selected' }
      if (!harvest(state, pending.tileId)) return { error: 'Cannot harvest' }
      return { ok: true }
    case 'irrigate':
      if (!pending || pending.kind !== 'farmWork') return { error: 'No field selected' }
      if (!irrigate(state, pending.tileId)) return { error: 'Cannot irrigate' }
      return { ok: true }
    case 'insure':
      if (!pending || pending.kind !== 'farmWork') return { error: 'No field selected' }
      if (!insure(state, pending.tileId)) return { error: 'Cannot insure' }
      return { ok: true }
    case 'unmortgage':
      if (!pending || pending.kind !== 'farmWork') return { error: 'No field selected' }
      if (!unmortgage(state, pending.tileId)) return { error: 'Cannot redeem' }
      return { ok: true }
    case 'mortgage':
      if (!pending || pending.kind !== 'farmWork') return { error: 'No field selected' }
      if (!mortgageFarm(state, pending.tileId)) return { error: 'Cannot mortgage' }
      declineAction(state)
      return { ok: true }
    case 'raise': {
      if (!pending || pending.kind !== 'raise') return { error: 'No cash to raise' }
      const id = Number(action.tileId)
      if (!raiseLot(state, id)) return { error: 'Cannot raise on that lot' }
      return { ok: true }
    }
    case 'giveup':
      if (!pending || pending.kind !== 'raise') return { error: 'No cash to raise' }
      if (!giveUpRaise(state)) return { error: 'Cannot give up' }
      return { ok: true }
    case 'fci':
      if (!pending || pending.kind !== 'fci') return { error: 'Not at the warehouse' }
      if (!sellToFci(state)) return { error: 'The warehouse has no grain from you' }
      return { ok: true }
    case 'loan':
      if (!pending || pending.kind !== 'nabard') return { error: 'Not at the rural bank' }
      if (!takeLoan(state)) return { error: 'Loan refused' }
      declineAction(state)
      return { ok: true }
    case 'repay':
      if (!pending || pending.kind !== 'nabard') return { error: 'Not at the rural bank' }
      if (!repayLoan(state, LOAN_STEP)) return { error: 'Nothing to repay' }
      declineAction(state)
      return { ok: true }
    case 'seed':
      if (!pending || pending.kind !== 'farmWork') return { error: 'No field selected' }
      if (!seedLand(state, pending.tileId, action.crop)) return { error: 'Cannot sow' }
      return { ok: true }
    case 'work': {
      const id = Number(action.tileId)
      if (!openFarmWork(state, id)) return { error: 'Cannot work that field' }
      return { ok: true }
    }
    case 'bid':
      if (!pending || pending.kind !== 'auction') return { error: 'No auction' }
      if (pending.actor !== seat) return { error: 'Not your bid' }
      if (!bidAuction(state, action.amount)) return { error: 'Bid refused' }
      return { ok: true }
    case 'passbid':
      if (!pending || pending.kind !== 'auction') return { error: 'No auction' }
      if (pending.actor !== seat) return { error: 'Not your bid' }
      if (!passAuction(state)) return { error: 'Cannot pass' }
      return { ok: true }
    case 'offer':
      if (state.turn !== seat) return { error: 'Not your turn' }
      if (!offerTrade(state, action.offer || action)) return { error: 'Deal refused' }
      return { ok: true }
    case 'accept':
      if (!pending || pending.kind !== 'trade') return { error: 'No deal' }
      if (pending.to !== seat) return { error: 'Not your deal' }
      if (!acceptTrade(state)) return { error: 'Cannot accept' }
      return { ok: true }
    case 'reject':
      if (!pending || pending.kind !== 'trade') return { error: 'No deal' }
      if (pending.to !== seat) return { error: 'Not your deal' }
      if (!rejectTrade(state)) return { error: 'Cannot reject' }
      return { ok: true }
    default:
      return { error: 'Unknown action' }
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders())
    res.end()
    return
  }

  const url = new URL(req.url, 'http://localhost')
  const path = url.pathname

  try {
    if (req.method === 'GET' && path === '/api/health') {
      const writable = persistWritable()
      json(res, draining ? 503 : 200, {
        ok: writable && !draining,
        rooms: rooms.size,
        persist: persistOk,
        persistWritable: writable,
        transport: 'sse',
        turnMs: TURN_MS,
        draining,
        uptimeMs: Date.now() - startedAt,
        roomsBy: roomCounts(),
        streams: streamCount(),
        memory: process.memoryUsage().rss
      })
      return
    }

    if (req.method === 'POST' && path === '/api/gazette') {
      const body = await readBody(req)
      if (rateLimited(`gazette:${clientIp(req)}`, GAZETTE_LIMIT)) {
        json(res, 429, { error: 'Gazette is busy. Try again in a moment.' })
        return
      }
      const facts = body && body.facts
      if (!facts || typeof facts !== 'object') {
        json(res, 400, { error: 'Missing gazette facts' })
        return
      }
      if (!llmConfigured()) {
        json(res, 200, { text: '', polished: false })
        return
      }
      const lang = String(body.lang || 'en')
      const kind = body.kind === 'coach' ? 'coach' : 'gazette'
      const text = await polishGazette(facts, lang, kind)
      json(res, 200, { text: text || '', polished: !!text })
      return
    }

    if (req.method === 'GET' && path === '/api/stats') {
      json(res, 200, publicStats())
      return
    }

    if (req.method === 'GET' && path === '/api/lobby') {
      json(res, 200, { rooms: publicLobby() })
      return
    }

    if (req.method === 'GET' && path === '/api/profile') {
      const vid = withVisitor(req)
      json(res, 200, publicProfile(vid.id), vid.headers)
      return
    }

    if (req.method === 'POST' && path === '/api/presence') {
      const body = await readBody(req)
      const vid = withVisitor(req)
      json(res, 200, touchPresence(vid.id, body.playing), vid.headers)
      return
    }

    if (req.method === 'POST' && path === '/api/create') {
      if (draining) {
        json(res, 503, { error: 'The hall is restarting. Try again in a moment.' })
        return
      }
      if (rateLimited(`create:${clientIp(req)}`, CREATE_LIMIT)) {
        json(res, 429, { error: 'Too many rooms from this network. Wait a few minutes.' })
        return
      }
      const body = await readBody(req)
      const name = farmerName(body.name, 'Saffron')
      const vid = withVisitor(req)
      const visitor = vid.id
      const room = {
        code: code(),
        started: false,
        seq: 1,
        rollSeq: 0,
        lastDice: [1, 1],
        state: null,
        waiters: [],
        streams: [],
        spectators: [],
        hostSeat: 0,
        passHash: passHash(body.password || body.pass),
        preset: presetById(body.preset).id,
        players: []
      }
      room.players.push({ seat: 0, name, token: token(), seen: Date.now(), visitor })
      room.updatedAt = Date.now()
      rooms.set(room.code, room)
      saveRooms()
      logEvent('room.create', { code: room.code, locked: !!room.passHash })
      json(res, 200, { ...snapshot(room, 0), token: room.players[0].token }, withSeat(room.players[0].token, vid.headers, room.code))
      return
    }

    if (req.method === 'POST' && path === '/api/join') {
      if (rateLimited(`join:${clientIp(req)}`, JOIN_LIMIT)) {
        json(res, 429, { error: 'Too many join attempts. Wait a few minutes.' })
        return
      }
      const body = await readBody(req)
      const room = rooms.get(String(body.code || '').toUpperCase())
      if (!room) {
        json(res, 404, { error: 'Session not found' })
        return
      }
      const seatTok = body.token || readSeatToken(req, room.code)
      const existing = seatTok ? memberByToken(room, seatTok) : null
      const vid = withVisitor(req)
      if (draining && !existing) {
        json(res, 503, { error: 'This table is restarting. Try again in a moment.' })
        return
      }
      if (existing) {
        existing.seen = Date.now()
        existing.visitor = vid.id
        if (body.name) existing.name = farmerName(body.name, existing.name)
        maybePassHost(room)
        bump(room)
        json(res, 200, { ...snapshot(room, existing.seat), token: existing.token, resumed: true }, withSeat(existing.token, vid.headers, room.code))
        return
      }
      const watch = !!body.watch || !!body.spectator
      if (!passOk(room, body.password || body.pass)) {
        json(res, 403, { error: 'This table is locked. Enter the password.' })
        return
      }
      if (room.started || watch) {
        if (!room.started) {
          json(res, 400, { error: 'This session has not begun' })
          return
        }
        room.spectators = room.spectators || []
        if (room.spectators.length >= 12) {
          json(res, 400, { error: 'Too many watchers on this table' })
          return
        }
        const name = farmerName(body.name, 'Watcher')
        const p = { seat: -1, name, token: token(), seen: Date.now(), spectator: true }
        room.spectators.push(p)
        bump(room)
        json(res, 200, { ...snapshot(room, -1), token: p.token }, withSeat(p.token, vid.headers, room.code))
        return
      }
      if (room.players.length >= 4) {
        json(res, 400, { error: 'Session is full (4 farmers)' })
        return
      }
      const name = farmerName(body.name, `Farmer ${room.players.length + 1}`)
      const p = { seat: room.players.length, name, token: token(), seen: Date.now(), visitor: vid.id }
      room.players.push(p)
      bump(room)
      json(res, 200, { ...snapshot(room, p.seat), token: p.token }, withSeat(p.token, vid.headers, room.code))
      return
    }

    if (req.method === 'POST' && path === '/api/start') {
      const body = await readBody(req)
      const room = rooms.get(String(body.code || '').toUpperCase())
      const p = room && playerByToken(room, body.token)
      if (!room || !p) {
        json(res, 404, { error: 'Session not found' })
        return
      }
      maybePassHost(room)
      if (!isHost(room, p)) {
        json(res, 403, { error: 'Only the host may start the game' })
        return
      }
      if (room.started) {
        json(res, 200, snapshot(room, p.seat))
        return
      }
      if (draining) {
        json(res, 503, { error: 'The hall is restarting. Finish later.' })
        return
      }
      const err = beginMatch(room)
      if (err) {
        json(res, 400, { error: err })
        return
      }
      bump(room)
      playCpuSoon(room)
      logEvent('room.start', {
        code: room.code,
        seats: room.players.length,
        cpu: room.players.filter((x) => x.cpu).length,
        preset: room.preset || DEFAULT_PRESET
      })
      json(res, 200, snapshot(room, p.seat))
      return
    }

    if (req.method === 'POST' && path === '/api/cpu') {
      const body = await readBody(req)
      const room = rooms.get(String(body.code || '').toUpperCase())
      const p = room && playerByToken(room, body.token)
      if (!room || !p || p.cpu) {
        json(res, 404, { error: 'Session not found' })
        return
      }
      maybePassHost(room)
      if (!isHost(room, p)) {
        json(res, 403, { error: 'Only the host may seat a computer' })
        return
      }
      if (draining) {
        json(res, 503, { error: 'The hall is restarting. Finish later.' })
        return
      }
      if (room.started) {
        json(res, 400, { error: 'Cannot add a computer after the match has begun' })
        return
      }
      if (room.players.length >= 4) {
        json(res, 400, { error: 'Session is full (4 farmers)' })
        return
      }
      const diff = String(body.difficulty || body.diff || room.cpuDifficulty || 'normal')
      room.cpuDifficulty = ['easy', 'normal', 'hard'].includes(diff) ? diff : 'normal'
      const persona = nextCpuPersona(room)
      const bot = {
        seat: room.players.length,
        name: CPU_NAMES[persona.id] || persona.name,
        token: token(),
        seen: Date.now(),
        cpu: true,
        persona: persona.id
      }
      room.players.push(bot)
      bump(room)
      json(res, 200, snapshot(room, p.seat))
      return
    }

    if (req.method === 'POST' && path === '/api/kick') {
      const body = await readBody(req)
      const room = rooms.get(String(body.code || '').toUpperCase())
      const p = room && playerByToken(room, body.token)
      if (!room || !p) {
        json(res, 404, { error: 'Session not found' })
        return
      }
      maybePassHost(room)
      if (!isHost(room, p)) {
        json(res, 403, { error: 'Only the host may remove a farmer' })
        return
      }
      if (room.started) {
        json(res, 400, { error: 'Cannot remove a farmer after the match has begun' })
        return
      }
      const seat = Number(body.seat)
      if (seat === p.seat) {
        json(res, 400, { error: 'Host cannot remove themselves' })
        return
      }
      const idx = room.players.findIndex((x) => x.seat === seat)
      if (idx < 0) {
        json(res, 404, { error: 'That farmer is not seated' })
        return
      }
      room.players.splice(idx, 1)
      compactWaiting(room)
      bump(room)
      json(res, 200, snapshot(room, p.seat))
      return
    }

    if (req.method === 'POST' && path === '/api/host') {
      const body = await readBody(req)
      const room = rooms.get(String(body.code || '').toUpperCase())
      const p = room && playerByToken(room, body.token)
      if (!room || !p) {
        json(res, 404, { error: 'Session not found' })
        return
      }
      maybePassHost(room)
      if (!isHost(room, p)) {
        json(res, 403, { error: 'Only the host may pass the gavel' })
        return
      }
      const next = room.players.find((x) => x.seat === Number(body.seat))
      if (!next) {
        json(res, 404, { error: 'That farmer is not seated' })
        return
      }
      if (next.cpu) {
        json(res, 400, { error: 'A computer cannot host the table' })
        return
      }
      room.hostSeat = next.seat
      bump(room)
      json(res, 200, snapshot(room, p.seat))
      return
    }

    if (req.method === 'POST' && path === '/api/rematch') {
      const body = await readBody(req)
      const room = rooms.get(String(body.code || '').toUpperCase())
      const p = room && playerByToken(room, body.token)
      if (!room || !p) {
        json(res, 404, { error: 'Session not found' })
        return
      }
      maybePassHost(room)
      if (!isHost(room, p)) {
        json(res, 403, { error: 'Only the host may start a rematch' })
        return
      }
      if (!room.started || !room.state || room.state.phase !== 'over') {
        json(res, 400, { error: 'Finish the match before a rematch' })
        return
      }
      if (draining) {
        json(res, 503, { error: 'The hall is restarting. Finish later.' })
        return
      }
      const err = beginMatch(room)
      if (err) {
        json(res, 400, { error: err })
        return
      }
      bump(room)
      playCpuSoon(room)
      logEvent('room.rematch', {
        code: room.code,
        seats: room.players.length,
        cpu: room.players.filter((x) => x.cpu).length,
        preset: room.preset || DEFAULT_PRESET
      })
      json(res, 200, snapshot(room, p.seat))
      return
    }

    if (req.method === 'POST' && path === '/api/preset') {
      const body = await readBody(req)
      const room = rooms.get(String(body.code || '').toUpperCase())
      const p = room && playerByToken(room, body.token)
      if (!room || !p) {
        json(res, 404, { error: 'Session not found' })
        return
      }
      maybePassHost(room)
      if (!isHost(room, p)) {
        json(res, 403, { error: 'Only the host may choose the match length' })
        return
      }
      if (room.started) {
        json(res, 400, { error: 'The match has already begun' })
        return
      }
      room.preset = presetById(body.preset).id
      room.updatedAt = Date.now()
      bump(room)
      json(res, 200, snapshot(room, p.seat))
      return
    }

    if (req.method === 'POST' && path === '/api/action') {
      const body = await readBody(req)
      const room = rooms.get(String(body.code || '').toUpperCase())
      const member = room && memberByToken(room, body.token)
      if (!room || !member) {
        json(res, 404, { error: 'Session not found' })
        return
      }
      if (member.spectator || member.seat < 0) {
        json(res, 403, { error: 'Watchers cannot act' })
        return
      }
      const p = member
      p.seen = Date.now()
      skipAfk(room)
      const turnBefore = room.state && room.state.turn
      const result = applyAction(room, p.seat, body.action || {})
      if (result.error) {
        json(res, 400, { error: result.error, ...snapshot(room, p.seat) })
        return
      }
      if (!room.state || room.state.phase === 'over' || room.state.turn !== turnBefore) {
        armTurn(room)
      }
      bump(room)
      playCpuSoon(room)
      json(res, 200, { ...snapshot(room, p.seat), rolled: result.rolled || null })
      return
    }

    if (req.method === 'GET' && path === '/api/session') {
      const room = rooms.get(String(url.searchParams.get('code') || '').toUpperCase())
      const tok = readSeatToken(req, url.searchParams.get('code'))
      const p = room && memberByToken(room, tok)
      if (!room || !p) {
        json(res, 404, { error: 'Session not found' })
        return
      }
      p.seen = Date.now()
      if (maybePassHost(room)) bump(room)
      json(res, 200, snapshot(room, p.seat), withSeat(tok, {}, room.code))
      return
    }

    if (req.method === 'GET' && path === '/api/events') {
      const room = rooms.get(String(url.searchParams.get('code') || '').toUpperCase())
      const tok = readSeatToken(req, url.searchParams.get('code'))
      const p = room && memberByToken(room, tok)
      if (!room || !p) {
        json(res, 404, { error: 'Session not found' })
        return
      }
      p.seen = Date.now()
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'Set-Cookie': seatCookieHeader(tok, room.code),
        ...corsHeaders()
      })
      if (typeof res.flushHeaders === 'function') res.flushHeaders()
      room.streams = room.streams || []
      const stream = { res, seat: p.seat, token: tok }
      room.streams.push(stream)
      if (maybePassHost(room)) bump(room)
      writeSse(res, 'snapshot', snapshot(room, p.seat))
      const ping = setInterval(() => {
        try { res.write(': ping\n\n') } catch { /* closed */ }
      }, 15000)
      req.on('close', () => {
        clearInterval(ping)
        room.streams = (room.streams || []).filter((s) => s !== stream)
      })
      return
    }

    json(res, 404, { error: 'Not found' })
  } catch {
    json(res, 400, { error: 'Bad request' })
  }
})

setInterval(() => {
  rooms.forEach((room) => skipAfk(room))
}, 1000).unref()

server.listen(PORT, '0.0.0.0', () => {
  rooms.forEach((room) => playCpuSoon(room, 800))
  logEvent('server.listen', { port: PORT, rooms: rooms.size, persist: persistOk })
})

function liveTurns() {
  for (const room of rooms.values()) {
    if (room.cpuTimer) return true
    const state = room.state
    if (room.started && state && (state.phase === 'action' || state.phase === 'end')) return true
  }
  return false
}

function finishDrain() {
  rooms.forEach((room) => {
    if (room.cpuTimer) {
      clearTimeout(room.cpuTimer)
      room.cpuTimer = 0
    }
  })
  flushSaveRooms()
  logEvent('server.exit', { rooms: rooms.size, persist: persistOk })
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 1500).unref()
}

function beginDrain() {
  if (draining) return
  draining = true
  logEvent('server.drain', { rooms: rooms.size, drainMs: DRAIN_MS })
  rooms.forEach((room) => bump(room))
  const deadline = Date.now() + DRAIN_MS
  const tick = setInterval(() => {
    if (!liveTurns() || Date.now() >= deadline) {
      clearInterval(tick)
      finishDrain()
    }
  }, 200)
}

process.on('SIGTERM', beginDrain)
process.on('SIGINT', beginDrain)
