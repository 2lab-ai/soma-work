/** What this package logs through; the host's logger fits. It is never given a secret. */
export interface LlmuxLogger {
  debug(message: string, data?: unknown): void;
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
}
