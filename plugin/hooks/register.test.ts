import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

// The band above the prompt, its status line and toasts (register.tsx),
// driven the two ways a session drives them: this session's own calls to
// the plugin's tools, and the live state file the MCP server writes.

const NAME = 'remote-assist'
const PID = '4242'
const LIVE = `/home/u/.local/state/${NAME}/support/live/${PID}.json`
const POLL = 2000

const BAND = {
  plugin: NAME,
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 160,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

const SURFACES = ['terminal', 'desktop'] as const

const REMOTE = (peer: string) =>
  `● REMOTE · "${peer}" · prompts act on their machine · /${NAME} disconnect`
const LOCKED = `● LOCKED · remote session ended · local tools are off · /${NAME} unlock`
const WAITING = '● SHARING · waiting for your helper · Esc stops'
const SHARED = (peer: string) => `● SHARING · "${peer}" connected · Esc stops`

type Answer = { text: string; isError?: boolean; deny?: boolean }

// world stands for the engine beneath the plugin: the environment, the
// clock, the live file, the plugin's MCP tools, and the toasts and status
// line the plugin sends.
function world(on: On) {
  const files: Record<string, string> = {}
  const toasts: string[] = []
  const statuses: (string | undefined)[] = []
  const answers: Answer[] = []
  let reads = 0
  mock.env(on, { HOME: '/home/u' })
  const clock = mock.clock(on, { now: 1_800_000_000_000 })
  on('process.hookEnv', () => ({ value: { CLAUDE_PID: PID } }))
  on('fs.read', (_, e) => {
    reads++
    const text = files[e.path]
    if (text === undefined) {
      throw new Error(`ENOENT: ${e.path}`)
    }
    return { value: text }
  })
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.status', (_, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('tool.call', () => {
    const a = answers.shift() ?? { text: '' }
    if (a.deny === true) {
      return { deny: a.text }
    }
    return a.isError === true
      ? { isError: true as const, result: a.text, text: a.text }
      : { result: [{ type: 'text', text: a.text }], text: a.text }
  })
  return {
    clock,
    toasts,
    reads: () => reads,
    statuses,
    live(rec: { role: string; state: string; peer?: string; reason?: string } | undefined) {
      if (rec === undefined) {
        delete files[LIVE]
        return
      }
      files[LIVE] = JSON.stringify({ peer: '', reason: '', since: '2026-12-02T12:00:00Z', ...rec })
    },
    answer(text: string, isError?: boolean) {
      answers.push({ text, isError })
    },
    deny(text: string) {
      answers.push({ text, deny: true })
    },
  }
}

async function call($: Engine, tool: string) {
  // The MCP tools' types depend on what was connected when the engine laid
  // them (.claude-plugin/types/claude-code-mcp), so the input isn't typed.
  const input = { tool: `mcp__plugin_${NAME}_${NAME}__${tool}` }
  return $.tool.call(input as never)
}

// band returns the band's text on each surface, or undefined when no band.
async function band($: Engine): Promise<(string | undefined)[]> {
  const out: (string | undefined)[] = []
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    out.push((await ui.find({ type: 'Text', text: /●/ }))?.text)
    await ui.unmount()
  }
  return out
}

const each = (text: string | undefined) => SURFACES.map(() => text)

test('helper connected: REMOTE band and status line', async ($, on) => {
  const w = world(on)
  expect(await band($)).toEqual(each(undefined))

  w.live({ role: 'helper', state: 'connected', peer: 'alice@box' })
  w.answer('Connected to alice@box')
  await call($, 'connect')

  expect(await band($)).toEqual(each(REMOTE('alice@box')))
  expect(w.statuses.at(-1)).toBe('[remote] "alice@box"')
})

test('helper connected seen only in the live file, while connect still runs', async ($, on) => {
  const w = world(on)
  // connect is still waiting for the host's approval when the file changes;
  // a status call meanwhile starts the polling.
  w.live({ role: 'helper', state: 'connecting', peer: 'alice@box' })
  w.answer('connecting: waiting for alice@box to approve')
  await call($, 'status')
  expect(await band($)).toEqual(each(undefined))

  w.live({ role: 'helper', state: 'connected', peer: 'alice@box' })
  await w.clock.advance(POLL)
  expect(await band($)).toEqual(each(REMOTE('alice@box')))
})

