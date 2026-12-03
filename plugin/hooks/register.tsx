import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { RemoteAssistBand as Band } from '../types'

// The marker of a remote session: a band above the prompt (REMOTE / LOCKED /
// SHARING, with the helper's latest action and its output under it), a
// status line and a [remote] mark on each prompt while helping, and a toast
// when a helper connects, approve all goes on or the other side ends the
// session.
//
// It learns the state two ways. This Claude session's own calls to the
// plugin's tools (tool.call, reading each result), and, while a session may
// be live, the live state file the plugin's MCP server writes:
// <StateDir>/support/live/<Claude Code's PID>.json (plugin/ra/live.py),
// polled every POLL_MS. Band state lives in $.state, so the band redraws
// when it changes.
//
// Peer names come from the other side. This module is the display
// boundary: a name is drawn only through cleanPeer (an allowlist, cut
// short) and in quotes, so it can't pass for the band's own words.

// NAME is the plugin's name: its MCP tools' prefix, its state directory and
// its slash command. The $.state reference below and
// types/index.d.ts carry it literally too.
const NAME = 'remote-assist'
const TOOL = `mcp__plugin_${NAME}_${NAME}__`

const POLL_MS = 2000
const MARK = '[remote]'
const MAX_PEER = 40
const MAX_REASON = 120
const MAX_OUT_LINES = 9
const MAX_OUT_COLUMNS = 160
const OUT_MARK = '│ '

const INITIAL: Band = {
  helper: 'none',
  helperPeer: '',
  locked: false,
  helperDone: false,
  host: 'none',
  hostPeer: '',
  hostAll: false,
  hostOut: '',
  hostQuiet: false,
  liveSeen: false,
}

const band = atom({ plugin: 'remote-assist', key: 'band' } as const, INITIAL, { shape: 'band-2' })

type Dollar = EngineInterface

/** One record of the live state file. */
type LiveRecord = {
  role: 'helper' | 'host'
  state: 'waiting' | 'connecting' | 'connected' | 'ended'
  peer: string
  reason: string
  approveAll: boolean
  output: string
}

/** What a change asks of the screen beyond the band: a toast. */
type Step = { band: Band; toast?: string }

// cleanPeer keeps only [A-Za-z0-9@._-] of a peer's self-declared name, cut
// to MAX_PEER. Anything else (spaces, punctuation, quotes, controls, escape
// sequences, other scripts) is dropped.
function cleanPeer(s: string): string {
  return s.replace(/[^A-Za-z0-9@._-]/g, '').slice(0, MAX_PEER)
}

function quoted(peer: string): string {
  return peer === '' ? '(unnamed)' : `"${peer}"`
}

// cleanReason keeps printable ASCII of an end reason (the server's own fixed
// words), cut to MAX_REASON.
function cleanReason(s: string): string {
  return s
    .replace(/[^\x20-\x7e]/g, '')
    .trim()
    .slice(0, MAX_REASON)
}

// cleanOutput keeps the first MAX_OUT_LINES lines of the helper's latest
// action and its output, each without control or format characters and cut
// to MAX_OUT_COLUMNS. It is drawn dim under the band, for the person only.
// Every line starts with a mark of ours (the action's ▶, then OUT_MARK), so
// no line of output can pass for the band's own words.
function cleanOutput(s: string): string {
  return s
    .split('\n', MAX_OUT_LINES)
    .map(l => l.replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, MAX_OUT_COLUMNS))
    .map((l, i) => (i === 0 ? (l.startsWith('▶ ') ? l : `▶ ${l}`) : OUT_MARK + l))
    .join('\n')
}

/** The band's one line, or undefined for no band. */
function bandText(b: Band): string | undefined {
  if (b.helper === 'connected') {
    return `● REMOTE · ${quoted(b.helperPeer)} · prompts act on their machine · /${NAME} disconnect`
  }
  if (b.locked) {
    return `● LOCKED · remote session ended · local tools are off · /${NAME} unlock`
  }
  if (b.host === 'waiting') {
    return '● SHARING · waiting for your helper · Esc stops'
  }
  if (b.host === 'connected') {
    return `● SHARING · ${quoted(b.hostPeer)} connected · Esc stops`
  }
  return undefined
}

function statusText(b: Band): string | undefined {
  return b.helper === 'connected' ? `[remote] ${quoted(b.helperPeer)}` : undefined
}

/** A shared session ended: a toast if it was showing, then no band. */
function endHost(b: Band, reason: string): Step {
  const r = cleanReason(reason)
  const toast = b.host === 'none' ? undefined : r === '' ? 'Remote session ended' : `Remote session ended: ${r}`
  return { band: { ...b, host: 'none', hostPeer: '', hostAll: false, hostOut: '', hostQuiet: true }, toast }
}

