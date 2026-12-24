/**
 * Permanent Session deletion for the DeepSeek Harness Web UI.
 *
 * The Host half owns one authenticated route, the destructive deletion
 * routine, a durable "purge on next start" queue for Sessions that are live in
 * the current run, and an append-only audit trail. The browser half is
 * lib/client.js and contributes the Session context-menu entry and the
 * confirmation dialog.
 *
 * Design notes live in DESIGN.md beside this package.
 * @module dsh-session-purge
 */

import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const name = 'session-purge'
export const inject = ['connection', 'sessionQuery', 'sessionPersistence']

/** Authenticated Host route registered by this plugin. */
export const PURGE_ROUTE = '/api/session.purge'
/** Exact confirmation token a caller must echo; it only proves intent, not identity. */
export const PURGE_CONFIRMATION = 'purge'

const SESSION_ID_PATTERN = /^[A-Za-z0-9._:@-]{1,300}$/
const DEFAULT_MAX_TARGETS = 200
const MAX_BODY_BYTES = 64 * 1024

/** Stable failure carried to the HTTP boundary. */
export class PurgeError extends Error {
  /**
   * @param {string} code - stable machine code.
   * @param {string} message - sanitized operator message.
   * @param {number} status - HTTP status.
   * @param {Record<string, unknown>} [details] - extra response fields.
   */
  constructor(code, message, status, details = {}) {
    super(message)
    this.name = 'PurgeError'
    this.code = code
    this.status = status
    this.details = details
  }
}

/**
 * Mount the Host half.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {{ home?: string, audit?: boolean, maxTargets?: number }} [config] - plugin configuration.
 */
export function apply(ctx, config = {}) {
  const service = new SessionPurge(ctx, normalizeConfig(config))
  const connection = Reflect.get(ctx, 'connection')
  if (connection === undefined || typeof connection.fetch?.register !== 'function') {
    throw new Error('session-purge requires the Host connection service')
  }
  ctx.effect(() => connection.fetch.register({
    path: PURGE_ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: request => service.handle(request),
  }), 'session-purge: purge route')
  // Run before the browser can resume Sessions: a queued purge is a Session
  // that was live when it was requested, so it must be wiped while nothing
  // holds a write handle.
  ctx.effect(() => {
    void service.drainPending().catch((error) => {
      console.warn('[session-purge] queued purge drain failed:', messageOf(error))
    })
    return () => { service.closed = true }
  }, 'session-purge: queued purge drain')
}

/**
 * Resolve plugin configuration.
 * @param {{ home?: string, audit?: boolean, maxTargets?: number }} config - raw configuration.
 * @returns {{ home: string, audit: boolean, maxTargets: number }} resolved configuration.
 */
export function normalizeConfig(config = {}) {
  const value = config !== null && typeof config === 'object' ? config : {}
  const home = typeof value.home === 'string' && value.home.length > 0
    ? value.home
    : (process.env.DSH_HOME ?? join(homedir(), '.dsh'))
  return {
    home,
    audit: value.audit !== false,
    maxTargets: Number.isInteger(value.maxTargets) && value.maxTargets > 0
      ? value.maxTargets
      : DEFAULT_MAX_TARGETS,
  }
}

/**
 * Validate one route body.
 * @param {unknown} body - parsed JSON body.
 * @returns {{ sessionId: string, includeDescendants: boolean, queueOnly: boolean }} normalized request.
 * @throws {PurgeError} on any invalid field.
 */
export function parsePurgeRequest(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new PurgeError('request/invalid', 'The request body must be a JSON object.', 400)
  }
  const record = /** @type {Record<string, unknown>} */ (body)
  const sessionId = record.sessionId
  if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId) || sessionId.includes('..')) {
    throw new PurgeError('request/invalid', 'A valid sessionId is required.', 400)
  }
  if (record.confirm !== PURGE_CONFIRMATION) {
    throw new PurgeError('request/unconfirmed', 'The request must carry the explicit purge confirmation.', 400)
  }
  return {
    sessionId,
    includeDescendants: record.includeDescendants === true,
    queueOnly: record.queueOnly === true,
  }
}