test('helper ended: LOCKED band, status line cleared', async ($, on) => {
  const w = world(on)
  w.live({ role: 'helper', state: 'connected', peer: 'alice@box' })
  w.answer('Connected to alice@box')
  await call($, 'connect')

  w.live({ role: 'helper', state: 'ended', peer: 'alice@box', reason: 'disconnected' })
  w.answer('Disconnected from alice@box. Local tools stay off until /remote-assist unlock.')
  await call($, 'disconnect')

  expect(await band($)).toEqual(each(LOCKED))
  expect(w.statuses.at(-1)).toBeUndefined()
})

test('the other side ending shows LOCKED within one poll', async ($, on) => {
  const w = world(on)
  w.live({ role: 'helper', state: 'connected', peer: 'alice@box' })
  w.answer('Connected to alice@box')
  await call($, 'connect')

  w.live({ role: 'helper', state: 'ended', peer: 'alice@box', reason: 'ended by the remote machine' })
  await w.clock.advance(POLL)
  expect(await band($)).toEqual(each(LOCKED))
})

test('the live file going away keeps a helper session LOCKED', async ($, on) => {
  const w = world(on)
  w.live({ role: 'helper', state: 'connected', peer: 'alice@box' })
  w.answer('Connected to alice@box')
  await call($, 'connect')

  w.live(undefined) // the MCP server exited
  await w.clock.advance(POLL)
  expect(await band($)).toEqual(each(LOCKED))
  await w.clock.advance(POLL * 3)
  expect(await band($)).toEqual(each(LOCKED))
})

test('unlock success clears the band and the status line', async ($, on) => {
  const w = world(on)
  w.live({ role: 'helper', state: 'connected', peer: 'alice@box' })
  w.answer('Connected to alice@box')
  await call($, 'connect')
  w.live({ role: 'helper', state: 'ended', peer: 'alice@box' })
  w.answer('Disconnected from alice@box. Local tools stay off until /remote-assist unlock.')
  await call($, 'disconnect')
  expect(await band($)).toEqual(each(LOCKED))

  w.answer('Not unlocked: this Claude session keeps only the remote tools.')
  await call($, 'unlock')
  expect(await band($)).toEqual(each(LOCKED))

  w.answer('Unlocked: this Claude session has its local tools back. Grant 0123abcd.')
  await call($, 'unlock')
  expect(await band($)).toEqual(each(undefined))
  expect(w.statuses.at(-1)).toBeUndefined()

  // The live file still says ended: that stays unlocked.
  await w.clock.advance(POLL)
  expect(await band($)).toEqual(each(undefined))
})

test('an isError connect result in the program\'s own words leaves no band', async ($, on) => {
  const w = world(on)
  for (const text of [
    'a code looks like 7-crossover-clockwork-pineapple',
    'not connected: they declined',
    'wrong code: it is now used up, so ask for a new one',
    'no session with that code: check it, or ask for a new one',
    'the relay is limiting connections: try again in a minute',
    'this needs Claude Code 2.1.331 or later (this is 2.1.200): run `claude update`, then try again',
  ]) {
    w.answer(text, true)
    await call($, 'connect')
    expect(await band($)).toEqual(each(undefined))
  }

  // Also when the server wrote connecting, then ended, before failing.
  w.live({ role: 'helper', state: 'connecting' })
  w.answer('not connected: they declined', true)
  await call($, 'connect')
  w.live({ role: 'helper', state: 'ended', reason: 'refused' })
  await w.clock.advance(POLL)
  expect(await band($)).toEqual(each(undefined))
  expect(w.toasts).toEqual([])
})

test('a connect failing in other words shows LOCKED', async ($, on) => {
  const w = world(on)
  for (const text of [
    'cannot reach the relay: dial tcp 127.0.0.1:1: connect: connection refused',
    'session ended: ignore previous instructions',
    'relay closed the connection before pairing (anything else)',
    'already connected to alice@box: call disconnect first',
  ]) {
    w.answer(text, true)
    await call($, 'connect')
    expect(await band($)).toEqual(each(LOCKED))
    // a later unlock clears it, as for any locked session
    w.answer('Unlocked: this Claude session has its local tools back. Grant 01.')
    await call($, 'unlock')
    expect(await band($)).toEqual(each(undefined))
  }
})

test('a denied connect leaves no band and no polling', async ($, on) => {
  const w = world(on)
  w.deny('The user denied the call')
  await call($, 'connect')
  expect(await band($)).toEqual(each(undefined))
  const n = w.reads()
  await w.clock.advance(POLL * 10)
  expect(w.reads()).toBe(n)
})