/** A helper session ended: LOCKED stays until an unlock succeeds. */
function endHelper(b: Band): Band {
  if (b.helper === 'connected') {
    return { ...b, helper: 'ended', helperDone: true }
  }
  if (b.helper === 'connecting') {
    return { ...b, helper: 'none' }
  }
  return b
}

// fromLive applies a read of the live file: rec, or null when it is missing.
function fromLive(b: Band, rec: LiveRecord | null): Step {
  if (rec === null) {
    if (!b.liveSeen) {
      return { band: b } // no link to the server: tool results only
    }
    // The server exited (or a share was replaced): whatever ran has ended.
    const out = endHelper({ ...b, liveSeen: false })
    return out.host === 'none' ? { band: out } : endHost(out, '')
  }
  b = { ...b, liveSeen: true }
  const peer = cleanPeer(rec.peer)
  if (rec.role === 'helper') {
    switch (rec.state) {
      case 'connecting':
        return { band: b.helperDone || b.helper === 'connected' ? b : { ...b, helper: 'connecting' } }
      case 'connected':
        return { band: b.helperDone ? b : { ...b, helper: 'connected', helperPeer: peer, locked: true } }
      case 'ended':
        // The other side ended it (our own disconnect is seen first, in its result).
        return { band: endHelper(b), toast: b.helper === 'connected' ? 'Remote session ended' : undefined }
    }
    return { band: b }
  }
  if (b.hostQuiet) {
    return { band: b }
  }
  switch (rec.state) {
    case 'waiting':
      return { band: { ...b, host: 'waiting', hostPeer: '', hostAll: false, hostOut: '' } }
    case 'connected':
      return {
        band: { ...b, host: 'connected', hostPeer: peer, hostAll: rec.approveAll, hostOut: rec.output === '' ? '' : cleanOutput(rec.output) },
        toast:
          b.host !== 'connected'
            ? `${quoted(peer)} connected`
            : rec.approveAll && !b.hostAll
              ? 'Approve all is on'
              : undefined,
      }
    case 'ended':
      return endHost(b, rec.reason)
  }
  return { band: b }
}

// The connect errors made only of the program's own words: a connect that
// failed with one of these left the session as it was (the hook, guard.py,
// removes the lock that connect caused); any other failed connect leaves it
// locked. A copy of guard.py's LOCAL_CONNECT_FAILURES, kept equal by
// tests/test_guard.py.
// BEGIN copy of guard.LOCAL_CONNECT_FAILURES
const LOCAL_CONNECT_TEXTS: readonly string[] = [
  "no session with that code: check it, or ask for a new one",
  "that code was already used: ask for a new one",
  "the other machine isn't connected yet: try again in a moment",
  "the relay is limiting connections: try again in a minute",
  "could not reach the relay",
  "wrong code: it is now used up, so ask for a new one",
  "not connected: they declined",
  "not connected: they didn't answer in time",
  "connect cancelled",
  "a code looks like 7-crossover-clockwork-pineapple",
  "the protection hook is not active: restart Claude Code (hooks must be enabled)",
]
// END copy of guard.LOCAL_CONNECT_FAILURES
const TOO_OLD_RE = /^this needs Claude Code [0-9.]+ or later \(this is [0-9.]+\): run `claude update`, then try again$/

function connectFailureIsLocal(t: string): boolean {
  return LOCAL_CONNECT_TEXTS.includes(t) || TOO_OLD_RE.test(t)
}

// The supporter tools after which the hook locks the session again, if it
// was unlocked (any remote tool but unlock; connect is refused by then).
const RELOCKS: readonly string[] = ['run', 'read_file', 'write_file', 'system_info', 'status', 'disconnect']

// fromCallStart applies the start of a call of tool (the bare tool name).
function fromCallStart(b: Band, tool: string): Band {
  if (tool === 'connect' && !b.helperDone && b.helper === 'none') {
    return { ...b, helper: 'connecting' }
  }
  return b
}

// fromDeny applies a call refused before it ran (a hook or the person).
function fromDeny(b: Band, tool: string): Band {
  return tool === 'connect' && b.helper === 'connecting' ? { ...b, helper: 'none' } : b
}

const HOST_ENDED = /Remote session ended(?:: (.*?))?\. \d+ actions? ran\./
// tools.NO_SESSION: no shared session is running.
const NO_SESSION = 'no session running'

