/**
 * Orchestrator
 *
 * Owns the poll loop, maintains in-memory runtime state,
 * makes dispatch/retry/stop decisions, and tracks session metrics.
 *
 * State machine:
 *   Issues: unclaimed → claimed (running/retrying) → released (terminal/missing)
 *   Runs: queued → executing → success/failure → retrying
 */

import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter } from 'events';
import {
  OrchestratorState, ServiceConfig, Issue, RunningEntry,
  RetryEntry, AgentEvent, WorkerExitReason, CodexTotals,
} from './types';
import { IssueTracker, createTracker } from './tracker';
import { WorkspaceManager } from './workspace-manager';
import { AgentSession } from './agent-runner';
import { PromptBuilder } from './prompt-builder';
import { WorkflowDefinition } from './types';
import { buildConfig, validateDispatchConfig } from './config';
import { loadWorkflow, parseWorkflow } from './workflow-loader';
import { logger } from './logger';

export class Orchestrator extends EventEmitter {
  private state: OrchestratorState;
  private config: ServiceConfig;
  private workflow: WorkflowDefinition;
  private workflowPath: string;
  private tracker: IssueTracker;
  private workspaceManager: WorkspaceManager;
  private promptBuilder: PromptBuilder;
  private pollTimer: NodeJS.Timeout | null = null;
  private watcher: fs.FSWatcher | null = null;
  private shuttingDown: boolean = false;

  constructor(workflowPath: string, portOverride?: number) {
    super();

    this.workflowPath = path.resolve(workflowPath);
    this.workflow = loadWorkflow(this.workflowPath);
    this.config = buildConfig(this.workflow.config);

    // CLI --port overrides server.port
    if (portOverride !== undefined) {
      this.config.server.port = portOverride;
    }

    this.tracker = createTracker(this.config.tracker);
    this.workspaceManager = new WorkspaceManager(
      this.config.workspace.root,
      this.config.hooks
    );
    this.promptBuilder = new PromptBuilder();

    this.state = {
      poll_interval_ms: this.config.polling.interval_ms,
      max_concurrent_agents: this.config.agent.max_concurrent_agents,
      running: new Map(),
      claimed: new Set(),
      retry_attempts: new Map(),
      completed: new Set(),
      codex_totals: {
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        seconds_running: 0,
      },
      codex_rate_limits: null,
    };
  }

  /**
   * Start the orchestrator service.
   */
  async start(): Promise<void> {
    logger.info('Symphony orchestrator starting', {
      workflow: this.workflowPath,
      tracker: this.config.tracker.kind,
      project: this.config.tracker.project_slug,
    });

    // Validate dispatch config at startup
    const validation = validateDispatchConfig(this.config);
    if (!validation.ok) {
      const msg = `Startup validation failed: ${validation.errors.join('; ')}`;
      logger.error(msg);
      throw new Error(msg);
    }

    // Start workflow file watcher
    this.startWorkflowWatch();

    // Startup terminal workspace cleanup
    await this.startupTerminalCleanup();

    // Start poll loop immediately
    this.scheduleTick(0);

    logger.info('Symphony orchestrator started', {
      poll_interval_ms: this.state.poll_interval_ms,
      max_concurrent_agents: this.state.max_concurrent_agents,
    });
  }

  /**
   * Stop the orchestrator gracefully.
   */
  async stop(): Promise<void> {
    this.shuttingDown = true;
    logger.info('Symphony orchestrator shutting down');

    // Stop poll timer
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }

