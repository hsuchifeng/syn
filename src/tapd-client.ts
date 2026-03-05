/**
 * TAPD Issue Tracker Client (Tencent)
 *
 * Integrates with TAPD REST API to fetch stories/bugs as issues,
 * normalizes them into the Symphony Issue domain model.
 *
 * Configuration:
 *   tracker:
 *     kind: tapd
 *     endpoint: https://api.tapd.cn    # default
 *     api_key: "<api_user>:<api_password>"  # or $TAPD_API_KEY
 *     project_slug: "<workspace_id>"
 *     active_states: "open, in_progress, developing, resolved"
 *     terminal_states: "closed, rejected, done"
 */

import * as https from 'https';
import * as http from 'http';
import { URL } from 'url';
import { Issue, TrackerConfig, BlockedByEntry } from './types';
import { IssueTracker } from './tracker';
import { logger } from './logger';

const NETWORK_TIMEOUT_MS = 30000;
const DEFAULT_PAGE_SIZE = 50;
const DEFAULT_TAPD_ENDPOINT = 'https://api.tapd.cn';

// Default active states for TAPD stories
const DEFAULT_TAPD_ACTIVE_STATES = ['open', 'in_progress', 'developing', 'resolved'];
const DEFAULT_TAPD_TERMINAL_STATES = ['closed', 'rejected', 'done'];

export class TapdClientError extends Error {
  constructor(
    message: string,
    public readonly code: string
  ) {
    super(message);
    this.name = 'TapdClientError';
  }
}

export class TapdClient implements IssueTracker {
  private endpoint: string;
  private apiUser: string;
  private apiPassword: string;
  private workspaceId: string;
  private activeStates: string[];
  private terminalStates: string[];

  constructor(config: TrackerConfig) {
    if (!config.api_key) {
      throw new TapdClientError(
        'Missing TAPD API key (format: "api_user:api_password")',
        'missing_tracker_api_key'
      );
    }
    if (!config.project_slug) {
      throw new TapdClientError(
        'Missing TAPD workspace ID (project_slug)',
        'missing_tracker_project_slug'
      );
    }

    this.endpoint = config.endpoint || DEFAULT_TAPD_ENDPOINT;
    this.workspaceId = config.project_slug;

    // TAPD uses Basic Auth: api_user:api_password
    const parts = config.api_key.split(':');
    if (parts.length < 2) {
      throw new TapdClientError(
        'TAPD api_key must be in format "api_user:api_password"',
        'missing_tracker_api_key'
      );
    }
    this.apiUser = parts[0];
    this.apiPassword = parts.slice(1).join(':');

    this.activeStates = (config.active_states.length > 0 ? config.active_states : DEFAULT_TAPD_ACTIVE_STATES)
      .map(s => s.trim().toLowerCase());
    this.terminalStates = (config.terminal_states.length > 0 ? config.terminal_states : DEFAULT_TAPD_TERMINAL_STATES)
      .map(s => s.trim().toLowerCase());
  }

  async fetchCandidateIssues(): Promise<Issue[]> {
    const allIssues: Issue[] = [];

    // Fetch stories
    const stories = await this.fetchStories();
    allIssues.push(...stories);

    // Fetch bugs
    const bugs = await this.fetchBugs();
    allIssues.push(...bugs);

    // Filter by active states
    return allIssues.filter(issue =>
      this.isActiveState(issue.state)
    );
  }

  async fetchIssuesByStates(stateNames: string[]): Promise<Issue[]> {
    if (stateNames.length === 0) return [];

    const normalizedStates = stateNames.map(s => s.trim().toLowerCase());
    const allIssues: Issue[] = [];

    const stories = await this.fetchStories();
    const bugs = await this.fetchBugs();
    allIssues.push(...stories, ...bugs);

    return allIssues.filter(issue =>
      normalizedStates.includes(issue.state.trim().toLowerCase())
    );
  }

