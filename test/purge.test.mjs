import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  apply,
  assertArtifactPath,
  parsePurgeRequest,
  planTargets,
  PURGE_ROUTE,
  removeSessionArtifact,
} from '../lib/index.js'

/** Build a Host context double covering the services this plugin touches. */
function createHost({ live = [], records = [], snapshots = {}, home }) {
  const routes = new Map()
  const ctx = {
    effect(callback) {
      const cleanup = callback()
      return () => { if (typeof cleanup === 'function') cleanup() }
    },
    get(name) {
      if (name === 'sessions') return { get: id => (live.includes(id) ? { id } : undefined) }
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
      listSessions: async () => records.map(record => ({ header: record })),
    },
    sessionPersistence: {
      stat: async (id) => {
        const snapshot = snapshots[id]
        if (snapshot === undefined) {
          const error = new Error('Session not found: ' + id)
          error.name = 'SessionPersistenceNotFoundError'
          throw error
        }
        return snapshot
      },
    },
  }
  apply(ctx, { home })
  return routes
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

/** Create one fake Session artifact directory and return its stat snapshot. */
async function artifact(root, id) {
  const directory = join(root, id)
  await mkdir(directory, { recursive: true })
  const logPath = join(directory, 'session.v4.jsonl.zstd')
  await writeFile(logPath, 'compressed-bytes', 'utf8')
  await writeFile(join(directory, 'session.lock'), '', 'utf8')
  return {
    header: { id, cwd: root, isSeeded: false, version: 4, createdAt: Date.now() },
    revision: 1,
    location: { kind: 'jsonl', path: logPath },
  }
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

test('assertArtifactPath accepts generation logs and rejects anything else', () => {
  assert.doesNotThrow(() => assertArtifactPath(join('C:', 'sessions', 'p', 'id', 'session.v4.jsonl.zstd')))
  assert.doesNotThrow(() => assertArtifactPath(join('C:', 'sessions', 'p', 'id', 'session.jsonl')))
  assert.throws(() => assertArtifactPath('relative/session.v4.jsonl.zstd'), /non-absolute/)
  assert.throws(() => assertArtifactPath(join('C:', 'sessions', 'p', 'id', 'notes.txt')), /unexpected Session artifact/)
  assert.throws(() => assertArtifactPath(join('C:', 'sessions', 'p', 'id', 'session.v4.jsonl.zstd.exe')), /unexpected Session artifact/)
})

test('removeSessionArtifact deletes logs and lock but preserves unrelated files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-purge-'))
  try {
    const directory = join(root, 'id')
    await mkdir(directory)
    const logPath = join(directory, 'session.v4.jsonl.zstd')
    await writeFile(logPath, 'log')
    await writeFile(join(directory, 'session.lock'), '')
    await writeFile(join(directory, 'notes.txt'), 'keep')
    const result = await removeSessionArtifact(logPath)
    assert.equal(result.removed, 2)
    await assert.rejects(stat(logPath))
    await assert.rejects(stat(join(directory, 'session.lock')))
    assert.equal((await stat(join(directory, 'notes.txt'))).size, 4)
    await rm(join(directory, 'notes.txt'))
    const again = await removeSessionArtifact(logPath)
    assert.equal(again.removed, 0)
    await assert.rejects(stat(directory))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('route permanently deletes a cold Session and its subagent children', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-purge-route-'))
  const home = join(root, 'home')
  try {
    const parent = await artifact(join(root, 'sessions'), 'root')
    const child = await artifact(join(root, 'sessions'), 'child')
    const routes = createHost({
      home,
      records: [
        { id: 'root', cwd: root, isSeeded: false, version: 4, createdAt: Date.now() },
        { id: 'child', cwd: root, parentSession: 'root', isSeeded: false, version: 4, createdAt: Date.now() },
      ],
      snapshots: { root: parent, child },
    })
    const answer = await post(routes.get(PURGE_ROUTE), {
      sessionId: 'root', confirm: 'purge', includeDescendants: true,
    })
    assert.equal(answer.status, 200)
    assert.deepEqual(answer.body.purged.sort(), ['child', 'root'])
    await assert.rejects(stat(parent.location.path))
    await assert.rejects(stat(child.location.path))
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
    const snapshot = await artifact(join(root, 'sessions'), 'root')
    const routes = createHost({ home, live: ['root'], snapshots: { root: snapshot } })
    const refused = await post(routes.get(PURGE_ROUTE), { sessionId: 'root', confirm: 'purge' })
    assert.equal(refused.status, 409)
    assert.equal(refused.body.code, 'session/live')
    assert.equal(refused.body.canQueue, true)

    const queued = await post(routes.get(PURGE_ROUTE), { sessionId: 'root', confirm: 'purge', queueOnly: true })
    assert.equal(queued.status, 202)
    const pending = JSON.parse(await readFile(join(home, 'session-purge-pending.json'), 'utf8'))
    assert.deepEqual(pending.items.map(item => item.id), ['root'])
    assert.equal((await stat(snapshot.location.path)).size > 0, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('route reports unknown Sessions and unsupported backends', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-purge-err-'))
  const home = join(root, 'home')
  try {
    const missing = createHost({ home })
    const notFound = await post(missing.get(PURGE_ROUTE), { sessionId: 'ghost', confirm: 'purge' })
    assert.equal(notFound.status, 404)
    assert.equal(notFound.body.code, 'session/not-found')

    const unsupported = createHost({
      home,
      snapshots: { s1: { header: { id: 's1' }, revision: 1 } },
    })
    const refused = await post(unsupported.get(PURGE_ROUTE), { sessionId: 's1', confirm: 'purge' })
    assert.equal(refused.status, 422)
    assert.equal(refused.body.code, 'backend/unsupported')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('boot drain removes queued Sessions before serving traffic', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-purge-drain-'))
  const home = join(root, 'home')
  try {
    const snapshot = await artifact(join(root, 'sessions'), 'root')
    await mkdir(home, { recursive: true })
    await writeFile(join(home, 'session-purge-pending.json'), JSON.stringify({
      version: 1,
      items: [{ id: 'root', includeDescendants: false, requestedAt: new Date().toISOString() }],
    }))
    createHost({
      home,
      records: [{ id: 'root', cwd: root, isSeeded: false, version: 4, createdAt: Date.now() }],
      snapshots: { root: snapshot },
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
    await assert.rejects(stat(snapshot.location.path))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
