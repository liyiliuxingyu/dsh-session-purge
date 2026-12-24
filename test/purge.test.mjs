import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  apply,
  parsePurgeRequest,
  planTargets,
  PURGE_ROUTE,
} from '../lib/index.js'

/** One in-memory Session snapshot as the 0.4 persistence seam reports it. */
function snapshot(id) {
  return {
    header: { id, cwd: '.', isSeeded: false, version: 4, createdAt: Date.now() },
    revision: 1,
    location: { kind: 'jsonl', path: join('.', id, 'session.v4.jsonl.zstd') },
  }
}

/**
 * Build a Host context double covering the 0.4 services this plugin touches.
 * The persistence double reserves the write claim before delete and refuses to
 * delete a live Session, the same contract the shipped JSONL backend follows.
 */
function createHost({ live = [], records, snapshots = {}, home, canDelete = true, busy = [], deleteFailures = [] }) {
  const routes = new Map()
  const liveSet = new Set(live)
  const busySet = new Set(busy)
  const failedDeletes = new Set(deleteFailures)
  const holding = new Set()
  const state = { reserved: [], released: [], deleted: [], statCalls: [] }
  const headers = records === undefined
    ? Object.keys(snapshots).map(id => ({ id }))
    : records
  const persistence = {
    capabilities: () => ({ delete: canDelete }),
    async stat(id) {
      state.statCalls.push(id)
      return snapshots[id]
    },
    async reserveDeletion(id) {
      if (liveSet.has(id) || busySet.has(id) || holding.has(id)) {
        const error = new Error('Session "' + id + '" is already owned by an active write handle')
        error.name = 'SessionAlreadyOwnedError'
        throw error
      }
      if (!canDelete) {
        const error = new Error('SQLite Session persistence does not support deletion')
        error.code = 'SESSION_DELETE_UNSUPPORTED'
        throw error
      }
      let ended = false
      holding.add(id)
      state.reserved.push(id)
      return {
        async delete() {
          if (ended) throw new Error('the deletion reservation is already ended')
          if (failedDeletes.has(id)) throw new Error('simulated delete failure for ' + id)
          ended = true
          holding.delete(id)
          delete snapshots[id]
          state.deleted.push(id)
        },
        async release() {
          if (ended) return
          ended = true
          holding.delete(id)
          state.released.push(id)
        },
      }
    },
  }
  const ctx = {
    effect(callback) {
      const cleanup = callback()
      return () => { if (typeof cleanup === 'function') cleanup() }
    },
    get(name) {
      if (name === 'sessions') return { get: id => (liveSet.has(id) ? { id } : undefined) }
      if (name === 'agents') return { get: () => undefined }
      return undefined
    },
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route)
          return () => {}
        },
      },
    },
    sessionQuery: {
      listSessions: async () => headers.map(header => ({
        header: { ...header },
        live: header.live === true || liveSet.has(header.id),
        persisted: snapshots[header.id] !== undefined,
      })),
    },
    sessionPersistence: persistence,
  }
  apply(ctx, { home })
  return { routes, state, snapshots }
}

