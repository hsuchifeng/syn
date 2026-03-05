/**
 * Agent Runner (Coding Agent App-Server Client)
 *
 * Launches coding agent subprocess, performs JSON-RPC handshake,
 * streams turn events, and manages session lifecycle.
 *
 * Protocol: line-delimited JSON-RPC-like messages over stdio.
 * Command runs via: bash -lc <codex.command>
 */

import { ChildProcess, spawn } from 'child_process';
import { v4 as uuidv4 } from 'uuid';
import { CodexConfig, AgentEvent, AgentEventType, LiveSession } from './types';
import { logger } from './logger';
import { EventEmitter } from 'events';

const MAX_LINE_SIZE = 10 * 1024 * 1024; // 10 MB

export class AgentRunnerError extends Error {
  constructor(
    message: string,
    public readonly code: string
  ) {
    super(message);
    this.name = 'AgentRunnerError';
  }
}

interface JsonRpcMessage {
  id?: number;
  method?: string;
  params?: any;
  result?: any;
  error?: any;
}

export class AgentSession extends EventEmitter {
  private process: ChildProcess | null = null;
  private buffer: string = '';
  private nextId: number = 1;
  private pendingRequests: Map<number, {
    resolve: (value: any) => void;
    reject: (reason: any) => void;
    timer: NodeJS.Timeout;
  }> = new Map();
  private session: LiveSession;
  private config: CodexConfig;
  private workspacePath: string;
  private terminated: boolean = false;

  constructor(config: CodexConfig, workspacePath: string) {
    super();
    this.config = config;
    this.workspacePath = workspacePath;
    this.session = {
      session_id: '',
      thread_id: '',
      turn_id: '',
      codex_app_server_pid: null,
      last_codex_event: null,
      last_codex_timestamp: null,
      last_codex_message: '',
      codex_input_tokens: 0,
      codex_output_tokens: 0,
      codex_total_tokens: 0,
      last_reported_input_tokens: 0,
      last_reported_output_tokens: 0,
      last_reported_total_tokens: 0,
      turn_count: 0,
    };
  }

  getSession(): LiveSession {
    return { ...this.session };
  }

  getPid(): string | null {
    return this.process?.pid?.toString() || null;
  }

