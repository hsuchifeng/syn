/**
 * Workspace Manager
 *
 * Maps issue identifiers to workspace paths, ensures directories exist,
 * runs lifecycle hooks, and cleans workspaces for terminal issues.
 *
 * Safety invariants:
 * 1. Agent only runs in per-issue workspace path
 * 2. Workspace path stays inside root
 * 3. Workspace key is sanitized to [A-Za-z0-9._-]
 */

import * as fs from 'fs';
import * as path from 'path';
import { execSync } from 'child_process';
import { Workspace, HooksConfig } from './types';
import { logger } from './logger';

export class WorkspaceError extends Error {
  constructor(
    message: string,
    public readonly code: string
  ) {
    super(message);
    this.name = 'WorkspaceError';
  }
}

/**
 * Sanitize issue identifier to safe directory name.
 * Replace any character not in [A-Za-z0-9._-] with _.
 */
export function sanitizeWorkspaceKey(identifier: string): string {
  return identifier.replace(/[^A-Za-z0-9._-]/g, '_');
}

/**
 * Validate that workspace path is contained within root.
 */
function validatePathContainment(workspacePath: string, root: string): void {
  const normalizedWs = path.resolve(workspacePath);
  const normalizedRoot = path.resolve(root);
  if (!normalizedWs.startsWith(normalizedRoot + path.sep) && normalizedWs !== normalizedRoot) {
    throw new WorkspaceError(
      `Workspace path ${normalizedWs} is outside root ${normalizedRoot}`,
      'invalid_workspace_path'
    );
  }
}

export class WorkspaceManager {
  private root: string;
  private hooks: HooksConfig;

  constructor(root: string, hooks: HooksConfig) {
    this.root = path.resolve(root);
    this.hooks = hooks;
  }

  /**
   * Create or reuse a workspace for the given issue identifier.
   */
  createForIssue(identifier: string): Workspace {
    const workspaceKey = sanitizeWorkspaceKey(identifier);
    const wsPath = path.join(this.root, workspaceKey);

    // Validate containment
    validatePathContainment(wsPath, this.root);

    // Ensure root exists
    fs.mkdirSync(this.root, { recursive: true });

    let createdNow = false;

    if (fs.existsSync(wsPath)) {
      const stat = fs.statSync(wsPath);
      if (!stat.isDirectory()) {
        throw new WorkspaceError(
          `Path exists but is not a directory: ${wsPath}`,
          'workspace_not_directory'
        );
      }
    } else {
      fs.mkdirSync(wsPath, { recursive: true });
      createdNow = true;
    }

    const workspace: Workspace = {
      path: wsPath,
      workspace_key: workspaceKey,
      created_now: createdNow,
    };

    // Run after_create hook only on new creation
    if (createdNow && this.hooks.after_create) {
      try {
        this.runHook('after_create', this.hooks.after_create, wsPath);
      } catch (err: any) {
        // after_create failure is fatal to creation
        throw new WorkspaceError(
          `after_create hook failed: ${err.message}`,
          'hook_failure'
        );
      }
    }

    return workspace;
  }

  /**
   * Run the before_run hook. Failure is fatal to the attempt.
   */
  runBeforeRunHook(workspacePath: string): void {
    if (this.hooks.before_run) {
      this.runHook('before_run', this.hooks.before_run, workspacePath);
    }
  }

  /**
   * Run the after_run hook. Failure is logged but ignored.
   */
  runAfterRunHook(workspacePath: string): void {
    if (this.hooks.after_run) {
      try {
        this.runHook('after_run', this.hooks.after_run, workspacePath);
      } catch (err: any) {
        logger.warn(`after_run hook failed (ignored): ${err.message}`, {
          workspace_path: workspacePath,
        });
      }
    }
  }

  /**
   * Run the before_remove hook. Failure is logged but ignored.
   */
  runBeforeRemoveHook(workspacePath: string): void {
    if (this.hooks.before_remove) {
      try {
        this.runHook('before_remove', this.hooks.before_remove, workspacePath);
      } catch (err: any) {
        logger.warn(`before_remove hook failed (ignored): ${err.message}`, {
          workspace_path: workspacePath,
        });
      }
    }
  }

  /**
   * Remove a workspace directory.
   */
  removeWorkspace(identifier: string): void {
    const workspaceKey = sanitizeWorkspaceKey(identifier);
    const wsPath = path.join(this.root, workspaceKey);

    validatePathContainment(wsPath, this.root);

    if (fs.existsSync(wsPath)) {
      this.runBeforeRemoveHook(wsPath);
      try {
        fs.rmSync(wsPath, { recursive: true, force: true });
        logger.info(`Workspace removed: ${wsPath}`, { issue_identifier: identifier });
      } catch (err: any) {
        logger.warn(`Failed to remove workspace: ${err.message}`, {
          issue_identifier: identifier,
          workspace_path: wsPath,
        });
      }
    }
  }

  /**
   * Get workspace path for an issue identifier.
   */
  getWorkspacePath(identifier: string): string {
    const workspaceKey = sanitizeWorkspaceKey(identifier);
    return path.join(this.root, workspaceKey);
  }

  /**
   * Validate that agent cwd matches the expected workspace path.
   */
  validateAgentCwd(cwd: string, expectedWorkspacePath: string): void {
    const normalizedCwd = path.resolve(cwd);
    const normalizedExpected = path.resolve(expectedWorkspacePath);
    if (normalizedCwd !== normalizedExpected) {
      throw new WorkspaceError(
        `Agent cwd ${normalizedCwd} does not match workspace ${normalizedExpected}`,
        'invalid_workspace_cwd'
      );
    }
    validatePathContainment(normalizedCwd, this.root);
  }

  private runHook(name: string, script: string, workspacePath: string): void {
    logger.debug(`Running hook: ${name}`, { workspace_path: workspacePath });

    try {
      execSync(`bash -lc ${JSON.stringify(script)}`, {
        cwd: workspacePath,
        timeout: this.hooks.timeout_ms,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env },
      });
      logger.debug(`Hook completed: ${name}`, { workspace_path: workspacePath });
    } catch (err: any) {
      const output = err.stdout?.toString().slice(0, 500) || '';
      const stderr = err.stderr?.toString().slice(0, 500) || '';
      throw new Error(
        `Hook ${name} failed (exit ${err.status}): ${stderr || output || err.message}`
      );
    }
  }
}