/**
 * Compute the deletion set for one Session with optional subagent descendants.
 * @param {readonly { id: string, parent?: string }[]} records - corpus listing.
 * @param {string} rootId - selected Session.
 * @param {boolean} includeDescendants - whether to walk subagent children.
 * @param {number} maxTargets - hard cap.
 * @returns {string[]} root first, then breadth-first descendants.
 * @throws {PurgeError} when the cascade exceeds the cap.
 */
export function planTargets(records, rootId, includeDescendants, maxTargets = DEFAULT_MAX_TARGETS) {
  const targets = [rootId]
  if (!includeDescendants) return targets
  const children = new Map()
  for (const record of records) {
    if (record.parent === undefined || record.parent === null) continue
    const bucket = children.get(record.parent)
    if (bucket === undefined) children.set(record.parent, [record.id])
    else bucket.push(record.id)
  }
  const seen = new Set(targets)
  for (let cursor = 0; cursor < targets.length; cursor += 1) {
    for (const child of children.get(targets[cursor]) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      targets.push(child)
      if (targets.length > maxTargets) {
        throw new PurgeError('cascade/too-large', 'The Session cascade exceeds the configured target limit.', 413, { limit: maxTargets })
      }
    }
  }
  return targets
}

/** Host-side purge runtime: serialized mutations, pending queue, and audit log. */
class SessionPurge {
  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
   * @param {{ home: string, audit: boolean, maxTargets: number }} options - resolved configuration.
   */
  constructor(ctx, options) {
    this.ctx = ctx
    this.options = options
    this.pendingPath = join(options.home, 'session-purge-pending.json')
    this.auditPath = join(options.home, 'session-purge-audit.jsonl')
    this.chain = Promise.resolve()
    this.closed = false
  }