  /**
   * Start the agent process and perform the initialization handshake.
   */
  async start(): Promise<LiveSession> {
    // Launch process via bash -lc
    this.process = spawn('bash', ['-lc', this.config.command], {
      cwd: this.workspacePath,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    });

    this.session.codex_app_server_pid = this.process.pid?.toString() || null;

    // Handle stdout line-by-line
    this.process.stdout?.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString();
      this.processBuffer();
    });

    // Log stderr but don't parse protocol from it
    this.process.stderr?.on('data', (chunk: Buffer) => {
      const stderr = chunk.toString().trim();
      if (stderr) {
        logger.debug(`Agent stderr: ${stderr.slice(0, 500)}`, {
          session_id: this.session.session_id,
        });
      }
    });

    this.process.on('exit', (code, signal) => {
      this.terminated = true;
      this.rejectAllPending(new AgentRunnerError(
        `Agent process exited with code=${code} signal=${signal}`,
        'port_exit'
      ));
      this.emit('exit', code, signal);
    });

    this.process.on('error', (err) => {
      this.terminated = true;
      this.rejectAllPending(new AgentRunnerError(
        `Agent process error: ${err.message}`,
        'codex_not_found'
      ));
      this.emit('error', err);
    });

    // Step 1: Send initialize
    const initResult = await this.sendRequest('initialize', {
      clientInfo: { name: 'symphony', version: '1.0' },
      capabilities: {},
    });

    // Step 2: Send initialized notification
    this.sendNotification('initialized', {});

    // Step 3: Send thread/start
    const threadParams: any = {
      cwd: this.workspacePath,
    };
    if (this.config.approval_policy) {
      threadParams.approvalPolicy = this.config.approval_policy;
    }
    if (this.config.thread_sandbox) {
      threadParams.sandbox = this.config.thread_sandbox;
    }

    const threadResult = await this.sendRequest('thread/start', threadParams);
    this.session.thread_id = threadResult?.threadId || uuidv4();

    return this.getSession();
  }

  /**
   * Run a single turn with the given prompt and issue context.
   */
  async runTurn(
    prompt: string,
    issueIdentifier: string,
    issueTitle: string,
    onEvent?: (event: AgentEvent) => void
  ): Promise<{ success: boolean; error?: string }> {
    if (this.terminated) {
      return { success: false, error: 'Agent process already terminated' };
    }

    this.session.turn_count++;

    // Send turn/start
    const turnParams: any = {
      threadId: this.session.thread_id,
      input: [{ type: 'text', text: prompt }],
      cwd: this.workspacePath,
      title: `${issueIdentifier}: ${issueTitle}`,
    };
    if (this.config.approval_policy) {
      turnParams.approvalPolicy = this.config.approval_policy;
    }
    if (this.config.turn_sandbox_policy) {
      turnParams.sandboxPolicy = { type: this.config.turn_sandbox_policy };
    }

    const turnResult = await this.sendRequest('turn/start', turnParams);
    this.session.turn_id = turnResult?.turnId || uuidv4();
    this.session.session_id = `${this.session.thread_id}-${this.session.turn_id}`;

    // Emit session_started event
    this.emitAgentEvent('session_started', {}, onEvent);

    // Stream turn events until completion
    return this.streamTurn(onEvent);
  }

  /**
   * Stop the session and kill the agent process.
   */
  stop(): void {
    this.terminated = true;
    if (this.process && !this.process.killed) {
      try {
        this.process.kill('SIGTERM');
        // Give it a moment, then force kill
        setTimeout(() => {
          if (this.process && !this.process.killed) {
            this.process.kill('SIGKILL');
          }
        }, 5000);
      } catch {
        // Process may already be dead
      }
    }
    this.rejectAllPending(new AgentRunnerError('Session stopped', 'session_stopped'));
  }

  private async streamTurn(
    onEvent?: (event: AgentEvent) => void
  ): Promise<{ success: boolean; error?: string }> {
    return new Promise((resolve) => {
      const turnTimeout = setTimeout(() => {
        this.emitAgentEvent('turn_failed', { reason: 'timeout' }, onEvent);
        resolve({ success: false, error: 'Turn timed out' });
      }, this.config.turn_timeout_ms);

      const handleMessage = (msg: JsonRpcMessage) => {
        // Update last event timestamp
        this.session.last_codex_timestamp = new Date();

        // Extract usage data if present
        this.extractUsage(msg);

        if (msg.method === 'turn/completed') {
          clearTimeout(turnTimeout);
          this.emitAgentEvent('turn_completed', msg.params || {}, onEvent);
          this.removeListener('message', handleMessage);
          this.removeListener('exit', handleExit);
          resolve({ success: true });
        } else if (msg.method === 'turn/failed') {
          clearTimeout(turnTimeout);
          this.emitAgentEvent('turn_failed', msg.params || {}, onEvent);
          this.removeListener('message', handleMessage);
          this.removeListener('exit', handleExit);
          resolve({ success: false, error: msg.params?.error || 'Turn failed' });
        } else if (msg.method === 'turn/cancelled') {
          clearTimeout(turnTimeout);
          this.emitAgentEvent('turn_cancelled', msg.params || {}, onEvent);
          this.removeListener('message', handleMessage);
          this.removeListener('exit', handleExit);
          resolve({ success: false, error: 'Turn cancelled' });
        } else if (msg.method === 'turn/inputRequired') {
          // Auto-fail on user input requests
          this.emitAgentEvent('turn_input_required', msg.params || {}, onEvent);
          // Respond with failure
          if (msg.id) {
            this.sendResponse(msg.id, null, {
              code: -1,
              message: 'User input not supported in Symphony automation',
            });
          }
        } else if (msg.method === 'approval/requested') {
          // Auto-approve or surface based on policy
          this.emitAgentEvent('approval_auto_approved', msg.params || {}, onEvent);
        } else if (msg.method === 'thread/tokenUsage/updated') {
          this.extractTokenUsage(msg.params);
        } else {
          // Generic notification
          this.emitAgentEvent('notification', msg, onEvent);
        }
      };

      const handleExit = () => {
        clearTimeout(turnTimeout);
        this.removeListener('message', handleMessage);
        resolve({ success: false, error: 'Agent process exited during turn' });
      };

      this.on('message', handleMessage);
      this.on('exit', handleExit);
    });
  }

  private processBuffer(): void {
    const lines = this.buffer.split('\n');
    // Keep last partial line in buffer
    this.buffer = lines.pop() || '';

    for (const line of lines) {
      if (!line.trim()) continue;
      if (line.length > MAX_LINE_SIZE) {
        logger.warn('Received oversized line from agent, skipping');
        continue;
      }

      try {
        const msg: JsonRpcMessage = JSON.parse(line);
        this.handleIncomingMessage(msg);
      } catch {
        this.emit('message', { method: 'malformed', params: { raw: line.slice(0, 200) } });
      }
    }
  }

  private handleIncomingMessage(msg: JsonRpcMessage): void {
    // Check if this is a response to a pending request
    if (msg.id !== undefined && this.pendingRequests.has(msg.id)) {
      const pending = this.pendingRequests.get(msg.id)!;
      this.pendingRequests.delete(msg.id);
      clearTimeout(pending.timer);

      if (msg.error) {
        pending.reject(new AgentRunnerError(
          `RPC error: ${msg.error.message || JSON.stringify(msg.error)}`,
          'response_error'
        ));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Otherwise, it's a notification or server-initiated message
    this.emit('message', msg);
  }

  private sendRequest(method: string, params: any): Promise<any> {
    return new Promise((resolve, reject) => {
      if (this.terminated || !this.process?.stdin?.writable) {
        reject(new AgentRunnerError('Agent process not available', 'port_exit'));
        return;
      }

      const id = this.nextId++;
      const message = JSON.stringify({ id, method, params }) + '\n';

      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new AgentRunnerError(
          `Request ${method} timed out after ${this.config.read_timeout_ms}ms`,
          'response_timeout'
        ));
      }, this.config.read_timeout_ms);

      this.pendingRequests.set(id, { resolve, reject, timer });

      try {
        this.process.stdin!.write(message);
      } catch (err: any) {
        this.pendingRequests.delete(id);
        clearTimeout(timer);
        reject(new AgentRunnerError(
          `Failed to write to agent stdin: ${err.message}`,
          'port_exit'
        ));
      }
    });
  }

  private sendNotification(method: string, params: any): void {
    if (this.terminated || !this.process?.stdin?.writable) return;
    const message = JSON.stringify({ method, params }) + '\n';
    try {
      this.process.stdin!.write(message);
    } catch {
      // Notification send failure is non-fatal
    }
  }

  private sendResponse(id: number, result: any, error?: any): void {
    if (this.terminated || !this.process?.stdin?.writable) return;
    const message: any = { id };
    if (error) {
      message.error = error;
    } else {
      message.result = result;
    }
    try {
      this.process.stdin!.write(JSON.stringify(message) + '\n');
    } catch {
      // Response send failure is non-fatal
    }
  }

  private extractUsage(msg: JsonRpcMessage): void {
    const usage = msg.params?.usage || msg.result?.usage;
    if (usage) {
      this.extractTokenUsage(usage);
    }
  }

  private extractTokenUsage(usage: any): void {
    if (!usage) return;

    const input = Number(usage.input_tokens || usage.inputTokens || 0);
    const output = Number(usage.output_tokens || usage.outputTokens || 0);
    const total = Number(usage.total_tokens || usage.totalTokens || input + output);

    // Use absolute totals; compute deltas for aggregation
    if (input > 0 || output > 0 || total > 0) {
      this.session.codex_input_tokens = input;
      this.session.codex_output_tokens = output;
      this.session.codex_total_tokens = total;
    }
  }

  private emitAgentEvent(
    eventType: AgentEventType,
    payload: any,
    onEvent?: (event: AgentEvent) => void
  ): void {
    const event: AgentEvent = {
      event: eventType,
      timestamp: new Date(),
      codex_app_server_pid: this.session.codex_app_server_pid,
      usage: {
        input_tokens: this.session.codex_input_tokens,
        output_tokens: this.session.codex_output_tokens,
        total_tokens: this.session.codex_total_tokens,
      },
      payload,
    };

    this.session.last_codex_event = eventType;
    this.session.last_codex_timestamp = event.timestamp;

    if (typeof payload === 'object' && payload.message) {
      this.session.last_codex_message = String(payload.message).slice(0, 500);
    }

    onEvent?.(event);
    this.emit('agent_event', event);
  }

  private rejectAllPending(error: Error): void {
    for (const [id, pending] of this.pendingRequests) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pendingRequests.clear();
  }
}
