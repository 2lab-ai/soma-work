/**
 * `@soma/remote-node` — the wire of a remote execution node (#1526, ADR 0004): frames, the frame channel over a
 * WebSocket, and the node-side executor that runs the CLI. The main daemon and the node agent both load it, so it
 * loads nothing of the main side (no other `@soma/*` package, no env-paths) and no npm module.
 */
export type { ChannelClose, FrameChannel } from './channel';
export {
  decodeFrame,
  encodeFrame,
  type Frame,
  FrameProtocolError,
  fromWireData,
  MAX_FRAME_DATA_BYTES,
  REMOTE_SIGNALS,
  type RemoteSignal,
  type SpawnFrame,
  toWireData,
} from './frames';
export {
  DEFAULT_KILL_GRACE_MS,
  type NodeExecutorConfig,
  type NodeExecutorEvent,
  serveProcessChannel,
} from './node-executor';
export {
  DEFAULT_DEAD_AFTER_MS,
  type WebSocketChannelOptions,
  type WebSocketLike,
  webSocketFrameChannel,
} from './websocket-channel';
export {
  dropForbiddenEnv,
  FORBIDDEN_WIRE_ENV_KEYS,
  FORBIDDEN_WIRE_ENV_PREFIXES,
  isForbiddenWireEnvKey,
} from './wire-env';
export { inspectSpawnFrame, isForbiddenHeaderName, mainPathsOf, secretValuesOf } from './wire-guard';
