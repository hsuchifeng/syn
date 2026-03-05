/**
 * Issue Tracker Interface
 *
 * Abstraction layer for issue tracker integrations.
 * Supports Linear and TAPD (Tencent).
 */

import { Issue, TrackerConfig } from './types';

export interface IssueTracker {
  /**
   * Fetch candidate issues in active states for the project.
   */
  fetchCandidateIssues(): Promise<Issue[]>;

  /**
   * Fetch issues by specific state names (used for terminal cleanup).
   */
  fetchIssuesByStates(stateNames: string[]): Promise<Issue[]>;

  /**
   * Fetch current states for specific issue IDs (reconciliation).
   */
  fetchIssueStatesByIds(issueIds: string[]): Promise<Issue[]>;

  /**
   * Check if a state name is in the active states list.
   */
  isActiveState(stateName: string): boolean;

  /**
   * Check if a state name is in the terminal states list.
   */
  isTerminalState(stateName: string): boolean;
}

export function createTracker(config: TrackerConfig): IssueTracker {
  switch (config.kind) {
    case 'linear': {
      const { LinearClient } = require('./linear-client');
      return new LinearClient(config);
    }
    case 'tapd': {
      const { TapdClient } = require('./tapd-client');
      return new TapdClient(config);
    }
    default:
      throw new Error(`Unsupported tracker kind: ${config.kind}`);
  }
}