  async fetchIssueStatesByIds(issueIds: string[]): Promise<Issue[]> {
    if (issueIds.length === 0) return [];

    const results: Issue[] = [];

    for (const id of issueIds) {
      try {
        // Determine if story or bug by ID prefix convention or try both
        const issue = await this.fetchIssueById(id);
        if (issue) {
          results.push(issue);
        }
      } catch (err: any) {
        logger.warn(`Failed to fetch TAPD issue ${id}: ${err.message}`);
      }
    }

    return results;
  }

  isActiveState(stateName: string): boolean {
    return this.activeStates.includes(stateName.trim().toLowerCase());
  }

  isTerminalState(stateName: string): boolean {
    return this.terminalStates.includes(stateName.trim().toLowerCase());
  }

  private async fetchStories(): Promise<Issue[]> {
    let page = 1;
    const issues: Issue[] = [];

    while (true) {
      const params = new URLSearchParams({
        workspace_id: this.workspaceId,
        limit: String(DEFAULT_PAGE_SIZE),
        page: String(page),
      });

      const data = await this.request(`/stories?${params.toString()}`);
      const stories = data?.data || [];

      if (!Array.isArray(stories) || stories.length === 0) break;

      for (const item of stories) {
        const story = item.Story || item;
        issues.push(this.normalizeStory(story));
      }

      if (stories.length < DEFAULT_PAGE_SIZE) break;
      page++;
    }

    return issues;
  }

  private async fetchBugs(): Promise<Issue[]> {
    let page = 1;
    const issues: Issue[] = [];

    while (true) {
      const params = new URLSearchParams({
        workspace_id: this.workspaceId,
        limit: String(DEFAULT_PAGE_SIZE),
        page: String(page),
      });

      const data = await this.request(`/bugs?${params.toString()}`);
      const bugs = data?.data || [];

      if (!Array.isArray(bugs) || bugs.length === 0) break;

      for (const item of bugs) {
        const bug = item.Bug || item;
        issues.push(this.normalizeBug(bug));
      }

      if (bugs.length < DEFAULT_PAGE_SIZE) break;
      page++;
    }

    return issues;
  }

  private async fetchIssueById(id: string): Promise<Issue | null> {
    // Try stories first
    try {
      const params = new URLSearchParams({
        workspace_id: this.workspaceId,
        id: id,
      });

      const data = await this.request(`/stories?${params.toString()}`);
      const stories = data?.data || [];
      if (Array.isArray(stories) && stories.length > 0) {
        const story = stories[0].Story || stories[0];
        return this.normalizeStory(story);
      }
    } catch {
      // Fall through to bugs
    }

    // Try bugs
    try {
      const params = new URLSearchParams({
        workspace_id: this.workspaceId,
        id: id,
      });

      const data = await this.request(`/bugs?${params.toString()}`);
      const bugs = data?.data || [];
      if (Array.isArray(bugs) && bugs.length > 0) {
        const bug = bugs[0].Bug || bugs[0];
        return this.normalizeBug(bug);
      }
    } catch {
      // Not found
    }

    return null;
  }

  private normalizeStory(story: any): Issue {
    const priority = this.parsePriority(story.priority);
    const labels = this.parseLabels(story.label || story.custom_field_one);

    return {
      id: String(story.id || ''),
      identifier: `STORY-${story.id || ''}`,
      title: story.name || story.title || '',
      description: story.description || null,
      priority,
      state: this.normalizeTapdStatus(story.status || ''),
      branch_name: null,
      url: story.url || this.buildStoryUrl(story.id),
      labels,
      blocked_by: [],
      created_at: story.created ? new Date(story.created) : null,
      updated_at: story.modified ? new Date(story.modified) : null,
    };
  }

  private normalizeBug(bug: any): Issue {
    const priority = this.parsePriority(bug.priority || bug.severity);
    const labels = this.parseLabels(bug.label || bug.custom_field_one);

    return {
      id: String(bug.id || ''),
      identifier: `BUG-${bug.id || ''}`,
      title: bug.title || bug.name || '',
      description: bug.description || null,
      priority,
      state: this.normalizeTapdStatus(bug.status || ''),
      branch_name: null,
      url: bug.url || this.buildBugUrl(bug.id),
      labels,
      blocked_by: [],
      created_at: bug.created ? new Date(bug.created) : null,
      updated_at: bug.modified ? new Date(bug.modified) : null,
    };
  }

