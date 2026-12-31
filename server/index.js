import 'dotenv/config'
import path from 'path'
import { fileURLToPath } from 'url'
import cors from 'cors'
import express from 'express'
import helmet from 'helmet'
import { MongoClient } from 'mongodb'
import {
  authMiddleware,
  publicUser,
  requireActiveUser,
  requireFreshAdmin,
  signToken,
} from './auth.js'
import {
  assertWorkspacePayload,
  corsOptionsFromEnv,
  createRateLimiter,
} from './security.js'
import {
  authenticateUser,
  createUser,
  deleteUser,
  ensureAdminUser,
  findUserById,
  findUserByUsername,
  listUsers,
  updateUserPassword,
  updateUserRole,
} from './users.js'
import {
  getWorkspaceForUser,
  migrateLegacyWorkspace,
  saveWorkspaceForUser,
} from './workspaces.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..')
const DIST = path.join(ROOT, 'dist')

const PORT = Number(process.env.PORT) || 3001
const MONGODB_URI = process.env.MONGODB_URI
const DB_NAME = process.env.MONGODB_DB || 'timeswap'
const IS_PROD = process.env.NODE_ENV === 'production'

if (!MONGODB_URI) {
  console.error('Missing MONGODB_URI in .env')
  process.exit(1)
}

const app = express()
app.set('trust proxy', 1)

app.use(
  helmet({
    // SPA served from same origin; allow inline for Vite-built assets defaults
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
  }),
)
app.use(cors(corsOptionsFromEnv()))
app.use(express.json({ limit: '5mb' }))

const loginRateLimit = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  keyFn: (req) => {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown'
    const user = String(req.body?.username || '')
      .trim()
      .toLowerCase()
    return `${ip}:${user}`
  },
  message: 'พยายามเข้าสู่ระบบบ่อยเกินไป กรุณารอสักครู่',
})

let client
let db
let migrated = false

async function getDb() {
  if (db) return db
  client = new MongoClient(MONGODB_URI)
  await client.connect()
  db = client.db(DB_NAME)
  await ensureAdminUser(db)
  if (!migrated) {
    await migrateLegacyWorkspace(db)
    migrated = true
  }
  return db
}

const userGuard = [authMiddleware, requireActiveUser(getDb, findUserById)]
const adminGuard = [...userGuard, requireFreshAdmin(getDb, findUserById)]

function issueAuthResponse(user) {
  const pub = publicUser(user)
  const token = signToken({
    sub: pub.username,
    role: pub.role,
    uid: pub.id,
  })
  return { token, username: pub.username, role: pub.role, id: pub.id }
}

app.get('/api/health', async (_req, res) => {
  try {
    const database = await getDb()
    await database.command({ ping: 1 })
    res.json({ ok: true })
  } catch {
    res.status(500).json({
      ok: false,
      error: IS_PROD ? 'Service unavailable' : 'Database unreachable',
    })
  }
})

app.post('/api/auth/login', loginRateLimit, async (req, res) => {
  try {
    const username = String(req.body?.username || '').trim()
    const password = String(req.body?.password || '')
    const database = await getDb()
    const user = await authenticateUser(database, username, password)
    if (!user) {
      return res.status(401).json({ error: 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง' })
    }
    if (req.body?.adminOnly && user.role !== 'admin') {
      return res.status(403).json({ error: 'บัญชีนี้ไม่ใช่แอดมิน' })
    }
    res.json(issueAuthResponse(user))
  } catch (err) {
    console.error('POST /api/auth/login', err)
    res.status(500).json({ error: 'Login failed' })
  }
})

app.get('/api/auth/me', ...userGuard, async (req, res) => {
  try {
    const database = await getDb()
    const user = await findUserById(database, req.user.id)
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' })
    }
    res.json(publicUser(user))
  } catch (err) {
    console.error('GET /api/auth/me', err)
    res.status(500).json({ error: 'Failed' })
  }
})

app.get('/api/admin/users', ...adminGuard, async (_req, res) => {
  try {
    const database = await getDb()
    res.json({ users: await listUsers(database) })
  } catch (err) {
    console.error('GET /api/admin/users', err)
    res.status(500).json({ error: 'Failed to list users' })
  }
})

app.post('/api/admin/users', ...adminGuard, async (req, res) => {
  try {
    const database = await getDb()
    const user = await createUser(database, {
      username: req.body?.username,
      password: req.body?.password,
      role: req.body?.role,
    })
    res.status(201).json({ user })
  } catch (err) {
    res.status(400).json({ error: err.message || 'Failed to create user' })
  }
})

app.patch(
  '/api/admin/users/:id/password',
  ...adminGuard,
  async (req, res) => {
    try {
      const database = await getDb()
      const user = await updateUserPassword(
        database,
        req.params.id,
        req.body?.password,
      )
      res.json({ user })
    } catch (err) {
      res.status(400).json({ error: err.message || 'Failed to update password' })
    }
  },
)

app.patch('/api/admin/users/:id/role', ...adminGuard, async (req, res) => {
  try {
    const database = await getDb()
    const user = await updateUserRole(database, req.params.id, req.body?.role)
    res.json({ user })
  } catch (err) {
    res.status(400).json({ error: err.message || 'Failed to update role' })
  }
})

app.delete('/api/admin/users/:id', ...adminGuard, async (req, res) => {
  try {
    const database = await getDb()
    await deleteUser(database, req.params.id, req.user.id)
    res.json({ ok: true })
  } catch (err) {
    res.status(400).json({ error: err.message || 'Failed to delete user' })
  }
})

app.get('/api/workspace', ...userGuard, async (req, res) => {
  try {
    if (!req.user?.id) {
      return res.status(401).json({ error: 'Unauthorized' })
    }
    const database = await getDb()
    res.json(await getWorkspaceForUser(database, req.user.id))
  } catch (err) {
    console.error('GET /api/workspace', err)
    res.status(500).json({ error: 'Failed to load workspace' })
  }
})

app.put('/api/workspace', ...userGuard, async (req, res) => {
  try {
    if (!req.user?.id) {
      return res.status(401).json({ error: 'Unauthorized' })
    }
    const { companies, activeCompanyId, expectedUpdatedAt } = req.body || {}
    try {
      assertWorkspacePayload(companies)
    } catch (err) {
      return res
        .status(err.status || 400)
        .json({ error: err.message || 'Invalid workspace' })
    }

    const database = await getDb()
    const saved = await saveWorkspaceForUser(
      database,
      req.user.id,
      { companies, activeCompanyId },
      expectedUpdatedAt,
    )
    res.json(saved)
  } catch (err) {
    if (err.status === 409) {
      return res.status(409).json({
        error: err.message,
        updatedAt: err.updatedAt ?? null,
      })
    }
    console.error('PUT /api/workspace', err)
    res.status(500).json({ error: 'Failed to save workspace' })
  }
})

app.use(express.static(DIST))
app.get(/^(?!\/api).*/, (_req, res) => {
  res.sendFile(path.join(DIST, 'index.html'), (err) => {
    if (err) res.status(404).end()
  })
})

// Bind all interfaces for Railway / Render / Docker
const server = app.listen(PORT, '0.0.0.0', async () => {
  try {
    await getDb()
    console.log(`TimeSwap listening on http://0.0.0.0:${PORT}`)
  } catch (err) {
    console.error('Failed to connect MongoDB', err)
    process.exit(1)
  }
})

async function shutdown() {
  try {
    await client?.close()
  } finally {
    process.exit(0)
  }
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

server.on('error', (err) => {
  console.error(err)
  process.exit(1)
})