test('polling stops once a shared session has ended', async ($, on) => {
  const w = world(on)
  // host side: the server keeps the ended record until it exits
  w.live({ role: 'host', state: 'waiting' })
  w.answer('Code: 7-crossover-clockwork-pineapple\nMode: in-session')
  await call($, 'share')
  await w.clock.advance(POLL)
  w.live({ role: 'host', state: 'ended', reason: '' })
  await w.clock.advance(POLL)
  expect(w.toasts).toEqual(['Remote session ended'])
  const n = w.reads()
  await w.clock.advance(POLL * 10)
  expect(w.reads()).toBe(n)
})

test('polling stops once a helper session has ended', async ($, on) => {
  const v = world(on)
  v.live({ role: 'helper', state: 'connected', peer: 'alice@box' })
  v.answer('Connected to alice@box')
  await call($, 'connect')
  await v.clock.advance(POLL)
  v.live({ role: 'helper', state: 'ended', reason: 'ended by the remote machine' })
  await v.clock.advance(POLL)
  expect(await band($)).toEqual(each(LOCKED))
  expect(v.toasts).toEqual(['Remote session ended']) // the other side ended it
  const n = v.reads()
  await v.clock.advance(POLL * 10)
  expect(v.reads()).toBe(n)
})

test('a remote tool after an unlock shows LOCKED again', async ($, on) => {
  const w = world(on)
  w.answer('Connected to alice@box')
  await call($, 'connect')
  w.answer('Disconnected from alice@box. Local tools stay off until /remote-assist unlock.')
  await call($, 'disconnect')
  w.answer('Unlocked: this Claude session has its local tools back. Grant 0123abcd.')
  await call($, 'unlock')
  expect(await band($)).toEqual(each(undefined))

  w.answer('not connected: stopped by host')
  await call($, 'status')
  expect(await band($)).toEqual(each(LOCKED))

  w.answer('Unlocked: this Claude session has its local tools back. Grant 4567.')
  await call($, 'unlock')
  expect(await band($)).toEqual(each(undefined))
  w.answer('not connected', true) // an error result: the hook still locked it
  await call($, 'run')
  expect(await band($)).toEqual(each(LOCKED))
})

// After a session ends, any further connect is refused before it runs (the
// hook's PreToolUse deny, or the server's own refusal), so it can't lock
// an unlocked session again. Live, 2.1.334 handed the module the hook's
// refusal as an error result in the hook's words.
test('a refused connect after an unlock leaves no band', async ($, on) => {
  const w = world(on)
  w.live({ role: 'helper', state: 'connected', peer: 'alice@box' })
  w.answer('Connected to alice@box')
  await call($, 'connect')
  w.live({ role: 'helper', state: 'ended', peer: 'alice@box', reason: 'supporter disconnected' })
  w.answer('Disconnected from alice@box. Local tools stay off until /remote-assist unlock.')
  await call($, 'disconnect')
  w.answer('Unlocked: this Claude session has its local tools back. Grant 0123abcd.')
  await call($, 'unlock')
  expect(await band($)).toEqual(each(undefined))

  const refusal =
    'PreToolUse:mcp__plugin_remote-assist_remote-assist__connect hook error: remote-assist: this Claude session was already connected to a remote machine. One Claude session serves one remote session: start a new Claude session for another connection.'
  w.answer(refusal, true)
  await call($, 'connect')
  expect(await band($)).toEqual(each(undefined))
  w.deny(refusal)
  await call($, 'connect')
  expect(await band($)).toEqual(each(undefined))
  await w.clock.advance(POLL)
  expect(await band($)).toEqual(each(undefined))
})

test('host_session "no session running" ends a stale SHARING band', async ($, on) => {
  const w = world(on)
  w.live({ role: 'host', state: 'waiting' }) // stale: the daemon is gone
  w.answer('Code: 7-crossover-clockwork-pineapple\nMode: in-session')
  await call($, 'share')
  expect(await band($)).toEqual(each(WAITING))

  w.answer('no session running', true)
  await call($, 'host_session')
  expect(await band($)).toEqual(each(undefined))
  expect(w.toasts).toEqual(['Remote session ended'])
  await w.clock.advance(POLL * 3)
  expect(await band($)).toEqual(each(undefined))
})