// fromResult applies a call's result: text as the model read it.
function fromResult(b: Band, tool: string, isError: boolean, text: string): Step {
  if (b.helperDone && RELOCKS.includes(tool)) {
    b = { ...b, locked: true } // the hook locked the session again
  }
  switch (tool) {
    case 'connect': {
      if (isError) {
        if (b.helperDone) {
          // A session that has had its connection is refused any other
          // (by the hook, or the server, before it runs): the lock is as
          // it was, whatever words the refusal came in.
          return { band: b }
        }
        // A failure in other words than the program's own may carry remote
        // text: the hook keeps the session locked, so the band says so.
        const out = endHelper(b)
        return { band: connectFailureIsLocal(text.trim()) ? out : { ...out, locked: true } }
      }
      const m = /^Connected to (\S*)/.exec(text)
      const peer = b.helperPeer !== '' ? b.helperPeer : cleanPeer(m?.[1] ?? '')
      return { band: { ...b, helper: 'connected', helperPeer: peer, locked: true } }
    }
    case 'disconnect':
      return { band: isError ? b : { ...endHelper(b), locked: true, helperDone: true } }
    case 'status': {
      if (isError) {
        return { band: b }
      }
      const m = /^connected to (\S*)/.exec(text)
      if (m !== null && !b.helperDone) {
        const peer = b.helper === 'connected' && b.helperPeer !== '' ? b.helperPeer : cleanPeer(m[1] ?? '')
        return { band: { ...b, helper: 'connected', helperPeer: peer, locked: true } }
      }
      if (text.startsWith('not connected')) {
        return { band: endHelper(b) }
      }
      return { band: b }
    }
    case 'unlock':
      if (!isError && text.startsWith('Unlocked:')) {
        return { band: { ...b, locked: false, helper: b.helper === 'connected' ? b.helper : 'none' } }
      }
      return { band: b }
    case 'share':
      if (isError) {
        return { band: b }
      }
      if (/^Mode: in-session$/m.test(text)) {
        return { band: { ...b, host: 'waiting', hostPeer: '', hostAll: false, hostOut: '', hostQuiet: false } }
      }
      return { band: { ...b, host: 'none', hostPeer: '', hostAll: false, hostOut: '', hostQuiet: true } } // console mode
    case 'stop':
    case 'host_session': {
      if (b.host === 'none') {
        return { band: b }
      }
      const m = HOST_ENDED.exec(text)
      if (m !== null) {
        return endHost(b, m[1] ?? '')
      }
      if (text.startsWith(NO_SESSION)) {
        return endHost(b, '')
      }
      // Interrupted (Esc) or refused. With the live file, it says what
      // became of the session; without it, take the call's end as the
      // session's, unless the session is still being watched elsewhere.
      if (isError && !b.liveSeen && !text.includes('already watching')) {
        return endHost(b, '')
      }
      return { band: b }
    }
  }
  return { band: b }
}

// parseLive reads the live file's JSON; null when it isn't a record.
function parseLive(text: string): LiveRecord | undefined {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof v !== 'object' || v === null) {
    return undefined
  }
  const o = v as Record<string, unknown>
  const role = o.role
  const state = o.state
  if (role !== 'helper' && role !== 'host') {
    return undefined
  }
  if (state !== 'waiting' && state !== 'connecting' && state !== 'connected' && state !== 'ended') {
    return undefined
  }
  return {
    role,
    state,
    peer: typeof o.peer === 'string' ? o.peer : '',
    reason: typeof o.reason === 'string' ? o.reason : '',
    approveAll: o.approve_all === true,
    output: typeof o.output === 'string' ? o.output : '',
  }
}

function sameBand(a: Band, b: Band): boolean {
  return (Object.keys(a) as (keyof Band)[]).every(k => a[k] === b[k])
}

/** Whether the live file may still change what the band shows. */
function mayBeLive(b: Band): boolean {
  return b.helper === 'connecting' || b.helper === 'connected' || b.host !== 'none'
}

// Module state: a reload starts afresh (and stops the timer); the band
// state itself is in $.state and survives it.
let livePath: string | null | undefined // undefined: not looked up yet; null: no link
let timer: { cancel: () => void } | undefined
let polling = false
let lastStatus: string | undefined | null = null // null: never sent

async function findLivePath($: Dollar): Promise<string | null> {
  if (livePath !== undefined) {
    return livePath
  }
  const env = await $.process.hookEnv()
  const pid = env.CLAUDE_PID ?? ''
  if (!/^[0-9]+$/.test(pid) || Number(pid) <= 1) {
    livePath = null
    return null
  }
  // As name.StateDir: $XDG_STATE_HOME/<name> if set and not empty, else
  // $HOME/.local/state/<name>.
  const xdg = await $.env.get('XDG_STATE_HOME')
  const home = await $.env.get('HOME')
  const base = xdg !== undefined && xdg !== '' ? xdg : home !== undefined && home !== '' ? `${home}/.local/state` : ''
  livePath = base === '' ? null : `${base}/${NAME}/support/live/${pid}.json`
  return livePath
}

