import assert from 'node:assert/strict'
import test from 'node:test'

/** Minimal snapshot store matching the client service this bundle consumes. */
function createSnapshotStore(initial) {
  let state = initial
  const listeners = new Set()
  return {
    getSnapshot: () => state,
    set: (next) => { state = next; for (const listener of listeners) listener() },
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
  }
}

const react = {
  createElement: (type, props) => ({ type, props }),
  useState: (value) => [value, () => {}],
  useEffect: () => {},
  useRef: (value) => ({ current: value }),
}

function makeRequire() {
  return (name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: (node, container) => ({ node, container }) }
    throw new Error('unexpected require: ' + name)
  }
}

let factory
globalThis.window = { __ModuleLoader__: { load: (entry) => { factory = entry.factory } } }
await import('../lib/client.js')

/** Interpolate {name} placeholders like the shared locale service. */
function interpolate(text, params) {
  return String(text).replace(/\{(\w+)\}/g, (match, key) => (params && key in params ? String(params[key]) : match))
}

test('client bundle registers menus, overlay, and dictionaries', () => {
  assert.equal(typeof factory, 'function')
  const plugin = factory(makeRequire())
  assert.equal(typeof plugin.apply, 'function')

  const dictionaries = []
  const menus = []
  const overlays = []
  const fakeSessions = { refresh: async () => {}, list: createSnapshotStore({ byId: { s1: { displayTitle: 'My chat', title: 'My chat' } } }) }

  const ctx = {
    effect(callback) { const cleanup = callback(); return () => { if (typeof cleanup === 'function') cleanup() } },
    inject(_services, callback) { callback({ sessions: fakeSessions }) },
    locale: {
      register(namespace, value) { dictionaries.push({ namespace, value }); return () => {} },
      bind(namespace) {
        return (key, params) => interpolate(dictionaries.find(entry => entry.namespace === namespace).value.zh[key], params)
      },
    },
    slots: {
      inject(_name, callback) { callback() },
      register(definition, component) { overlays.push({ definition, component }); return () => {} },
    },
    contextMenus: {
      register(definition) { menus.push(definition); return () => {} },
    },
  }

  plugin.apply(ctx)
  assert.deepEqual(menus.map(menu => menu.target).sort(), ['session', 'sessionHeader'])
  assert.equal(overlays.length, 1)
  assert.equal(overlays[0].definition.locale, 'session-purge')
  assert.equal(dictionaries[0].value.zh['menu.purge'], '永久删除会话…')

  const sessionMenu = menus.find(menu => menu.target === 'session')
  const actions = sessionMenu.resolve({ sessionId: 's1', displayTitle: 'My chat' })
  assert.equal(actions.length, 1)
  assert.equal(actions[0].danger, true)
  assert.equal(actions[0].label, '永久删除会话…')

  actions[0].run()
  const injected = overlays[0].definition.inject()
  assert.equal(injected.hooks.sessionPurge.getSnapshot().open, true)
  assert.equal(injected.hooks.sessionPurge.getSnapshot().title, 'My chat')
  assert.equal(typeof injected.hooks.sessionPurge.subscribe, 'function')

  const headerMenu = menus.find(menu => menu.target === 'sessionHeader')
  const headerActions = headerMenu.resolve({ sessionId: 's1' })
  headerActions[0].run()
  assert.equal(injected.hooks.sessionPurge.getSnapshot().title, 'My chat')

  actions[0].run()
  injected.dismiss()
  assert.equal(injected.hooks.sessionPurge.getSnapshot().open, false)
  assert.equal(injected.hooks.sessionPurge.getSnapshot().sessionId, '')
})