  /**
   * Serialize every mutation so a route request cannot interleave with a boot drain.
   * @template T
   * @param {() => Promise<T>} operation - mutation.
   * @returns {Promise<T>} operation result.
   */
  serial(operation) {
    const run = this.chain.then(operation, operation)
    this.chain = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * Answer one authenticated purge request.
   * @param {Request} request - Fetch request with a buffered JSON body.
   * @returns {Promise<Response>} JSON response.
   */
  async handle(request) {
    try {
      const text = await request.text()
      if (text.length > MAX_BODY_BYTES) {
        throw new PurgeError('request/too-large', 'The purge request body is too large.', 413)
      }
      let body
      try {
        body = text.length === 0 ? null : JSON.parse(text)
      } catch {
        throw new PurgeError('request/invalid', 'The request body is not valid JSON.', 400)
      }
      const input = parsePurgeRequest(body)
      const result = await this.serial(() => this.run(input))
      return jsonResponse(result.status, result.body)
    } catch (error) {
      if (error instanceof PurgeError) {
        return jsonResponse(error.status, { ok: false, code: error.code, message: error.message, ...error.details })
      }
      console.warn('[session-purge] purge failed:', messageOf(error))
      return jsonResponse(500, { ok: false, code: 'internal', message: 'Permanent delete failed.' })
    }
  }

  /**
   * Execute one validated request.
   * @param {{ sessionId: string, includeDescendants: boolean, queueOnly: boolean }} input - request.
   * @returns {Promise<{ status: number, body: Record<string, unknown> }>} response description.
   */
  async run(input) {
    if (input.queueOnly) {
      await this.assertKnown(input.sessionId)
      const queued = await this.enqueue([{
        id: input.sessionId,
        includeDescendants: input.includeDescendants,
      }])
      await this.audit({ action: 'enqueue', sessionId: input.sessionId, includeDescendants: input.includeDescendants })
      return { status: 202, body: { ok: true, queued, restartRequired: true } }
    }
    const plan = await this.plan(input.sessionId, input.includeDescendants)
    if (plan.live.length > 0) {
      return { status: 409, body: liveConflictBody(plan.live) }
    }
    const result = await this.execute(plan.targets)
    await this.audit({ action: 'purge', sessionId: input.sessionId, targets: plan.targets, purged: result.purged, skipped: result.skipped })
    return {
      status: 200,
      body: { ok: true, purged: result.purged, skipped: result.skipped, attachments: 'kept' },
    }
  }

  /**
   * Resolve the selected Session and its optional subagent descendants.
   * @param {string} sessionId - selected Session.
   * @param {boolean} includeDescendants - cascade toggle.
   * @returns {Promise<{ targets: string[], live: string[] }>} deletion set and live subset.
   */
  async plan(sessionId, includeDescendants) {
    /** @type {{ id: string, parent?: string, live?: boolean }[]} */
    let records = []
    try {
      const listed = await this.ctx.sessionQuery.listSessions()
      records = listed.map(record => ({
        id: String(record.header.id),
        parent: record.header.parentSession == null ? undefined : String(record.header.parentSession),
        live: record.live === true,
      }))
    } catch (error) {
      // A listing failure must not silently produce a partial cascade.
      throw new PurgeError('query/failed', 'The Session corpus could not be listed for cascade planning.', 500, { cause: messageOf(error) })
    }
    if (!records.some(record => record.id === sessionId)) {
      if (this.isLive(sessionId)) return { targets: [sessionId], live: [sessionId] }
      throw new PurgeError('session/not-found', 'The Session was not found.', 404)
    }
    const targets = planTargets(records, sessionId, includeDescendants, this.options.maxTargets)
    const byId = new Map(records.map(record => [record.id, record]))
    return { targets, live: targets.filter(id => byId.get(id)?.live === true || this.isLive(id)) }
  }

  /**
   * Verify one Session exists without listing the corpus.
   * @param {string} sessionId - candidate Session.
   * @returns {Promise<void>} resolves when the Session is live or stored.
   */
  async assertKnown(sessionId) {
    if (this.isLive(sessionId)) return
    try {
      // Since DSH 0.4, stat reports a missing Session as undefined (older
      // backends threw SessionPersistenceNotFoundError).
      const snapshot = await this.ctx.sessionPersistence.stat(sessionId)
      if (snapshot === undefined) throw new PurgeError('session/not-found', 'The Session was not found.', 404)
    } catch (error) {
      if (isNotFound(error)) throw new PurgeError('session/not-found', 'The Session was not found.', 404)
      throw error
    }
  }

  /**
   * Delete every planned Session through the persistence backend's deletion
   * reservation. Every reservation is taken before the first destructive call,
   * so a live or non-deletable target cannot produce a half-deleted cascade.
   * @param {string[]} targets - Session ids.
   * @returns {Promise<{ purged: string[], skipped: string[] }>} outcome per id.
   */
  async execute(targets) {
    const persistence = this.ctx.sessionPersistence
    const capabilities = typeof persistence.capabilities === 'function' ? persistence.capabilities() : undefined
    if (capabilities?.delete !== true) {
      throw new PurgeError('backend/unsupported', 'The active Session backend does not support permanent deletion.', 422)
    }
    /** @type {{ id: string, reservation?: { delete: () => Promise<void>, release: () => Promise<void> } }[]} */
    const prepared = []
    const skipped = []
    for (const id of targets) {
      // Re-check liveness immediately before taking the deletion reservation so
      // a Session resumed after planning is never deleted underneath its Agent.
      if (this.isLive(id)) throw liveConflictError([id])
      let snapshot
      try {
        snapshot = await persistence.stat(id)
      } catch (error) {
        if (isNotFound(error)) {
          skipped.push(id)
          continue
        }
        throw error
      }
      if (snapshot === undefined) {
        skipped.push(id)
        continue
      }
      prepared.push({ id })
    }
    try {
      for (const entry of prepared) {
        if (this.isLive(entry.id)) throw liveConflictError([entry.id])
        try {
          entry.reservation = await persistence.reserveDeletion(entry.id)
        } catch (error) {
          if (isAlreadyOwned(error)) throw liveConflictError([entry.id])
          if (isDeleteUnsupported(error)) {
            throw new PurgeError('backend/unsupported', 'The active Session backend does not support permanent deletion.', 422)
          }
          throw error
        }
      }
    } catch (error) {
      await releaseReservations(prepared)
      throw error
    }
    const purged = []
    const failed = []
    for (const entry of prepared) {
      try {
        await entry.reservation.delete()
        purged.push(entry.id)
      } catch (error) {
        failed.push({ id: entry.id, message: messageOf(error) })
      }
    }
    // delete() releases on success; release() is also a safe no-op afterwards
    // and releases a reservation whose delete() failed.
    await releaseReservations(prepared)
    if (failed.length > 0) {
      await this.audit({ action: 'purge-partial', purged, skipped, failed })
      throw new PurgeError('purge/partial', 'Some Sessions could not be permanently deleted.', 500, { purged, skipped, failed })
    }
    return { purged, skipped }
  }

  /**
   * Report whether a Session is live in this process.
   * @param {string} sessionId - candidate Session.
   * @returns {boolean} true when the runtime holds the Session or its Agent.
   */
  isLive(sessionId) {
    try {
      const sessions = this.ctx.get('sessions')
      if (sessions !== undefined && typeof sessions.get === 'function' && sessions.get(sessionId) !== undefined) return true
      const agents = this.ctx.get('agents')
      if (agents !== undefined && typeof agents.get === 'function' && agents.get(sessionId) !== undefined) return true
    } catch {
      // A partially composed runtime cannot prove the Session is cold.
      return true
    }
    return false
  }

  /**
   * Read the durable queue, quarantining a corrupt file instead of deleting it.
   * @returns {Promise<{ version: number, items: { id: string, includeDescendants: boolean, requestedAt?: string }[] }>} queue state.
   */
  async readPending() {
    let text
    try {
      text = await readFile(this.pendingPath, 'utf8')
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return { version: 1, items: [] }
      throw error
    }
    try {
      const parsed = JSON.parse(text)
      if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.items)) return { version: 1, items: [] }
      return {
        version: 1,
        items: parsed.items.filter(item => item !== null && typeof item === 'object' && typeof item.id === 'string'),
      }
    } catch {
      await rename(this.pendingPath, this.pendingPath + '.corrupt-' + Date.now()).catch(() => undefined)
      return { version: 1, items: [] }
    }
  }

  /**
   * Atomically replace the durable queue.
   * @param {{ version: number, items: object[] }} state - queue state.
   * @returns {Promise<void>} after the rename commits.
   */
  async writePending(state) {
    await mkdir(dirname(this.pendingPath), { recursive: true })
    const temporary = this.pendingPath + '.' + process.pid + '.' + Date.now() + '.tmp'
    await writeFile(temporary, JSON.stringify(state, null, 2) + '\n', 'utf8')
    await rename(temporary, this.pendingPath)
  }

  /**
   * Append Sessions to the durable queue, deduplicating by id.
   * @param {{ id: string, includeDescendants: boolean }[]} additions - requested entries.
   * @returns {Promise<string[]>} every queued id after the write.
   */
  async enqueue(additions) {
    const state = await this.readPending()
    const known = new Set(state.items.map(item => item.id))
    for (const addition of additions) {
      if (known.has(addition.id)) continue
      known.add(addition.id)
      state.items.push({ id: addition.id, includeDescendants: addition.includeDescendants === true, requestedAt: new Date().toISOString() })
    }
    await this.writePending(state)
    return state.items.map(item => item.id)
  }

  /**
   * Drain the durable queue at Host start, when no Session is live yet.
   * @returns {Promise<{ purged: string[], kept: string[] }>} drained ids.
   */
  async drainPending() {
    return this.serial(async () => {
      if (this.closed) return { purged: [], kept: [] }
      const state = await this.readPending()
      if (state.items.length === 0) return { purged: [], kept: [] }
      const kept = []
      const purged = []
      for (const item of state.items) {
        try {
          const plan = await this.plan(item.id, item.includeDescendants === true)
          if (plan.live.length > 0) {
            kept.push(item)
            continue
          }
          const result = await this.execute(plan.targets)
          purged.push(...result.purged, ...result.skipped)
        } catch (error) {
          if (error instanceof PurgeError && error.code === 'session/not-found') {
            purged.push(item.id)
            continue
          }
          kept.push(item)
          console.warn('[session-purge] queued purge kept for retry:', item.id, messageOf(error))
        }
      }
      await this.writePending({ version: 1, items: kept })
      await this.audit({ action: 'drain', purged, kept: kept.map(item => item.id) })
      return { purged, kept: kept.map(item => item.id) }
    })
  }

  /**
   * Append one audit record. Audit failure never blocks a purge, but it is
   * reported to the Host log.
   * @param {Record<string, unknown>} entry - action fields.
   * @returns {Promise<void>} always resolves.
   */
  async audit(entry) {
    if (!this.options.audit) return
    try {
      await mkdir(dirname(this.auditPath), { recursive: true })
      await appendFile(this.auditPath, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', 'utf8')
    } catch (error) {
      console.warn('[session-purge] audit write failed:', messageOf(error))
    }
  }
}

