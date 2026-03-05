/**
 * Config Layer
 *
 * Typed getters with defaults, environment variable indirection ($VAR_NAME),
 * path resolution (~), and validation.
 */

import * as os from 'os';
import * as path from 'path';
import {
  ServiceConfig, TrackerConfig, PollingConfig, WorkspaceConfig,
  HooksConfig, AgentConfig, CodexConfig, ServerConfig, ValidationResult,
} from './types';

const DEFAULT_LINEAR_ENDPOINT = 'https://api.linear.app/graphql';
const DEFAULT_ACTIVE_STATES = ['Todo', 'In Progress'];
const DEFAULT_TERMINAL_STATES = ['Closed', 'Cancelled', 'Canceled', 'Duplicate', 'Done'];
const DEFAULT_POLL_INTERVAL_MS = 30000;
const DEFAULT_HOOK_TIMEOUT_MS = 60000;
const DEFAULT_MAX_CONCURRENT_AGENTS = 10;
const DEFAULT_MAX_RETRY_BACKOFF_MS = 300000;
const DEFAULT_CODEX_COMMAND = 'codex app-server';
const DEFAULT_TURN_TIMEOUT_MS = 3600000;
const DEFAULT_READ_TIMEOUT_MS = 5000;
const DEFAULT_STALL_TIMEOUT_MS = 300000;

/**
 * Resolve environment variable indirection: if value starts with $, look up the env var.
 */
function resolveEnvVar(value: string | undefined | null): string {
  if (!value) return '';
  if (typeof value === 'string' && value.startsWith('$')) {
    const envName = value.slice(1);
    return process.env[envName] || '';
  }
  return value;
}

/**
 * Resolve path: expand ~ and $VAR references.
 */
function resolvePath(value: string | undefined | null, fallback: string): string {
  let resolved = value ? resolveEnvVar(value) : fallback;
  if (!resolved) return fallback;

  if (resolved.startsWith('~')) {
    resolved = path.join(os.homedir(), resolved.slice(1));
  }
  return resolved;
}

/**
 * Parse a comma-separated string or array into a string array.
 */
function parseStringArray(value: any, defaults: string[]): string[] {
  if (!value) return defaults;
  if (Array.isArray(value)) return value.map((s: any) => String(s));
  if (typeof value === 'string') {
    return value.split(',').map((s: string) => s.trim()).filter(Boolean);
  }
  return defaults;
}

/**
 * Parse an integer value with optional string coercion.
 */
function parseInteger(value: any, defaultValue: number): number {
  if (value === undefined || value === null) return defaultValue;
  const resolved = typeof value === 'string' ? resolveEnvVar(value) : value;
  const parsed = Number(resolved);
  return Number.isFinite(parsed) ? Math.floor(parsed) : defaultValue;
}

/**
 * Build a fully resolved ServiceConfig from raw workflow config.
 */
export function buildConfig(raw: Record<string, any>): ServiceConfig {
  const trackerRaw = raw.tracker || {};
  const pollingRaw = raw.polling || {};
  const workspaceRaw = raw.workspace || {};
  const hooksRaw = raw.hooks || {};
  const agentRaw = raw.agent || {};
  const codexRaw = raw.codex || {};
  const serverRaw = raw.server || {};

  const tracker: TrackerConfig = {
    kind: trackerRaw.kind || '',
    endpoint: resolveEnvVar(trackerRaw.endpoint) || DEFAULT_LINEAR_ENDPOINT,
    api_key: resolveEnvVar(trackerRaw.api_key) || resolveEnvVar('$LINEAR_API_KEY'),
    project_slug: trackerRaw.project_slug || '',
    active_states: parseStringArray(trackerRaw.active_states, DEFAULT_ACTIVE_STATES),
    terminal_states: parseStringArray(trackerRaw.terminal_states, DEFAULT_TERMINAL_STATES),
  };

  const polling: PollingConfig = {
    interval_ms: parseInteger(pollingRaw.interval_ms, DEFAULT_POLL_INTERVAL_MS),
  };

  const defaultWorkspaceRoot = path.join(os.tmpdir(), 'symphony_workspaces');
  const workspace: WorkspaceConfig = {
    root: resolvePath(workspaceRaw.root, defaultWorkspaceRoot),
  };

  const hooks: HooksConfig = {
    after_create: hooksRaw.after_create || null,
    before_run: hooksRaw.before_run || null,
    after_run: hooksRaw.after_run || null,
    before_remove: hooksRaw.before_remove || null,
    timeout_ms: parseInteger(hooksRaw.timeout_ms, DEFAULT_HOOK_TIMEOUT_MS),
  };

  // Parse per-state concurrency map with normalized (trimmed lowercase) keys
  const byStateRaw = agentRaw.max_concurrent_agents_by_state || {};
  const byState: Record<string, number> = {};
  for (const [key, val] of Object.entries(byStateRaw)) {
    const normalizedKey = key.trim().toLowerCase();
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) {
      byState[normalizedKey] = Math.floor(num);
    }
  }

  const agent: AgentConfig = {
    max_concurrent_agents: parseInteger(agentRaw.max_concurrent_agents, DEFAULT_MAX_CONCURRENT_AGENTS),
    max_retry_backoff_ms: parseInteger(agentRaw.max_retry_backoff_ms, DEFAULT_MAX_RETRY_BACKOFF_MS),
    max_concurrent_agents_by_state: byState,
  };

  const codex: CodexConfig = {
    command: codexRaw.command || DEFAULT_CODEX_COMMAND,
    approval_policy: codexRaw.approval_policy || null,
    thread_sandbox: codexRaw.thread_sandbox || null,
    turn_sandbox_policy: codexRaw.turn_sandbox_policy || null,
    turn_timeout_ms: parseInteger(codexRaw.turn_timeout_ms, DEFAULT_TURN_TIMEOUT_MS),
    read_timeout_ms: parseInteger(codexRaw.read_timeout_ms, DEFAULT_READ_TIMEOUT_MS),
    stall_timeout_ms: parseInteger(codexRaw.stall_timeout_ms, DEFAULT_STALL_TIMEOUT_MS),
  };

  const server: ServerConfig = {
    port: serverRaw.port !== undefined ? parseInteger(serverRaw.port, 0) : null,
  };

  return { tracker, polling, workspace, hooks, agent, codex, server };
}

/**
 * Validate dispatch configuration. Returns validation result.
 */
export function validateDispatchConfig(config: ServiceConfig): ValidationResult {
  const errors: string[] = [];

  if (!config.tracker.kind) {
    errors.push('tracker.kind is required');
  } else if (!['linear', 'tapd'].includes(config.tracker.kind)) {
    errors.push(`unsupported tracker kind: ${config.tracker.kind} (supported: linear, tapd)`);
  }

  if (!config.tracker.api_key) {
    errors.push('tracker.api_key is required (set LINEAR_API_KEY or configure tracker.api_key)');
  }

  if (config.tracker.kind === 'linear' && !config.tracker.project_slug) {
    errors.push('tracker.project_slug is required for linear tracker');
  }

  if (!config.codex.command) {
    errors.push('codex.command must be present and non-empty');
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}
