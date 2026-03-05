/**
 * Structured Logger
 *
 * Provides structured logging with required context fields:
 * - issue_id, issue_identifier, session_id (when applicable)
 * - Stable key=value format
 * - Action outcomes (completed, failed, retrying)
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogContext {
  issue_id?: string;
  issue_identifier?: string;
  session_id?: string;
  [key: string]: any;
}

export class Logger {
  private sinks: LogSink[] = [];

  constructor() {
    this.sinks.push(new ConsoleLogSink());
  }

  addSink(sink: LogSink): void {
    this.sinks.push(sink);
  }

  debug(message: string, context?: LogContext): void {
    this.log('debug', message, context);
  }

  info(message: string, context?: LogContext): void {
    this.log('info', message, context);
  }

  warn(message: string, context?: LogContext): void {
    this.log('warn', message, context);
  }

  error(message: string, context?: LogContext): void {
    this.log('error', message, context);
  }

  private log(level: LogLevel, message: string, context?: LogContext): void {
    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level,
      message,
      ...context,
    };

    for (const sink of this.sinks) {
      try {
        sink.write(entry);
      } catch (err) {
        // Sink failure must not crash orchestration
        // Try to warn through remaining sinks
        if (this.sinks.length > 1) {
          console.error(`[symphony] log sink failed: ${err}`);
        }
      }
    }
  }
}

export interface LogEntry {
  timestamp: string;
  level: LogLevel;
  message: string;
  [key: string]: any;
}

export interface LogSink {
  write(entry: LogEntry): void;
}

class ConsoleLogSink implements LogSink {
  write(entry: LogEntry): void {
    const { timestamp, level, message, ...rest } = entry;
    const contextStr = Object.keys(rest).length > 0
      ? ' ' + Object.entries(rest)
          .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
          .join(' ')
      : '';
    const line = `${timestamp} [${level.toUpperCase()}] ${message}${contextStr}`;

    switch (level) {
      case 'error':
        console.error(line);
        break;
      case 'warn':
        console.warn(line);
        break;
      case 'debug':
        console.debug(line);
        break;
      default:
        console.log(line);
    }
  }
}

export const logger = new Logger();
