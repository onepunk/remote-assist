// The hooks module's state (hooks/register.tsx): what the band above the
// prompt draws from, kept in $.state so the band redraws when it changes.

/** The helper side: this Claude session connected to someone else's machine. */
export type RemoteAssistHelper = 'none' | 'connecting' | 'connected' | 'ended'

/** The host side: this Claude session's machine is shared (in-session mode). */
export type RemoteAssistHost = 'none' | 'waiting' | 'connected'

export type RemoteAssistBand = {
  helper: RemoteAssistHelper
  /** The helper's peer, already cleaned for display (cleanPeer). */
  helperPeer: string
  /** Local tools are off: the helper side ran, and no unlock has succeeded since. */
  locked: boolean
  /** The helper session is over: a live record saying otherwise is stale. */
  helperDone: boolean
  host: RemoteAssistHost
  /** The host's peer, already cleaned for display. */
  hostPeer: string
  /** Approve all is on in the shared session. */
  hostAll: boolean
  /** The helper's latest action and the first lines of its output, cleaned (cleanOutput). */
  hostOut: string
  /** The last shared session ended: its live records are ignored until a new share. */
  hostQuiet: boolean
  /** The live state file was read since it last went missing. */
  liveSeen: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'remote-assist': { band: Shaped<RemoteAssistBand> }
  }
}