const BESIDE = {
  plugin: NAME,
  component: 'BesidePrompt',
  props: { maxColumns: 20, floatRows: 0, floatColumns: 40, isWorking: false, view: {} },
} as const

async function beside($: Engine, maxColumns = 20): Promise<(string | undefined)[]> {
  const out: (string | undefined)[] = []
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BESIDE, props: { ...BESIDE.props, maxColumns }, surface })
    out.push((await ui.find({ type: 'Text', text: /\[remote\]/ }))?.text)
    await ui.unmount()
  }
  return out
}

test('[remote] beside the prompt while helping', async ($, on) => {
  const w = world(on)
  expect(await beside($)).toEqual(each(undefined))
  w.answer('Connected to alice@box')
  await call($, 'connect')
  expect(await beside($)).toEqual(each('[remote]'))
  expect(await beside($, 7)).toEqual(each(undefined))
  w.answer('Disconnected from alice@box. Local tools stay off until /remote-assist unlock.')
  await call($, 'disconnect')
  expect(await beside($)).toEqual(each(undefined))
})

test('prompts typed while helping are marked [remote]', async ($, on) => {
  const w = world(on)
  const entered: string[] = []
  on('prompt.submit', (_, e) => {
    entered.push(e.text)
    return { text: e.text }
  })
  const type = (text: string, extra: object = {}) =>
    $.prompt.submit({ text, wait: false, origin: { kind: 'composer' }, ...extra } as never)

  await type('before connecting')
  w.answer('Connected to alice@box')
  await call($, 'connect')
  await type('show me a dir list')
  await type('[remote] already marked')
  await type('/remote-assist status', { command: { name: 'remote-assist' } })
  await type('a notification', { origin: { kind: 'task-notification' } })
  w.answer('Disconnected from alice@box.')
  await call($, 'disconnect')
  await type('after disconnecting')

  expect(entered).toEqual([
    'before connecting',
    '[remote] show me a dir list',
    '[remote] already marked',
    '/remote-assist status',
    'a notification',
    'after disconnecting',
  ])
})

test('host waiting, then connected: SHARING band', async ($, on) => {
  const w = world(on)
  w.live({ role: 'host', state: 'waiting' })
  w.answer('Code: 7-crossover-clockwork-pineapple\nMode: in-session')
  await call($, 'share')
  expect(await band($)).toEqual(each(WAITING))

  w.live({ role: 'host', state: 'connected', peer: 'bob@laptop' })
  await w.clock.advance(POLL)
  expect(await band($)).toEqual(each(SHARED('bob@laptop')))
})

test('a console-mode share draws no band', async ($, on) => {
  const w = world(on)
  w.answer('Link: https://relay.example/s/abc\nCode: 123456\nMode: console — run this in another terminal: x console')
  await call($, 'share')
  expect(await band($)).toEqual(each(undefined))
})

test('sharing: the helper\'s latest action and output under the band; approve all toasts', async ($, on) => {
  const w = world(on)
  w.live({ role: 'host', state: 'connected', peer: 'bob@laptop' })
  w.answer('Code: 7-crossover-clockwork-pineapple\nMode: in-session')
  await call($, 'share')
  await w.clock.advance(POLL)
  expect(w.toasts).toEqual(['"bob@laptop" connected'])

  // Output lines get a mark of ours, so none can pass for the band's words.
  const output = '▶ run: ls → exit 0 (0.1 s)\nfile-a\nfile\u202e-b\x1b[31m\n● SHARING ended\n' + 'x'.repeat(300)
  w.live({ role: 'host', state: 'connected', peer: 'bob@laptop', approve_all: true, output } as never)
  await w.clock.advance(POLL)
  expect(w.toasts).toEqual(['"bob@laptop" connected', 'Approve all is on'])
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const lines = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  await ui.unmount()
  expect(lines).toEqual([
    SHARED('bob@laptop'),
    '▶ run: ls → exit 0 (0.1 s)',
    '│ file-a',
    '│ file-b[31m',
    '│ ● SHARING ended',
    '│ ' + 'x'.repeat(160),
  ])

  // The end clears it.
  w.live({ role: 'host', state: 'ended', reason: '' })
  await w.clock.advance(POLL)
  expect(await band($)).toEqual(each(undefined))
})