// readLive: the live file's record, null when it's missing, undefined
// when there's no link or the file isn't a record (no change).
async function readLive($: Dollar): Promise<LiveRecord | null | undefined> {
  const p = await findLivePath($)
  if (p === null) {
    return undefined
  }
  let text: string
  try {
    const got = await $.fs.read(p)
    text = typeof got === 'string' ? got : ''
  } catch {
    return null
  }
  return parseLive(text)
}

// apply runs change over the band state, then shows its toast and the
// status line it implies.
async function apply($: Dollar, change: (b: Band) => Step): Promise<Band> {
  let toast: string | undefined
  let next = await read($, band)
  const first = change(next)
  if (sameBand(first.band, next)) {
    toast = first.toast
  } else {
    next = await update($, band, b => {
      const s = change(b)
      toast = s.toast
      return s.band
    })
  }
  if (toast !== undefined) {
    $.ui.toast(toast)
  }
  const status = statusText(next)
  if (status !== lastStatus) {
    lastStatus = status
    $.ui.status(status)
  }
  return next
}

async function poll($: Dollar): Promise<void> {
  if (polling) {
    return
  }
  polling = true
  try {
    const rec = await readLive($)
    const b = rec === undefined ? await read($, band) : await apply($, s => fromLive(s, rec))
    syncPolling($, b)
  } finally {
    polling = false
  }
}

function startPolling($: Dollar): void {
  if (timer === undefined) {
    timer = $.clock.every(POLL_MS, () => {
      void poll($).catch(() => {})
    })
  }
}

function stopPolling(): void {
  timer?.cancel()
  timer = undefined
}

// syncPolling polls while a session may be live and the live file is
// linked; it stops once nothing is live (an ended record changes nothing).
function syncPolling($: Dollar, b: Band): void {
  if (mayBeLive(b) && livePath !== null) {
    startPolling($)
  } else {
    stopPolling()
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    try {
      syncPolling($, await read($, band))
    } catch {
      // the band falls back to tool results
    }
    return next(e)
  })

  // While helping, a prompt the person typed is marked: they see, in the
  // transcript, that it acted on the other machine. A slash command's line
  // can't be rewritten and stays as typed.
  on('prompt.submit', async ($, e, next) => {
    let remote = false
    try {
      const b = await read($, band)
      syncPolling($, b) // after a reload, which stops the timers
      remote = b.helper === 'connected'
    } catch {
      // as above
    }
    const typed = e.origin.kind === 'composer' && e.command === undefined && e.isMeta !== true
    return next(remote && typed && !e.text.startsWith(MARK) ? { ...e, text: `${MARK} ${e.text}` } : e)
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    const name = String(e.tool)
    if (!name.startsWith(TOOL)) {
      return next(e)
    }
    const tool = name.slice(TOOL.length)
    try {
      syncPolling($, await apply($, b => ({ band: fromCallStart(b, tool) })))
    } catch {
      // the call goes on whatever the band does
    }
    const ran = await next(e)
    try {
      if (ran.deny === undefined) {
        const isError = ran.isError === true
        const text = typeof ran.text === 'string' ? ran.text : ''
        await apply($, b => fromResult(b, tool, isError, text))
      } else {
        await apply($, b => ({ band: fromDeny(b, tool) }))
      }
      await poll($)
    } catch {
      // as above
    }
    return ran
  }).catch(($, e, next) => next(e))

  // The mark beside the prompt (the terminal's fullscreen layout, the
  // desktop's Code tab) while helping.
  on('ui.render', { component: 'BesidePrompt' }, async ($, e, next) => {
    const b = await read($, band)
    if (b.helper !== 'connected' || e.props.maxColumns < MARK.length) {
      return next(e)
    }
    const { Text } = $.ui.resolve(e)
    return (
      <Text backgroundColor="error" color="inverseText" bold>
        {MARK}
      </Text>
    )
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const b = await read($, band)
    const text = bandText(b)
    if (text === undefined) {
      return next(e)
    }
    const { Box, Text } = $.ui.resolve(e)
    if (b.helper === 'connected') {
      return (
        <Box>
          <Text backgroundColor="error" color="inverseText" bold>
            {text}
          </Text>
        </Box>
      )
    }
    if (b.locked) {
      return (
        <Box>
          <Text color="warning" dimColor>
            {text}
          </Text>
        </Box>
      )
    }
    // Sharing: the band, then the helper's latest action and its output.
    const out = b.hostOut === '' ? [] : b.hostOut.split('\n').slice(0, Math.max(0, e.props.maxRows - 1))
    return (
      <Box flexDirection="column">
        <Text color="warning" bold>
          {text}
        </Text>
        {out.map((line, i) => (
          <Text key={i} dimColor>
            {line === '' ? ' ' : line}
          </Text>
        ))}
      </Box>
    )
  })
}
