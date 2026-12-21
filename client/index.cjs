/* DSH Desktop / Web Client Entry for dsh-agent-takeover
 * 1. Registers left-sidebar item ("跨端接力") in `sidebar.panellist`
 * 2. Registers paired full-bleed `main` panel backed by `/api/agent-takeover/ui`
 * 3. Bridges `dsh-takeover:launch` postMessage from the panel to open/start a live DSH conversation directly.
 */
;(function () {
  const PACKAGE_ID = 'dsh-agent-takeover'
  const PANEL_ID = 'agent-takeover'
  const PANEL_LABEL = '跨端接力'
  const UI_ENDPOINT = '/api/agent-takeover/ui'
  const LAUNCH_MSG_TYPE = 'dsh-takeover:launch'
  const LAUNCH_RESULT_TYPE = 'dsh-takeover:launch-result'

  async function handleLaunchOnClient(ctx, payload) {
    let sessionId = payload && payload.sessionId ? String(payload.sessionId) : ''
    let autoSent = Boolean(payload && payload.autoSent)
    const cwd = (payload && payload.cwd) || ''
    const title = (payload && payload.title) || PANEL_LABEL
    const markdown = (payload && payload.markdown) || ''

    const getService = (name) => (ctx && typeof ctx.get === 'function' ? ctx.get(name) : ctx && ctx[name])
    const uiWorkspace = getService('uiWorkspace')
    const layout = getService('layout')

    // The Host /api/launch owns session creation and prompt admission. The client
    // only reveals the created session and returns to the main conversation view.
    let opened = false
    if (sessionId && uiWorkspace && typeof uiWorkspace.openSession === 'function') {
      await uiWorkspace.openSession(sessionId)
      opened = true
    }

    let switchedToChat = false
    if (opened && layout && typeof layout.selectPanel === 'function') {
      layout.selectPanel(null)
      switchedToChat = true
    }

    return {
      ok: opened,
      sessionId,
      autoSent,
      switchedToChat,
    }
  }

  function createClientModule(requireFn) {
    const React = requireFn('react')

    function TakeoverSidebarIcon(props) {
      const size = (props && props.size) || 18
      return React.createElement(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.75,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        React.createElement('path', { d: 'M17 2l4 4-4 4' }),
        React.createElement('path', { d: 'M3 11v-1a4 4 0 0 1 4-4h14' }),
        React.createElement('path', { d: 'M7 22l-4-4 4-4' }),
        React.createElement('path', { d: 'M21 13v1a4 4 0 0 1-4 4H3' }),
      )
    }

    function TakeoverMainPanel() {
      return React.createElement(
        'div',
        {
          style: {
            width: '100%',
            height: '100%',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
            background: '#faf9f6',
          },
        },
        React.createElement('iframe', {
          src: UI_ENDPOINT,
          title: PANEL_LABEL,
          style: {
            width: '100%',
            height: '100%',
            flex: 1,
            border: 0,
            display: 'block',
            background: '#faf9f6',
          },
        }),
      )
    }

    function apply(ctx) {
      if (!ctx || !ctx.slots) return

      const registerMain = () =>
        ctx.slots.register(
          {
            name: 'main',
            key: PANEL_ID,
          },
          TakeoverMainPanel,
        )

      const registerSidebar = () =>
        ctx.slots.register(
          {
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 45,
            label: PANEL_LABEL,
          },
          TakeoverSidebarIcon,
        )

      if (typeof ctx.slots.inject === 'function') {
        ctx.slots.inject('main', registerMain)
        ctx.slots.inject('sidebar.panellist', registerSidebar)
      } else {
        registerMain()
        registerSidebar()
      }

      // Listen for one-click launch events posted by the embedded panel iframe
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        const onMessage = async (event) => {
          const data = event && event.data
          if (event.origin !== window.location.origin || !data || data.type !== LAUNCH_MSG_TYPE) return
          if (
            !Array.from(document.querySelectorAll('iframe')).some(
              (frame) => frame.contentWindow === event.source && frame.getAttribute('src') === UI_ENDPOINT,
            )
          )
            return
          try {
            const res = await handleLaunchOnClient(ctx, data)
            if (event.source && typeof event.source.postMessage === 'function') {
              event.source.postMessage(
                { type: LAUNCH_RESULT_TYPE, requestId: data.requestId, ...res },
                event.origin,
              )
            }
          } catch (err) {
            if (event.source && typeof event.source.postMessage === 'function') {
              event.source.postMessage(
                {
                  type: LAUNCH_RESULT_TYPE,
                  requestId: data.requestId,
                  ok: false,
                  error: (err && err.message) || 'Launch failed',
                },
                event.origin,
              )
            }
          }
        }
        window.addEventListener('message', onMessage)
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => () => window.removeEventListener('message', onMessage))
        }
      }
    }

    return {
      name: 'agent-takeover-client',
      inject: ['slots'],
      apply,
      PANEL_ID,
      PANEL_LABEL,
      UI_ENDPOINT,
      LAUNCH_MSG_TYPE,
      LAUNCH_RESULT_TYPE,
      handleLaunchOnClient,
      TakeoverSidebarIcon,
      TakeoverMainPanel,
    }
  }

  if (
    typeof window !== 'undefined' &&
    window.__ModuleLoader__ &&
    typeof window.__ModuleLoader__.load === 'function'
  ) {
    window.__ModuleLoader__.load({
      id: PACKAGE_ID,
      factory: createClientModule,
    })
  } else if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      PACKAGE_ID,
      PANEL_ID,
      PANEL_LABEL,
      UI_ENDPOINT,
      LAUNCH_MSG_TYPE,
      LAUNCH_RESULT_TYPE,
      handleLaunchOnClient,
      createClientModule,
    }
  }
})()