  /**
   * Normalize TAPD status strings to lowercase.
   * TAPD uses Chinese status names or English depending on workspace language.
   * Common mappings:
   *   规划中/open -> open
   *   开发中/in_progress/developing -> developing
   *   已解决/resolved -> resolved
   *   已关闭/closed -> closed
   *   已拒绝/rejected -> rejected
   */
  private normalizeTapdStatus(status: string): string {
    const statusMap: Record<string, string> = {
      '规划中': 'open',
      '新': 'open',
      'new': 'open',
      '接受/处理': 'in_progress',
      '开发中': 'developing',
      'developing': 'developing',
      'in_progress': 'in_progress',
      '已实现': 'resolved',
      '已解决': 'resolved',
      'resolved': 'resolved',
      '已验证': 'resolved',
      '已关闭': 'closed',
      'closed': 'closed',
      '已拒绝': 'rejected',
      'rejected': 'rejected',
      '已完成': 'done',
      'done': 'done',
    };

    const normalized = status.trim().toLowerCase();
    return statusMap[normalized] || statusMap[status.trim()] || normalized;
  }

  private parsePriority(value: any): number | null {
    if (value === undefined || value === null) return null;
    // TAPD priorities: "high", "medium", "low", "nice to have" or numeric
    const priorityMap: Record<string, number> = {
      'urgent': 1,
      '紧急': 1,
      'high': 2,
      '高': 2,
      'medium': 3,
      '中': 3,
      'low': 4,
      '低': 4,
      'nice to have': 4,
      '无关紧要': 4,
    };

    if (typeof value === 'number') return value;
    const str = String(value).trim().toLowerCase();
    return priorityMap[str] ?? null;
  }

  private parseLabels(value: any): string[] {
    if (!value) return [];
    if (Array.isArray(value)) return value.map(l => String(l).toLowerCase());
    if (typeof value === 'string') {
      return value.split('|').map(l => l.trim().toLowerCase()).filter(Boolean);
    }
    return [];
  }

  private buildStoryUrl(storyId: string): string | null {
    if (!storyId) return null;
    return `https://www.tapd.cn/${this.workspaceId}/prong/stories/view/${storyId}`;
  }

  private buildBugUrl(bugId: string): string | null {
    if (!bugId) return null;
    return `https://www.tapd.cn/${this.workspaceId}/bugtrace/bugs/view?bug_id=${bugId}`;
  }

  private async request(path: string): Promise<any> {
    const url = new URL(path, this.endpoint);

    const auth = Buffer.from(`${this.apiUser}:${this.apiPassword}`).toString('base64');

    const options: https.RequestOptions = {
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname + url.search,
      method: 'GET',
      headers: {
        'Authorization': `Basic ${auth}`,
        'Content-Type': 'application/json',
      },
      timeout: NETWORK_TIMEOUT_MS,
    };

    return new Promise((resolve, reject) => {
      const transport = url.protocol === 'https:' ? https : http;
      const req = transport.request(options as any, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            reject(new TapdClientError(
              `TAPD API returned status ${res.statusCode}: ${data.slice(0, 500)}`,
              'tapd_api_status'
            ));
            return;
          }
          try {
            const parsed = JSON.parse(data);
            if (parsed.status !== 1 && parsed.info !== 'success') {
              logger.warn('TAPD API warning', { info: parsed.info });
            }
            resolve(parsed);
          } catch {
            reject(new TapdClientError(
              'Failed to parse TAPD API response',
              'tapd_unknown_payload'
            ));
          }
        });
      });

      req.on('error', (err) => {
        reject(new TapdClientError(
          `TAPD API request failed: ${err.message}`,
          'tapd_api_request'
        ));
      });

      req.on('timeout', () => {
        req.destroy();
        reject(new TapdClientError(
          'TAPD API request timed out',
          'tapd_api_request'
        ));
      });

      req.end();
    });
  }
}