/**
 * @param {number} status - HTTP status.
 * @param {Record<string, unknown>} body - JSON body.
 * @returns {Response} JSON response with no caching.
 */
function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

/**
 * @param {unknown} error - any thrown value.
 * @returns {string} diagnostic text.
 */
function messageOf(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Release every reservation taken for a preflight or a completed delete.
 * A release failure is diagnostic only: the caller has already observed the
 * primary outcome, and release() is idempotent.
 * @param {{ id: string, reservation?: { release: () => Promise<void> } }[]} entries - prepared targets.
 * @returns {Promise<void>} always resolves.
 */
async function releaseReservations(entries) {
  for (const entry of entries) {
    if (entry.reservation === undefined) continue
    try {
      await entry.reservation.release()
    } catch (error) {
      console.warn('[session-purge] releasing deletion reservation failed:', entry.id, messageOf(error))
    }
  }
}

/**
 * @param {string[]} live - Session ids that still have an active writer.
 * @returns {Record<string, unknown>} the 409 response body.
 */
function liveConflictBody(live) {
  return {
    ok: false,
    code: 'session/live',
    message: 'The Session is live in this process, so it cannot be permanently deleted right now.',
    live,
    canQueue: true,
  }
}

/**
 * @param {string[]} live - Session ids that still have an active writer.
 * @returns {PurgeError} a 409 failure carrying the queueable live ids.
 */
function liveConflictError(live) {
  return new PurgeError('session/live', 'The Session became live before deletion started.', 409, { live, canQueue: true })
}

/**
 * @param {unknown} error - persistence failure.
 * @returns {boolean} true when another writer owns the Session.
 */
function isAlreadyOwned(error) {
  return /** @type {{ name?: string }} */ (error)?.name === 'SessionAlreadyOwnedError'
}

/**
 * @param {unknown} error - persistence failure.
 * @returns {boolean} true when the backend cannot delete Sessions.
 */
function isDeleteUnsupported(error) {
  return /** @type {{ code?: string }} */ (error)?.code === 'SESSION_DELETE_UNSUPPORTED'
}

/**
 * @param {unknown} error - persistence failure.
 * @returns {boolean} true for the backend's stable not-found failure.
 */
function isNotFound(error) {
  const candidate = /** @type {{ name?: string, code?: string }} */ (error)
  return candidate?.name === 'SessionPersistenceNotFoundError'
    || candidate?.code === 'SESSION_QUERY_SESSION_NOT_FOUND'
}
