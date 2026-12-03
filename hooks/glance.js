// Plain JS, not TSX: the repo's typecheck has no `claude-code` types to check a mod against.
import {
  daemonPortFile,
  daemonPortFrom,
  feedGate,
  glance,
  isGlanceCommand,
  readBoardFrame,
  spawnFailure,
  splitSseFrames,
  tenazaHomeFrom,
} from '../src/glance.ts'

const PANE = 'tenaza-glance'
const RECONNECT_MS = 3000
// Stalls and lapsed holds are judged against the clock, so the view ages even when no frame arrives.
const TICK_MS = 5000

const GLYPH = { asks: '⚑', stalled: '⚠', waiting: '◐', working: '●' }
const COLOR = { asks: 'red', stalled: 'yellow', waiting: 'cyan', working: 'green' }
const WORD = { asks: 'pide', stalled: 'trabada', waiting: 'te espera', working: 'corriendo' }

let board
let feed = 'connecting'
let notice
const gate = feedGate()

export function register(on) {
  on('command.run', async ($, e, next) => {
    if (!isGlanceCommand(e)) return next(e)
    void holdFeed($)
    await $.ui.open({ id: PANE, title: 'Tenaza', focus: true, closeOnEscape: true })
    return {}
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    // A reload starts the module over while the pane stays open.
    void holdFeed($)
    const ui = $.ui.resolve(e)
    return ui.Box({ flexDirection: 'column', children: body($, ui, e.props.bodyColumns) })
  })

  // Otherwise the curl child and the timer run until Claude Code exits.
  on('ui.close', async ($, e, next) => {
    const result = await next(e)
    if (e.id === PANE) gate.stop()
    return result
  })
}

async function holdFeed($) {
  const signal = gate.start()
  if (signal === undefined) return
  board = undefined
  feed = 'connecting'
  const tick = $.clock.every(TICK_MS, () => {
    if (board) $.ui.invalidate('ui.render')
  })
  const stopped = new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
  const env = { TENAZA_HOME: await $.env.get('TENAZA_HOME'), HOME: await $.env.get('HOME') }
  const home = tenazaHomeFrom(env)
  while (!signal.aborted) {
    const port = daemonPortFrom(env, await $.fs.read(daemonPortFile(home)).catch(() => undefined))
    if (port !== undefined) await follow($, port, stopped)
    if (signal.aborted) break
    board = undefined
    feed = 'down'
    $.ui.invalidate('ui.render')
    await Promise.race([new Promise((resolve) => $.clock.after(RECONNECT_MS, resolve)), stopped])
  }
  tick.cancel()
}

// `$.http.fetch` buffers the whole body, and `/events` never ends, so a child curl holds the stream.
// Leaving the loop kills the child; `stopped` is what ends it while curl is silent.
async function follow($, port, stopped) {
  let rest = ''
  const chunks = $.process.spawn({ argv: ['curl', '-sN', `http://127.0.0.1:${port}/events`] })[Symbol.asyncIterator]()
  try {
    for (;;) {
      const next = await Promise.race([chunks.next(), stopped.then(() => ({ done: true }))])
      if (next.done) break
      const chunk = next.value
      if (chunk.stream !== 'stdout') continue
      const split = splitSseFrames(rest + chunk.text)
      rest = split.rest
      for (const data of split.data) {
        const frame = readBoardFrame(data)
        if (frame) {
          board = frame
          feed = 'live'
        }
      }
      $.ui.invalidate('ui.render')
    }
  } catch {
    // Thrown when curl is missing or fails to spawn.
  } finally {
    await chunks.return?.().catch(() => {})
  }
}

// Spawned, not run through the Bash tool, so the fence never sees the Glance's own `tenaza focus`.
// Stdout is never read: `tenaza open` prints its signed-in URL there.
async function act($, verb, args) {
  let failure
  try {
    const { exitCode, stderr } = await $.process.run(['tenaza', verb, ...args], { timeoutMs: 10_000 })
    failure = spawnFailure(verb, exitCode, stderr)
  } catch {
    failure = spawnFailure(verb, undefined, '')
  }
  notice = failure
  $.ui.invalidate('ui.render')
}

function body($, ui, columns) {
  if (!board) {
    const note = feed === 'down' ? 'El Daemon no está corriendo — reintento en 3 s.' : 'Conectando con el Daemon…'
    return [txt(ui, note, { dimColor: true }), blank(ui), txt(ui, 'esc cierra', { dimColor: true })]
  }
  const view = glance(board, new Date())
  const width = Math.min(22, Math.max(8, ...view.lines.map((line) => line.project.length)))
  const rows = view.lines.map((line, i) =>
    ui.Button({
      key: `line:${line.project}`,
      plain: true,
      ...(i === 0 ? { autoFocus: true } : {}),
      onPress: () => act($, 'focus', [line.focus]),
      children: [
        txt(ui, `${clip(line.project, width).padEnd(width)}  ${line.states.map((s) => GLYPH[s]).join('').padEnd(4)}  ${WORD[line.top]}`, {
          color: COLOR[line.top],
        }),
      ],
    }),
  )
  if (rows.length === 0) rows.push(txt(ui, 'Ninguna sesión viva.', { dimColor: true }))
  return [
    ...rows,
    blank(ui),
    inboxRow(ui, view.inbox),
    ...(notice ? [txt(ui, clip(notice, Math.max(8, columns ?? 120)), { color: 'red' })] : []),
    blank(ui),
    ui.Button({ key: 'open', hotkey: 'o', plain: true, label: 'abrir el Live surface', onPress: () => act($, 'open', []) }),
    txt(ui, '⚑ pide  ⚠ trabada  ◐ espera  ● corre  ·  enter enfoca  ·  esc cierra', { dimColor: true }),
  ]
}

function inboxRow(ui, { asks, pending }) {
  if (asks === 0 && pending === 0) return txt(ui, 'Bandeja vacía', { dimColor: true })
  const parts = []
  if (asks > 0) parts.push(txt(ui, `⚑ ${asks} ${asks === 1 ? 'pide' : 'piden'}`, { color: 'red' }))
  if (asks > 0 && pending > 0) parts.push(txt(ui, '  ·  ', { dimColor: true }))
  if (pending > 0) parts.push(txt(ui, `✉ ${pending} en la bandeja`, { color: 'yellow' }))
  return ui.Box({ flexDirection: 'row', children: parts })
}

const txt = (ui, text, props = {}) => ui.Text({ ...props, children: [text] })
const blank = (ui) => ui.Text({ children: [' '] })
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
