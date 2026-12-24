export interface LoggerInterface {
  debug(message: string, data?: any): void;
  info(message: string, data?: any): void;
  warn(message: string, data?: any): void;
  error(message: string, error?: any): void;
}

/**
 * What a log says of an error. Never all it carries: an HTTP client's error holds the request it failed on, with the
 * token that was sent.
 */
function describeError(error: Error): Record<string, unknown> {
  const { code, data } = error as Error & { code?: unknown; data?: { error?: unknown } };
  return { name: error.name, code, reason: data?.error, errorMessage: error.message };
}

/** A `JSON.stringify` replacer: every error in the data as {@link describeError} says it. */
function errorsAsText(this: any, key: string, value: unknown): unknown {
  const raw = this[key]; // `value` is what the error's own `toJSON` made of it
  return raw instanceof Error ? describeError(raw) : value;
}

export class StderrLogger implements LoggerInterface {
  private context: string;

  constructor(context: string) {
    this.context = context;
  }

  private formatMessage(level: string, message: string, data?: any): string {
    const timestamp = new Date().toISOString();
    const prefix = `[${timestamp}] [${level}] [${this.context}]`;

    if (data) {
      return `${prefix} ${message}\n${JSON.stringify(data, errorsAsText, 2)}`;
    }
    return `${prefix} ${message}`;
  }

  debug(message: string, data?: any) {
    // Only output debug messages if DEBUG environment variable is set
    if (process.env.DEBUG) {
      process.stderr.write(this.formatMessage('DEBUG', message, data) + '\n');
    }
  }

  info(message: string, data?: any) {
    process.stderr.write(this.formatMessage('INFO', message, data) + '\n');
  }

  warn(message: string, data?: any) {
    process.stderr.write(this.formatMessage('WARN', message, data) + '\n');
  }

  error(message: string, error?: any) {
    const errorData =
      error instanceof Error
        ? {
            ...describeError(error),
            stack: error.stack,
          }
        : error;
    process.stderr.write(this.formatMessage('ERROR', message, errorData) + '\n');
  }
}