    // Stop file watcher
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }

    // Stop all running agents
    for (const [issueId, entry] of this.state.running) {
      this.terminateRunningIssue(issueId, false);
    }

    // Clear retry timers
    for (const [issueId, entry] of this.state.retry_attempts) {
      if (entry.timer_handle) {
        clearTimeout(entry.timer_handle);
      }
    }
    this.state.retry_attempts.clear();

    logger.info('Symphony orchestrator stopped');
  }

  /**
   * Get a snapshot of the current orchestrator state for monitoring.
   */
  getSnapshot(): any {
    const running = Array.from(this.state.running.entries()).map(([id, entry]) => ({
      issue_id: id,
      issue_identifier: entry.identifier,
      session_id: entry.session_id,
      turn_count: entry.turn_count,
      state: entry.issue.state,
      started_at: entry.started_at.toISOString(),
      last_event: entry.last_codex_event,
      last_message: entry.last_codex_message || '',
      last_event_at: entry.last_codex_timestamp?.toISOString() || null,
      tokens: {
        input_tokens: entry.codex_input_tokens,
        output_tokens: entry.codex_output_tokens,
        total_tokens: entry.codex_total_tokens,
      },
    }));

    const retrying = Array.from(this.state.retry_attempts.entries()).map(([id, entry]) => ({
      issue_id: id,
      issue_identifier: entry.identifier,
      attempt: entry.attempt,
      due_at: new Date(entry.due_at_ms).toISOString(),
      error: entry.error,
    }));

    // Calculate live runtime including active sessions
    let liveSecondsRunning = this.state.codex_totals.seconds_running;
    const now = Date.now();
    for (const [, entry] of this.state.running) {
      liveSecondsRunning += (now - entry.started_at.getTime()) / 1000;
    }

    return {
      running,
      retrying,
      codex_totals: {
        ...this.state.codex_totals,
        seconds_running: Math.round(liveSecondsRunning * 10) / 10,
      },
      rate_limits: this.state.codex_rate_limits,
    };
  }

  /**
   * Get details for a specific issue.
   */
  getIssueDetails(identifier: string): any | null {
    // Find by identifier in running or retry
    for (const [id, entry] of this.state.running) {
      if (entry.identifier === identifier) {
        return {
          issue_id: id,
          issue_identifier: entry.identifier,
          status: 'running',
          workspace_path: this.workspaceManager.getWorkspacePath(entry.identifier),
          running_entry: {
            session_id: entry.session_id,
            started_at: entry.started_at.toISOString(),
            last_event: entry.last_codex_event,
            last_message: entry.last_codex_message,
            turn_count: entry.turn_count,
            tokens: {
              input_tokens: entry.codex_input_tokens,
              output_tokens: entry.codex_output_tokens,
              total_tokens: entry.codex_total_tokens,
            },
          },
        };
      }
    }

    for (const [id, entry] of this.state.retry_attempts) {
      if (entry.identifier === identifier) {
        return {
          issue_id: id,
          issue_identifier: entry.identifier,
          status: 'retrying',
          retry_entry: {
            attempt: entry.attempt,
            due_at: new Date(entry.due_at_ms).toISOString(),
            error: entry.error,
          },
        };
      }
    }

    if (this.state.completed.has(identifier)) {
      return { issue_identifier: identifier, status: 'completed' };
    }

    return null;
  }

  /**
   * Trigger immediate poll + reconciliation.
   */
  triggerRefresh(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
    }
    this.scheduleTick(0);
  }

  // --- Private methods ---

  private startWorkflowWatch(): void {
    try {
      this.watcher = fs.watch(this.workflowPath, (eventType) => {
        if (eventType === 'change') {
          this.reloadWorkflow();
        }
      });
    } catch (err: any) {
      logger.warn(`Failed to watch workflow file: ${err.message}`);
    }
  }

  private reloadWorkflow(): void {
    try {
      const newWorkflow = loadWorkflow(this.workflowPath);
      const newConfig = buildConfig(newWorkflow.config);

      // Validate before applying
      const validation = validateDispatchConfig(newConfig);
      if (!validation.ok) {
        logger.error(`Workflow reload validation failed, keeping last good config: ${validation.errors.join('; ')}`);
        return;
      }

      this.workflow = newWorkflow;
      this.config = newConfig;

      // Update tracker if config changed
      this.tracker = createTracker(this.config.tracker);

      // Update workspace manager
      this.workspaceManager = new WorkspaceManager(
        this.config.workspace.root,
        this.config.hooks
      );

      // Update runtime state
      this.state.poll_interval_ms = this.config.polling.interval_ms;
      this.state.max_concurrent_agents = this.config.agent.max_concurrent_agents;

      logger.info('Workflow reloaded and applied successfully');
      this.emit('workflow_reloaded');
    } catch (err: any) {
      logger.error(`Workflow reload failed, keeping last good config: ${err.message}`);
    }
  }

  private async startupTerminalCleanup(): Promise<void> {
    try {
      const terminalIssues = await this.tracker.fetchIssuesByStates(
        this.config.tracker.terminal_states
      );

      for (const issue of terminalIssues) {
        this.workspaceManager.removeWorkspace(issue.identifier);
      }

      if (terminalIssues.length > 0) {
        logger.info(`Startup cleanup: removed ${terminalIssues.length} terminal workspaces`);
      }
    } catch (err: any) {
      logger.warn(`Startup terminal cleanup failed (continuing): ${err.message}`);
    }
  }

  private scheduleTick(delayMs: number): void {
    if (this.shuttingDown) return;
    this.pollTimer = setTimeout(() => this.tick(), delayMs);
  }

  private async tick(): Promise<void> {
    if (this.shuttingDown) return;

    try {
      // Step 1: Reconcile running issues
      await this.reconcileRunningIssues();

      // Step 2: Validate dispatch config
      const validation = validateDispatchConfig(this.config);
      if (!validation.ok) {
        logger.error(`Dispatch validation failed: ${validation.errors.join('; ')}`);
        this.emit('tick_complete', this.getSnapshot());
        this.scheduleTick(this.state.poll_interval_ms);
        return;
      }

      // Step 3: Fetch candidate issues
      let candidates: Issue[];
      try {
        candidates = await this.tracker.fetchCandidateIssues();
      } catch (err: any) {
        logger.error(`Failed to fetch candidate issues: ${err.message}`);
        this.emit('tick_complete', this.getSnapshot());
        this.scheduleTick(this.state.poll_interval_ms);
        return;
      }

      // Step 4: Sort by priority then creation time
      candidates = this.sortForDispatch(candidates);

      // Step 5: Dispatch eligible issues
      for (const issue of candidates) {
        if (this.availableSlots() <= 0) break;
        if (this.shouldDispatch(issue)) {
          await this.dispatchIssue(issue, null);
        }
      }

      // Step 6: Notify observers
      this.emit('tick_complete', this.getSnapshot());
    } catch (err: any) {
      logger.error(`Tick error: ${err.message}`);
    }

    // Schedule next tick
    this.scheduleTick(this.state.poll_interval_ms);
  }

  private async reconcileRunningIssues(): Promise<void> {
    // Part A: Stall detection
    await this.reconcileStalledRuns();

    // Part B: Tracker state refresh
    const runningIds = Array.from(this.state.running.keys());
    if (runningIds.length === 0) return;

    try {
      const refreshed = await this.tracker.fetchIssueStatesByIds(runningIds);
      const refreshedMap = new Map(refreshed.map(i => [i.id, i]));

      for (const issueId of runningIds) {
        const freshIssue = refreshedMap.get(issueId);
        if (!freshIssue) {
          // Issue not found - terminate without cleanup
          this.terminateRunningIssue(issueId, false);
          continue;
        }

        if (this.tracker.isTerminalState(freshIssue.state)) {
          // Terminal state: stop and clean
          this.terminateRunningIssue(issueId, true);
        } else if (this.tracker.isActiveState(freshIssue.state)) {
          // Active state: update snapshot
          const entry = this.state.running.get(issueId);
          if (entry) {
            entry.issue = freshIssue;
          }
        } else {
          // Neither active nor terminal: stop without cleanup
          this.terminateRunningIssue(issueId, false);
        }
      }
    } catch (err: any) {
      // Keep workers running, retry next tick
      logger.warn(`Reconciliation state refresh failed: ${err.message}`);
    }
  }

  private async reconcileStalledRuns(): Promise<void> {
    const stallTimeout = this.config.codex.stall_timeout_ms;
    if (stallTimeout <= 0) return;

    const now = Date.now();

    for (const [issueId, entry] of this.state.running) {
      const lastActivity = entry.last_codex_timestamp || entry.started_at;
      const elapsed = now - lastActivity.getTime();

      if (elapsed > stallTimeout) {
        logger.warn(`Stalled session detected, terminating`, {
          issue_id: issueId,
          issue_identifier: entry.identifier,
          elapsed_ms: elapsed,
          stall_timeout_ms: stallTimeout,
        });

        this.terminateRunningIssue(issueId, false);

        // Schedule retry
        const attempt = (entry.retry_attempt || 0) + 1;
        this.scheduleRetry(issueId, attempt, {
          identifier: entry.identifier,
          error: `Session stalled after ${Math.round(elapsed / 1000)}s of inactivity`,
        });
      }
    }
  }

  private sortForDispatch(issues: Issue[]): Issue[] {
    return issues.sort((a, b) => {
      // Priority ascending (1-4; null last)
      const pa = a.priority ?? Infinity;
      const pb = b.priority ?? Infinity;
      if (pa !== pb) return pa - pb;

      // Created at: oldest first
      const ca = a.created_at?.getTime() ?? Infinity;
      const cb = b.created_at?.getTime() ?? Infinity;
      if (ca !== cb) return ca - cb;

      // Identifier lexicographic
      return a.identifier.localeCompare(b.identifier);
    });
  }

  private shouldDispatch(issue: Issue): boolean {
    // Must have required fields
    if (!issue.id || !issue.identifier || !issue.title || !issue.state) {
      return false;
    }

    // State must be in active_states and not in terminal_states
    if (!this.tracker.isActiveState(issue.state)) return false;
    if (this.tracker.isTerminalState(issue.state)) return false;

    // Not already running
    if (this.state.running.has(issue.id)) return false;

    // Not already claimed
    if (this.state.claimed.has(issue.id)) return false;

    // Global concurrency check
    if (this.availableSlots() <= 0) return false;

    // Per-state concurrency check
    if (!this.hasPerStateSlot(issue.state)) return false;

    // Blocker rule: if state is "Todo", no non-terminal blockers
    if (issue.state.trim().toLowerCase() === 'todo' && issue.blocked_by.length > 0) {
      const hasNonTerminalBlocker = issue.blocked_by.some(b => {
        if (!b.state) return true; // Unknown state counts as non-terminal
        return !this.tracker.isTerminalState(b.state);
      });
      if (hasNonTerminalBlocker) return false;
    }

    return true;
  }

  private availableSlots(): number {
    return Math.max(this.state.max_concurrent_agents - this.state.running.size, 0);
  }

  private hasPerStateSlot(state: string): boolean {
    const normalizedState = state.trim().toLowerCase();
    const limit = this.config.agent.max_concurrent_agents_by_state[normalizedState];
    if (limit === undefined) return true; // No per-state limit

    let count = 0;
    for (const [, entry] of this.state.running) {
      if (entry.issue.state.trim().toLowerCase() === normalizedState) {
        count++;
      }
    }
    return count < limit;
  }

  private async dispatchIssue(issue: Issue, attempt: number | null): Promise<void> {
    logger.info(`Dispatching issue`, {
      issue_id: issue.id,
      issue_identifier: issue.identifier,
      attempt,
    });

    // Create running entry
    const entry: RunningEntry = {
      worker_handle: null,
      identifier: issue.identifier,
      issue,
      session_id: null,
      codex_app_server_pid: null,
      last_codex_message: null,
      last_codex_event: null,
      last_codex_timestamp: null,
      codex_input_tokens: 0,
      codex_output_tokens: 0,
      codex_total_tokens: 0,
      last_reported_input_tokens: 0,
      last_reported_output_tokens: 0,
      last_reported_total_tokens: 0,
      retry_attempt: attempt,
      started_at: new Date(),
      turn_count: 0,
    };

    this.state.running.set(issue.id, entry);
    this.state.claimed.add(issue.id);
    this.state.retry_attempts.delete(issue.id);

    // Spawn worker
    this.runWorker(issue, attempt, entry);
  }

  private async runWorker(
    issue: Issue,
    attempt: number | null,
    entry: RunningEntry
  ): Promise<void> {
    try {
      // Step 1: Create/reuse workspace
      const workspace = this.workspaceManager.createForIssue(issue.identifier);

      // Step 2: Run before_run hook
      this.workspaceManager.runBeforeRunHook(workspace.path);

      // Step 3: Build prompt
      const prompt = await this.promptBuilder.buildPrompt(
        this.workflow.prompt_template,
        issue,
        attempt
      );

      // Step 4: Launch agent session
      const agentSession = new AgentSession(this.config.codex, workspace.path);

      // Store handle
      entry.worker_handle = agentSession;

      let session;
      try {
        session = await agentSession.start();
      } catch (err: any) {
        this.workspaceManager.runAfterRunHook(workspace.path);
        throw err;
      }

      entry.session_id = session.session_id;
      entry.codex_app_server_pid = session.codex_app_server_pid;

      // Step 5: Run turn
      const onEvent = (event: AgentEvent) => {
        this.handleAgentEvent(issue.id, event);
      };

      const result = await agentSession.runTurn(
        prompt,
        issue.identifier,
        issue.title,
        onEvent
      );

      // Step 6: Cleanup
      agentSession.stop();
      this.workspaceManager.runAfterRunHook(workspace.path);

      // Handle exit
      if (result.success) {
        this.onWorkerExit(issue.id, 'normal');
      } else {
        this.onWorkerExit(issue.id, 'error', result.error);
      }
    } catch (err: any) {
      logger.error(`Worker failed for ${issue.identifier}: ${err.message}`, {
        issue_id: issue.id,
        issue_identifier: issue.identifier,
      });
      this.onWorkerExit(issue.id, 'error', err.message);
    }
  }

  private handleAgentEvent(issueId: string, event: AgentEvent): void {
    const entry = this.state.running.get(issueId);
    if (!entry) return;

    // Update running entry with event data
    entry.last_codex_event = event.event;
    entry.last_codex_timestamp = event.timestamp;
    entry.codex_app_server_pid = event.codex_app_server_pid;

    // Token accounting with delta tracking
    const inputDelta = event.usage.input_tokens - entry.last_reported_input_tokens;
    const outputDelta = event.usage.output_tokens - entry.last_reported_output_tokens;
    const totalDelta = event.usage.total_tokens - entry.last_reported_total_tokens;

    if (inputDelta > 0) this.state.codex_totals.input_tokens += inputDelta;
    if (outputDelta > 0) this.state.codex_totals.output_tokens += outputDelta;
    if (totalDelta > 0) this.state.codex_totals.total_tokens += totalDelta;

    entry.last_reported_input_tokens = event.usage.input_tokens;
    entry.last_reported_output_tokens = event.usage.output_tokens;
    entry.last_reported_total_tokens = event.usage.total_tokens;
    entry.codex_input_tokens = event.usage.input_tokens;
    entry.codex_output_tokens = event.usage.output_tokens;
    entry.codex_total_tokens = event.usage.total_tokens;

    if (event.payload?.message) {
      entry.last_codex_message = String(event.payload.message).slice(0, 500);
    }

    // Rate limit tracking
    if (event.payload?.rate_limits) {
      this.state.codex_rate_limits = event.payload.rate_limits;
    }

    this.emit('agent_event', issueId, event);
  }

  private onWorkerExit(issueId: string, reason: WorkerExitReason, error?: string): void {
    const entry = this.state.running.get(issueId);
    if (!entry) return;

    // Remove from running
    this.state.running.delete(issueId);

    // Add runtime seconds
    const runSeconds = (Date.now() - entry.started_at.getTime()) / 1000;
    this.state.codex_totals.seconds_running += runSeconds;

    if (reason === 'normal') {
      this.state.completed.add(issueId);
      // Schedule continuation retry (short delay, attempt 1)
      this.scheduleRetry(issueId, 1, {
        identifier: entry.identifier,
        error: null,
        delay_type: 'continuation',
      });
      logger.info(`Worker completed normally`, {
        issue_id: issueId,
        issue_identifier: entry.identifier,
        run_seconds: Math.round(runSeconds * 10) / 10,
      });
    } else {
      const nextAttempt = (entry.retry_attempt || 0) + 1;
      this.scheduleRetry(issueId, nextAttempt, {
        identifier: entry.identifier,
        error: error || 'unknown error',
      });
      logger.warn(`Worker failed, scheduling retry`, {
        issue_id: issueId,
        issue_identifier: entry.identifier,
        attempt: nextAttempt,
        error,
      });
    }

    this.emit('worker_exit', issueId, reason, error);
  }

  private scheduleRetry(
    issueId: string,
    attempt: number,
    info: { identifier: string; error: string | null; delay_type?: string }
  ): void {
    // Clear any existing retry
    const existing = this.state.retry_attempts.get(issueId);
    if (existing?.timer_handle) {
      clearTimeout(existing.timer_handle);
    }

    // Compute delay
    let delay: number;
    if (info.delay_type === 'continuation') {
      delay = 1000; // Fixed 1s for continuation
    } else {
      // Exponential backoff: min(10000 * 2^(attempt-1), max_retry_backoff_ms)
      delay = Math.min(
        10000 * Math.pow(2, attempt - 1),
        this.config.agent.max_retry_backoff_ms
      );
    }

    const dueAtMs = Date.now() + delay;

    const timer = setTimeout(() => {
      this.onRetryTimer(issueId);
    }, delay);

    const retryEntry: RetryEntry = {
      issue_id: issueId,
      identifier: info.identifier,
      attempt,
      due_at_ms: dueAtMs,
      timer_handle: timer,
      error: info.error,
    };

    this.state.retry_attempts.set(issueId, retryEntry);

    logger.debug(`Retry scheduled`, {
      issue_id: issueId,
      issue_identifier: info.identifier,
      attempt,
      delay_ms: delay,
    });
  }

  private async onRetryTimer(issueId: string): Promise<void> {
    const retryEntry = this.state.retry_attempts.get(issueId);
    if (!retryEntry) return;

    this.state.retry_attempts.delete(issueId);

    try {
      // Fetch fresh candidates
      const candidates = await this.tracker.fetchCandidateIssues();
      const issue = candidates.find(c => c.id === issueId);

      if (!issue) {
        // Issue no longer a candidate - release claim
        this.state.claimed.delete(issueId);
        logger.info(`Retry: issue no longer candidate, releasing`, {
          issue_id: issueId,
          issue_identifier: retryEntry.identifier,
        });
        return;
      }

      if (this.availableSlots() <= 0) {
        // No slots - requeue
        this.scheduleRetry(issueId, retryEntry.attempt + 1, {
          identifier: issue.identifier,
          error: 'no available orchestrator slots',
        });
        return;
      }

      // Dispatch
      await this.dispatchIssue(issue, retryEntry.attempt);
    } catch (err: any) {
      // Fetch failed - requeue
      this.scheduleRetry(issueId, retryEntry.attempt + 1, {
        identifier: retryEntry.identifier,
        error: `retry poll failed: ${err.message}`,
      });
    }
  }

  private terminateRunningIssue(issueId: string, cleanup: boolean): void {
    const entry = this.state.running.get(issueId);
    if (!entry) return;

    // Stop agent session
    if (entry.worker_handle && typeof entry.worker_handle.stop === 'function') {
      entry.worker_handle.stop();
    }

    // Remove from running
    this.state.running.delete(issueId);
    this.state.claimed.delete(issueId);

    // Add runtime seconds
    const runSeconds = (Date.now() - entry.started_at.getTime()) / 1000;
    this.state.codex_totals.seconds_running += runSeconds;

    // Clean workspace if requested
    if (cleanup) {
      this.workspaceManager.removeWorkspace(entry.identifier);
    }

    logger.info(`Terminated running issue`, {
      issue_id: issueId,
      issue_identifier: entry.identifier,
      cleanup,
    });
  }
}
