/**
 * Browser half of dsh-session-purge for DSH 0.4.
 *
 * Adds "permanently delete this Session" to the Session row and Session header
 * context menus, confirms the intent in a modal, and calls the authenticated
 * Host purge route. Live Sessions are offered a "delete on next start" queue
 * because a live Agent cannot be torn down by a third-party plugin.
 *
 * Only React and ReactDOM from the shared client module table are required;
 * the dialog and its controls are local components styled with host theme
 * tokens instead of importing the volatile ui-primitives package.
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-purge',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports

    var React = require('react')
    var createPortal = require('react-dom').createPortal
    var h = React.createElement

    var NS = 'session-purge'
    var ROUTE = '/api/session.purge'
    var CONFIRM = 'purge'

    var zh = {
      'menu.purge': '永久删除会话…',
      'dialog.title': '永久删除会话',
      'dialog.warning': '将彻底删除会话「{title}」（{id}）。',
      'dialog.detail': '会话日志与运行记录会从磁盘移除，此操作无法撤销。附件对象默认保留。',
      'dialog.cascade': '同时删除它的全部子会话（子代理）',
      'dialog.typeHint': '输入 {phrase} 以确认',
      'dialog.placeholder': '在此输入确认文本',
      'dialog.cancel': '取消',
      'dialog.confirm': '永久删除',
      'dialog.running': '正在删除会话…',
      'dialog.done': '会话已从磁盘永久删除。',
      'dialog.live': '该会话在本次运行中已打开，无法立即删除。可以加入清理队列，在下次启动 DeepSeek Harness 时自动彻底删除。',
      'dialog.queue': '加入清理队列',
      'dialog.queued': '已加入清理队列，重启 DeepSeek Harness 后会彻底删除。',
      'dialog.close': '关闭',
      'dialog.retry': '重试',
      'dialog.failed': '删除失败：{message}',
      'dialog.liveTitle': '无法立即删除',
      'dialog.doneTitle': '删除完成',
      'dialog.queuedTitle': '已加入队列',
    }
    var en = {
      'menu.purge': 'Permanently delete Session…',
      'dialog.title': 'Permanently delete Session',
      'dialog.warning': 'Session "{title}" ({id}) will be permanently deleted.',
      'dialog.detail': 'Its log and run records are removed from disk. This cannot be undone. Attachment objects are kept by default.',
      'dialog.cascade': 'Also delete every sub-Session (subagent child)',
      'dialog.typeHint': 'Type {phrase} to confirm',
      'dialog.placeholder': 'Type the confirmation text',
      'dialog.cancel': 'Cancel',
      'dialog.confirm': 'Delete permanently',
      'dialog.running': 'Deleting the Session…',
      'dialog.done': 'The Session was permanently removed from disk.',
      'dialog.live': 'This Session is live in the current run, so it cannot be deleted now. You can queue it for deletion on the next start of DeepSeek Harness.',
      'dialog.queue': 'Queue for next start',
      'dialog.queued': 'Queued. It will be permanently deleted after DeepSeek Harness restarts.',
      'dialog.close': 'Close',
      'dialog.retry': 'Retry',
      'dialog.failed': 'Delete failed: {message}',
      'dialog.liveTitle': 'Cannot delete now',
      'dialog.doneTitle': 'Deleted',
      'dialog.queuedTitle': 'Queued',
    }

    /** Minimal observable snapshot store consumed by the slot hook binding. */
    function createSnapshotStore(initial) {
      var state = initial
      var listeners = new Set()
      return {
        getSnapshot: function () { return state },
        subscribe: function (listener) {
          listeners.add(listener)
          return function () { listeners.delete(listener) }
        },
        set: function (next) {
          state = next
          listeners.forEach(function (listener) {
            try { listener() } catch (error) { /* one view must not break other subscribers */ }
          })
        },
      }
    }

    var INITIAL = { open: false, sessionId: '', title: '', phase: 'confirm', message: '', busy: false }

    /** Browser state machine for one pending destructive confirmation. */
    function PurgeController(refresh) {
      this.store = createSnapshotStore(INITIAL)
      this.refresh = refresh
    }

    PurgeController.prototype.snapshot = function () {
      return this.store.getSnapshot()
    }

    PurgeController.prototype.patch = function (partial) {
      this.store.set(Object.assign({}, this.store.getSnapshot(), partial))
    }

    PurgeController.prototype.open = function (sessionId, title) {
      this.store.set({ open: true, sessionId: String(sessionId), title: title || '', phase: 'confirm', message: '', busy: false })
    }

    PurgeController.prototype.dismiss = function () {
      if (this.snapshot().busy) return
      this.store.set(INITIAL)
    }

    PurgeController.prototype.back = function () {
      this.patch({ phase: 'confirm', message: '', busy: false })
    }

    PurgeController.prototype.submit = function (includeDescendants, queueOnly) {
      var self = this
      var state = this.snapshot()
      if (!state.open || state.busy) return Promise.resolve()
      this.patch({ busy: true, phase: 'running', message: '' })
      return fetch(ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: state.sessionId,
          confirm: CONFIRM,
          includeDescendants: includeDescendants === true,
          queueOnly: queueOnly === true,
        }),
      }).then(function (response) {
        return response.json().catch(function () { return null }).then(function (payload) {
          if (response.ok) {
            if (payload && payload.restartRequired) {
              self.patch({ busy: false, phase: 'queued', message: '' })
            } else {
              self.patch({ busy: false, phase: 'done', message: '' })
              if (self.refresh) {
                try { Promise.resolve(self.refresh()).catch(function () {}) } catch (error) { /* refresh is best-effort */ }
              }
            }
            return
          }
          if (response.status === 409 && payload && payload.code === 'session/live') {
            self.patch({ busy: false, phase: 'live', message: '' })
            return
          }
          self.patch({ busy: false, phase: 'error', message: (payload && payload.message) || ('HTTP ' + response.status) })
        })
      }).catch(function (error) {
        self.patch({ busy: false, phase: 'error', message: String((error && error.message) || error) })
      })
    }

    var CSS = [
      '.dsh-session-purge-root { pointer-events: auto; position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center; padding: max(24px, var(--dsh-frame-overlay-top, 24px)) 24px; }',
      '.dsh-session-purge-mask { position: absolute; inset: var(--dsh-frame-chrome-top, 0px) 0 0; backdrop-filter: var(--dsw-mask-blur); }',
      ".dsh-session-purge-mask::after { content: ''; position: absolute; inset: 0; background: var(--dsw-alias-bg-mask-1); }",
      '.dsh-session-purge-dialog { box-sizing: border-box; position: relative; z-index: 1; display: flex; flex-direction: column; gap: 20px; width: min(380px, 100%); padding: 0 0 24px; overflow: hidden; border: 0; border-radius: var(--dsw-radius-panel, 12px); background: var(--dsw-alias-bg-layer-2); box-shadow: var(--dsw-elevation-prominent); color: var(--dsw-alias-label-primary); }',
      '.dsh-session-purge-dialog:focus { outline: none; }',
      '.dsh-session-purge-content { display: flex; flex-direction: column; width: 100%; }',
      '.dsh-session-purge-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 22px 24px 12px; }',
      '.dsh-session-purge-title { display: flex; align-items: flex-start; gap: 8px; margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; color: var(--dsw-alias-label-primary); }',
      '.dsh-session-purge-warning-icon { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; margin-top: 3px; border-radius: 50%; background: var(--dsw-alias-state-warn-primary); color: var(--dsw-alias-label-primary-foreground); font-size: 12px; font-weight: 700; line-height: 1; }',
      '.dsh-session-purge-close { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 0; border: none; border-radius: var(--dsw-radius-sm, 6px); background: transparent; cursor: pointer; color: var(--dsw-alias-label-secondary); font-size: 20px; line-height: 1; }',
      '.dsh-session-purge-body { display: flex; flex-direction: column; min-width: 0; margin-top: 8px; padding: 0 24px; }',
      '.dsh-session-purge-footer { display: flex; align-items: center; justify-content: flex-end; gap: 8px; padding: 0 24px; }',
      '.dsh-session-purge-btn { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; gap: 4px; height: 36px; padding: 0 14px; border: none; border-radius: var(--dsw-radius-md, 8px); cursor: pointer; font: inherit; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-primary); background: transparent; }',
      '.dsh-session-purge-btn:disabled { cursor: not-allowed; opacity: 0.4; }',
      '.dsh-session-purge-btn-primary { background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); }',
      '.dsh-session-purge-btn-outline { border: 0.5px solid transparent; box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsh-button-outline-color, var(--dsw-alias-border-l3)); }',
      '@media (hover: hover) { .dsh-session-purge-btn-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); } .dsh-session-purge-btn-outline:hover:not(:disabled), .dsh-session-purge-close:hover { background: var(--dsw-alias-interactive-bg-hover); } }',
      '.dsh-session-purge-input { width: 100%; box-sizing: border-box; padding: 8px 10px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l3); background: transparent; color: inherit; font: inherit; }',
    ].join('\n')

    /** Theme-token button, local to this plugin so no volatile primitive import is needed. */
    function PurgeButton(props) {
      var variant = props.variant === 'primary' ? 'dsh-session-purge-btn-primary' : 'dsh-session-purge-btn-outline'
      return h('button', {
        type: 'button',
        className: 'dsh-session-purge-btn ' + variant,
        disabled: props.disabled === true,
        onClick: props.onClick,
      }, props.children)
    }

    /**
     * Local modal: portal to body, focus the first control, trap Tab, close on
     * Escape or mask click, and restore the invoking focus on unmount.
     */
    function PurgeModal(props) {
      var dialogRef = React.useRef(null)
      var restoreRef = React.useRef(null)
      var closeRef = React.useRef(props.onClose)
      closeRef.current = props.onClose

      React.useEffect(function () {
        if (!props.open) return undefined
        var doc = document
        var dialog = dialogRef.current
        restoreRef.current = doc.activeElement
        var focusable = 'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]'
        var initial = dialog === null ? null : (dialog.querySelector('[data-modal-autofocus]') || dialog.querySelector(focusable) || dialog)
        if (initial !== null && typeof initial.focus === 'function') initial.focus()

        function onKeyDown(event) {
          if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return
          if (event.key === 'Escape' && !event.shiftKey) {
            event.preventDefault()
            if (!event.repeat) closeRef.current()
            return
          }
          if (event.key !== 'Tab' || dialog === null) return
          var items = Array.prototype.slice.call(dialog.querySelectorAll(focusable)).filter(function (item) { return !item.disabled })
          if (items.length === 0) {
            event.preventDefault()
            dialog.focus()
            return
          }
          var first = items[0]
          var last = items[items.length - 1]
          var active = doc.activeElement
          if (active === dialog || !dialog.contains(active)) {
            event.preventDefault()
            ;(event.shiftKey ? last : first).focus()
            return
          }
          if (!event.shiftKey && active === last) {
            event.preventDefault()
            first.focus()
          } else if (event.shiftKey && active === first) {
            event.preventDefault()
            last.focus()
          }
        }

        doc.addEventListener('keydown', onKeyDown)
        return function () {
          doc.removeEventListener('keydown', onKeyDown)
          var previous = restoreRef.current
          if (previous && typeof previous.focus === 'function' && previous.isConnected !== false) previous.focus()
        }
      }, [props.open])

      if (!props.open) return null

      var title = h('h2', { className: 'dsh-session-purge-title' },
        props.tone === 'warning' ? h('span', { className: 'dsh-session-purge-warning-icon', 'aria-hidden': true }, '!') : null,
        props.title,
      )
      var body = h('div', { className: 'dsh-session-purge-content' },
        h('div', { className: 'dsh-session-purge-header' },
          title,
          h('button', {
            type: 'button',
            className: 'dsh-session-purge-close',
            'aria-label': props.closeLabel,
            onClick: function () { props.onClose() },
          }, h('span', { 'aria-hidden': true }, '×')),
        ),
        h('div', { className: 'dsh-session-purge-body' }, props.children),
      )
      var overlay = h('div', { className: 'dsh-session-purge-root' },
        h('style', { dangerouslySetInnerHTML: { __html: CSS } }),
        h('div', {
          className: 'dsh-session-purge-mask',
          'aria-hidden': true,
          onClick: function () { props.onClose() },
        }),
        h('div', {
          ref: dialogRef,
          tabIndex: -1,
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': props.title,
          className: 'dsh-session-purge-dialog',
        }, body, props.footer === undefined ? null : h('div', { className: 'dsh-session-purge-footer' }, props.footer)),
      )
      if (typeof document === 'undefined' || !document.body) return overlay
      return createPortal(overlay, document.body)
    }

    var styles = {
      body: { display: 'grid', gap: '12px', lineHeight: 1.6 },
      warning: { margin: 0, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      detail: { margin: 0, color: 'var(--dsw-alias-label-secondary)' },
      field: { display: 'grid', gap: '8px' },
      label: { display: 'flex', gap: '8px', alignItems: 'flex-start' },
      hint: { margin: 0, color: 'var(--dsw-alias-label-secondary)', fontSize: '0.92em' },
      error: { margin: 0, color: 'var(--dsh-danger-color, #e05a5a)' },
      footer: { display: 'flex', gap: '8px', justifyContent: 'flex-end' },
    }

    var controllerRef = null

    /** Confirmation phrase: the displayed title when it is short, else DELETE. */
    function confirmationPhrase(state) {
      var title = String(state.title || '').trim()
      return title.length > 0 && title.length <= 64 ? title : 'DELETE'
    }

    /** Modal body and footer for the current phase. */
    function PurgeDialog(props) {
      var state = props.useSessionPurge(function (value) { return value })
      var t = props.t
      var typedState = React.useState('')
      var typed = typedState[0]
      var setTyped = typedState[1]
      var cascadeState = React.useState(false)
      var cascade = cascadeState[0]
      var setCascade = cascadeState[1]

      React.useEffect(function () {
        setTyped('')
        setCascade(false)
      }, [state.sessionId, state.open])

      if (!state.open) return null

      var phrase = confirmationPhrase(state)
      var ready = typed.trim() === phrase && state.busy !== true
      var onConfirm = function () {
        if (!ready) return
        controllerRef.submit(cascade, false)
      }
      var footer
      if (state.phase === 'confirm') {
        footer = h('div', { style: styles.footer },
          h(PurgeButton, { variant: 'outline', onClick: props.dismiss }, t('dialog.cancel')),
          h(PurgeButton, { variant: 'primary', disabled: !ready, onClick: onConfirm }, t('dialog.confirm')),
        )
      } else if (state.phase === 'running') {
        footer = h('div', { style: styles.footer },
          h(PurgeButton, { variant: 'outline', disabled: true }, t('dialog.cancel')),
        )
      } else if (state.phase === 'live') {
        footer = h('div', { style: styles.footer },
          h(PurgeButton, { variant: 'outline', onClick: props.dismiss }, t('dialog.cancel')),
          h(PurgeButton, { variant: 'primary', onClick: function () { controllerRef.submit(cascade, true) } }, t('dialog.queue')),
        )
      } else if (state.phase === 'error') {
        footer = h('div', { style: styles.footer },
          h(PurgeButton, { variant: 'outline', onClick: props.dismiss }, t('dialog.close')),
          h(PurgeButton, { variant: 'primary', onClick: function () { controllerRef.back() } }, t('dialog.retry')),
        )
      } else {
        footer = h('div', { style: styles.footer },
          h(PurgeButton, { variant: 'primary', onClick: props.dismiss }, t('dialog.close')),
        )
      }

      var body
      if (state.phase === 'confirm') {
        body = h('div', { style: styles.body },
          h('p', { style: styles.warning }, t('dialog.warning', { title: state.title || state.sessionId, id: state.sessionId })),
          h('p', { style: styles.detail }, t('dialog.detail')),
          h('label', { style: styles.label },
            h('input', {
              type: 'checkbox',
              checked: cascade,
              onChange: function (event) { setCascade(event.target.checked) },
            }),
            h('span', null, t('dialog.cascade')),
          ),
          h('div', { style: styles.field },
            h('p', { style: styles.hint }, t('dialog.typeHint', { phrase: phrase })),
            h('input', {
              className: 'dsh-session-purge-input',
              value: typed,
              'data-modal-autofocus': '',
              'aria-label': t('dialog.typeHint', { phrase: phrase }),
              placeholder: t('dialog.placeholder'),
              onChange: function (event) { setTyped(event.target.value) },
              onKeyDown: function (event) {
                if (event.key === 'Enter' && !(event.nativeEvent && event.nativeEvent.isComposing)) onConfirm()
              },
            }),
          ),
        )
      } else if (state.phase === 'running') {
        body = h('div', { style: styles.body }, h('p', { style: styles.detail }, t('dialog.running')))
      } else if (state.phase === 'live') {
        body = h('div', { style: styles.body }, h('p', { style: styles.detail }, t('dialog.live')))
      } else if (state.phase === 'error') {
        body = h('div', { style: styles.body },
          h('p', { style: styles.error, role: 'alert' }, t('dialog.failed', { message: state.message || '' })),
        )
      } else if (state.phase === 'queued') {
        body = h('div', { style: styles.body }, h('p', { style: styles.detail }, t('dialog.queued')))
      } else {
        body = h('div', { style: styles.body }, h('p', { style: styles.detail }, t('dialog.done')))
      }

      var title = state.phase === 'live'
        ? t('dialog.liveTitle')
        : state.phase === 'done' ? t('dialog.doneTitle')
          : state.phase === 'queued' ? t('dialog.queuedTitle')
            : t('dialog.title')

      return h(PurgeModal, {
        open: true,
        tone: 'warning',
        title: title,
        closeLabel: t('dialog.cancel'),
        onClose: props.dismiss,
        footer: footer,
      }, body)
    }

    function apply(ctx) {
      var clientSessions

      function titleOf(target) {
        if (target && typeof target.displayTitle === 'string' && target.displayTitle.length > 0) return target.displayTitle
        try {
          var listing = clientSessions && clientSessions.list ? clientSessions.list.getSnapshot() : undefined
          var summary = listing && listing.byId ? listing.byId[target.sessionId] : undefined
          if (summary && typeof summary.displayTitle === 'string' && summary.displayTitle.length > 0) return summary.displayTitle
          return summary && typeof summary.title === 'string' ? summary.title : ''
        } catch (error) {
          return ''
        }
      }

      function refresh() {
        return clientSessions && typeof clientSessions.refresh === 'function' ? clientSessions.refresh() : undefined
      }

      var controller = new PurgeController(refresh)
      controllerRef = controller

      ctx.inject(['sessions'], function (scope) {
        clientSessions = scope.sessions
      })

      ctx.effect(function () {
        return ctx.locale.register(NS, { zh: zh, en: en })
      }, 'session-purge: dictionaries')

      var t = ctx.locale.bind(NS)

      ctx.slots.inject('shell.overlay', function () {
        return ctx.slots.register({
          name: 'shell.overlay',
          id: 'session-purge',
          locale: NS,
          inject: function () {
            return {
              hooks: { sessionPurge: controller.store },
              dismiss: function () { controller.dismiss() },
            }
          },
        }, PurgeDialog)
      })

      function contribute(target) {
        ctx.effect(function () {
          return ctx.contextMenus.register({
            id: 'session-purge.' + target,
            target: target,
            order: 900,
            observe: function () { return [controller.store] },
            resolve: function (value) {
              return [{
                id: 'purge',
                label: t('menu.purge'),
                danger: true,
                separatorBefore: true,
                disabled: controller.snapshot().busy,
                run: function () { controller.open(value.sessionId, titleOf(value)) },
              }]
            },
          })
        }, 'session-purge: ' + target + ' menu')
      }

      contribute('session')
      contribute('sessionHeader')
    }

    exports.name = 'session-purge'
    exports.inject = ['slots', 'locale', 'contextMenus']
    exports.apply = apply
    return module.exports
  },
})