/** POST one purge request through the registered route. */
async function post(route, body) {
  const response = await route.fetch(new Request('http://127.0.0.1' + PURGE_ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
  return { status: response.status, body: await response.json() }
}

test('parsePurgeRequest validates intent and identity', () => {
  assert.deepEqual(parsePurgeRequest({ sessionId: 's-1', confirm: 'purge' }), {
    sessionId: 's-1', includeDescendants: false, queueOnly: false,
  })
  assert.equal(parsePurgeRequest({ sessionId: 's-1', confirm: 'purge', includeDescendants: true }).includeDescendants, true)
  assert.throws(() => parsePurgeRequest({ sessionId: 's-1' }), /explicit purge confirmation/)
  assert.throws(() => parsePurgeRequest({ sessionId: '../../etc', confirm: 'purge' }), /valid sessionId/)
  assert.throws(() => parsePurgeRequest(null), /JSON object/)
})

test('planTargets walks subagent children breadth-first and honors the cap', () => {
  const records = [
    { id: 'root' },
    { id: 'a', parent: 'root' },
    { id: 'b', parent: 'root' },
    { id: 'a1', parent: 'a' },
    { id: 'b1', parent: 'b' },
    { id: 'unrelated', parent: 'other' },
  ]
  assert.deepEqual(planTargets(records, 'root', false), ['root'])
  assert.deepEqual(planTargets(records, 'root', true), ['root', 'a', 'b', 'a1', 'b1'])
  assert.throws(() => planTargets(records, 'root', true, 3), /configured target limit/)
})

test('route deletes a cold Session and its subagent children through persistence reservations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-purge-route-'))
  const home = join(root, 'home')
  try {
    const snapshots = { root: snapshot('root'), child: snapshot('child') }
    const host = createHost({
      home,
      records: [
        { id: 'root', cwd: root, isSeeded: false, version: 4, createdAt: Date.now() },
        { id: 'child', cwd: root, parentSession: 'root', isSeeded: false, version: 4, createdAt: Date.now() },
      ],
      snapshots,
    })
    const answer = await post(host.routes.get(PURGE_ROUTE), {
      sessionId: 'root', confirm: 'purge', includeDescendants: true,
    })
    assert.equal(answer.status, 200)
    assert.deepEqual(answer.body.purged.sort(), ['child', 'root'])
    assert.deepEqual(answer.body.skipped, [])
    assert.equal(answer.body.attachments, 'kept')
    assert.deepEqual([...host.state.reserved].sort(), ['child', 'root'])
    assert.deepEqual([...host.state.deleted].sort(), ['child', 'root'])
    assert.equal(snapshots.root, undefined)
    assert.equal(snapshots.child, undefined)
    const audit = await readFile(join(home, 'session-purge-audit.jsonl'), 'utf8')
    assert.match(audit, /"action":"purge"/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('route refuses a live Session but can queue it for the next start', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-purge-live-'))
  const home = join(root, 'home')
  try {
    const snapshots = { root: snapshot('root') }
    const host = createHost({ home, live: ['root'], records: [{ id: 'root' }], snapshots })
    const route = host.routes.get(PURGE_ROUTE)
    const refused = await post(route, { sessionId: 'root', confirm: 'purge' })
    assert.equal(refused.status, 409)
    assert.equal(refused.body.code, 'session/live')
    assert.equal(refused.body.canQueue, true)
    assert.deepEqual(refused.body.live, ['root'])
    assert.equal(host.state.reserved.length, 0)

    const queued = await post(route, { sessionId: 'root', confirm: 'purge', queueOnly: true })
    assert.equal(queued.status, 202)
    assert.deepEqual(queued.body.queued, ['root'])
    assert.equal(queued.body.restartRequired, true)
    const pending = JSON.parse(await readFile(join(home, 'session-purge-pending.json'), 'utf8'))
    assert.deepEqual(pending.items.map(item => item.id), ['root'])
    assert.ok(snapshots.root !== undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('route reports unknown Sessions, missing stat snapshots, and unsupported backends', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-purge-err-'))
  const home = join(root, 'home')
  try {
    const missing = createHost({ home, snapshots: {} })
    const notFound = await post(missing.routes.get(PURGE_ROUTE), { sessionId: 'ghost', confirm: 'purge' })
    assert.equal(notFound.status, 404)
    assert.equal(notFound.body.code, 'session/not-found')

    const unsupported = createHost({ home, snapshots: { s1: snapshot('s1') }, canDelete: false })
    const refused = await post(unsupported.routes.get(PURGE_ROUTE), { sessionId: 's1', confirm: 'purge' })
    assert.equal(refused.status, 422)
    assert.equal(refused.body.code, 'backend/unsupported')
    assert.equal(unsupported.state.reserved.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('preflight keeps the cascade intact and releases earlier reservations when a writer wins the race', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-purge-race-'))
  const home = join(root, 'home')
  try {
    const snapshots = { root: snapshot('root'), child: snapshot('child') }
    const host = createHost({
      home,
      records: [{ id: 'root' }, { id: 'child', parentSession: 'root' }],
      snapshots,
      busy: ['child'],
    })
    const refused = await post(host.routes.get(PURGE_ROUTE), {
      sessionId: 'root', confirm: 'purge', includeDescendants: true,
    })
    assert.equal(refused.status, 409)
    assert.equal(refused.body.code, 'session/live')
    assert.deepEqual(refused.body.live, ['child'])
    assert.equal(refused.body.canQueue, true)
    assert.deepEqual(host.state.reserved, ['root'])
    assert.deepEqual(host.state.released, ['root'])
    assert.deepEqual(host.state.deleted, [])
    assert.ok(snapshots.root !== undefined)
    assert.ok(snapshots.child !== undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a failed delete returns purge/partial, audits the outcome, and releases the held reservation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-purge-partial-'))
  const home = join(root, 'home')
  try {
    const snapshots = { root: snapshot('root'), child: snapshot('child') }
    const host = createHost({
      home,
      records: [{ id: 'root' }, { id: 'child', parentSession: 'root' }],
      snapshots,
      deleteFailures: ['child'],
    })
    const answer = await post(host.routes.get(PURGE_ROUTE), {
      sessionId: 'root', confirm: 'purge', includeDescendants: true,
    })
    assert.equal(answer.status, 500)
    assert.equal(answer.body.code, 'purge/partial')
    assert.deepEqual(answer.body.purged, ['root'])
    assert.deepEqual(answer.body.skipped, [])
    assert.deepEqual(answer.body.failed.map(item => item.id), ['child'])
    assert.equal(snapshots.root, undefined)
    assert.ok(snapshots.child !== undefined)
    assert.ok(host.state.released.includes('child'))
    const audit = await readFile(join(home, 'session-purge-audit.jsonl'), 'utf8')
    assert.match(audit, /"action":"purge-partial"/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('boot drain removes queued Sessions before serving traffic', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-purge-drain-'))
  const home = join(root, 'home')
  try {
    const snapshots = { root: snapshot('root') }
    await mkdir(home, { recursive: true })
    await writeFile(join(home, 'session-purge-pending.json'), JSON.stringify({
      version: 1,
      items: [{ id: 'root', includeDescendants: false, requestedAt: new Date().toISOString() }],
    }))
    const host = createHost({
      home,
      records: [{ id: 'root', cwd: root, isSeeded: false, version: 4, createdAt: Date.now() }],
      snapshots,
    })
    const pendingPath = join(home, 'session-purge-pending.json')
    let remaining = -1
    for (let attempt = 0; attempt < 100; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 20))
      try {
        remaining = JSON.parse(await readFile(pendingPath, 'utf8')).items.length
      } catch {
        remaining = -1
      }
      if (remaining === 0) break
    }
    assert.equal(remaining, 0)
    assert.deepEqual(host.state.deleted, ['root'])
    assert.equal(snapshots.root, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
