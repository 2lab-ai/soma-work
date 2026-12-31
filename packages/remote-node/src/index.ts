/**
 * `@soma/remote-node` — the wire of a remote execution node (#1526, ADR 0004): frames, the frame channel over a
 * WebSocket, and the node-side executor that runs the CLI; the control connection's frames, the node's key
 * authentication and the one judgment of a turn's end that the executor and the node agent's recovery share (#1528). The main daemon and the node agent both load it, so it loads nothing of the main side (no
 * other `@soma/*` package, no env-paths) and no npm module.
 */
export type { ChannelClose, FrameChannel } from './channel';
export {
  type AuthFrame,
  type ByeFrame,
  type ChallengeFrame,
  CONTROL_FRAME_FIELDS,
  CONTROL_FRAME_OPTIONAL_FIELDS,
  CONTROL_FRAME_SENDER,
  type ControlFrame,
  type ControlSide,
  controlFrameTable,
  decodeControlFrame,
  encodeControlFrame,
  type HelloFrame,
  isCliVersion,
  MAX_CONTROL_FRAME_BYTES,
  MAX_LIVE_TURNS,
  NODE_RESUME_AGENT_VERSION,
  NODE_WAITS_AGENT_VERSION,
  type OpenChannelFrame,
  RESUME_REFUSALS,
  type ResumeChannelFrame,
  type ResumeRefusal,
  type ResumeRefusedFrame,
  type ResumeTurnFrame,
  type TurnEndedAckFrame,
  type TurnEndedFrame,
  type TurnRef,
} from './control-frames';
export {
  type ApiFrame,
  decodeFrame,
  decodeFrameValue,
  encodeFrame,
  type Frame,
  FrameProtocolError,
  fromWireData,
  isTurnChannelFrame,
  MAX_FRAME_DATA_BYTES,
  type McpFrame,
  REMOTE_SIGNALS,
  type RemoteSignal,
  type RpcFrame,
  type SpawnFrame,
  type StdioFrame,
  type TurnChannelFrame,
  toWireData,
} from './frames';
export {
  AUTH_MAX_CLOCK_SKEW_MS,
  authMessage,
  createNodeAuthFrame,
  generateNodeKeyPair,
  isNodePublicKey,
  type NodeAuthVerdict,
  type NodeKeyPair,
  newChallengeNonce,
  verifyNodeAuth,
} from './node-auth';
export {
  DEFAULT_KILL_GRACE_MS,
  type NodeExecutorConfig,
  type NodeExecutorEvent,
  serveProcessChannel,
} from './node-executor';
export {
  endTurnProcesses,
  MIN_CONFIRMATION_SCANS,
  TURN_MARKER_ENV,
  type TurnEnd,
  type TurnIdentity,
  type TurnLookups,
  turnProcesses,
} from './turn-end';
export {
  connectionLostReason,
  createTurnLink,
  decodeLinkMessage,
  type LinkMessage,
  RESUME_WINDOW_MS,
  resendOverflowReason,
  type TurnLink,
  type TurnLinkOptions,
  type TurnLinkState,
} from './turn-link';
export {
  DEFAULT_DEAD_AFTER_MS,
  type WebSocketChannelOptions,
  type WebSocketLike,
  type WebSocketMessageChannel,
  webSocketFrameChannel,
  webSocketMessageChannel,
} from './websocket-channel';
export {
  dropForbiddenEnv,
  FORBIDDEN_WIRE_ENV_KEYS,
  FORBIDDEN_WIRE_ENV_PREFIXES,
  isForbiddenWireEnvKey,
} from './wire-env';
export { inspectSpawnFrame, isForbiddenHeaderName, mainPathsOf, secretValuesOf } from './wire-guard';