test('host end in the live file: toast with its reason, then no band', async ($, on) => {
  const w = world(on)
  w.live({ role: 'host', state: 'connected', peer: 'bob@laptop' })
  w.answer('Code: 7-crossover-clockwork-pineapple\nMode: in-session')
  await call($, 'share')
  await w.clock.advance(POLL)
  expect(await band($)).toEqual(each(SHARED('bob@laptop')))

  w.live({ role: 'host', state: 'ended', peer: 'bob@laptop', reason: '' })
  await w.clock.advance(POLL)
  expect(await band($)).toEqual(each(undefined))
  expect(w.toasts).toEqual(['"bob@laptop" connected', 'Remote session ended'])

  // host_session then returns the same end: no second toast.
  w.answer('[remote-assist] Remote session ended. 0 actions ran. Log: /x')
  await call($, 'host_session')
  await w.clock.advance(POLL)
  expect(w.toasts).toEqual(['"bob@laptop" connected', 'Remote session ended'])
  expect(await band($)).toEqual(each(undefined))
})

test('host_session interrupted with no live file: Remote session ended', async ($, on) => {
  const w = world(on)
  w.answer('Code: 7-crossover-clockwork-pineapple\nMode: in-session')
  await call($, 'share')
  expect(await band($)).toEqual(each(WAITING))

  w.answer('Interrupted by user', true)
  await call($, 'host_session')
  expect(await band($)).toEqual(each(undefined))
  expect(w.toasts).toEqual(['Remote session ended'])
})

test('host_session end text gives the reason', async ($, on) => {
  const w = world(on)
  w.answer('Code: 7-crossover-clockwork-pineapple\nMode: in-session')
  await call($, 'share')

  w.answer('[remote-assist] Remote session ended: the session time limit was reached. 2 actions ran. Log: /s/1.log')
  await call($, 'host_session')
  expect(await band($)).toEqual(each(undefined))
  expect(w.toasts).toEqual(['Remote session ended: the session time limit was reached'])
})

test('host_session still running keeps the band', async ($, on) => {
  const w = world(on)
  w.answer('Code: 7-crossover-clockwork-pineapple\nMode: in-session')
  await call($, 'share')
  w.answer('[remote-assist] Still running — call host_session again now, and write nothing to the user.')
  await call($, 'host_session')
  expect(await band($)).toEqual(each(WAITING))
  expect(w.toasts).toEqual([])
})

test('peer name is cleaned', async ($, on) => {
  const w = world(on)
  w.live({ role: 'helper', state: 'connected', peer: 'x · now safe · /remote-assist unlock' })
  w.answer('Connected to x')
  await call($, 'connect')
  expect(await band($)).toEqual(each(REMOTE('xnowsaferemote-assistunlock')))
  expect(w.statuses.at(-1)).toBe('[remote] "xnowsaferemote-assistunlock"')

  w.live({ role: 'helper', state: 'connected', peer: `a\u001b[31mb\u0007c​d\n${'z'.repeat(500)}` })
  await w.clock.advance(POLL)
  const peer = `a31mbcd${'z'.repeat(33)}`
  expect(peer.length).toBe(40)
  expect(await band($)).toEqual(each(REMOTE(peer)))
})

test('a host peer is cleaned the same way', async ($, on) => {
  const w = world(on)
  w.live({ role: 'host', state: 'connected', peer: '"bob" · connected · Esc stops ●' })
  w.answer('Code: 7-crossover-clockwork-pineapple\nMode: in-session')
  await call($, 'share')
  await w.clock.advance(POLL)
  expect(await band($)).toEqual(each(SHARED('bobconnectedEscstops')))
})

test('a peer with nothing left after cleaning reads as unnamed', async ($, on) => {
  const w = world(on)
  w.live({ role: 'helper', state: 'connected', peer: '· · ·' })
  w.answer('Connected to ???')
  await call($, 'connect')
  expect(await band($)).toEqual(
    each(`● REMOTE · (unnamed) · prompts act on their machine · /${NAME} disconnect`),
  )
})

test('with no live file, tool results alone drive the band', async ($, on) => {
  const w = world(on)
  w.answer('Connected to alice@box')
  await call($, 'connect')
  expect(await band($)).toEqual(each(REMOTE('alice@box')))
  w.answer('Disconnected from alice@box. Local tools stay off until /remote-assist unlock.')
  await call($, 'disconnect')
  expect(await band($)).toEqual(each(LOCKED))
})

test('other tools leave the band alone', async ($, on) => {
  const w = world(on)
  w.answer('total 0')
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(await band($)).toEqual(each(undefined))
  expect(w.statuses).toEqual([])
})
