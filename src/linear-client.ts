/**
 * Linear Issue Tracker Client
 *
 * Fetches candidate issues, refreshes states, and normalizes
 * Linear API responses into the Symphony Issue domain model.
 */

import * as https from 'https';
import * as http from 'http';
import { URL } from 'url';
import { Issue, TrackerConfig, BlockedByEntry } from './types';
import { logger } from './logger';

const NETWORK_TIMEOUT_MS = 30000;
const DEFAULT_PAGE_SIZE = 50;

export class LinearClientError extends Error {
  constructor(
    message: string,
    public readonly code: string
  ) {
    super(message);
    this.name = 'LinearClientError';
  }
}

interface GraphQLResponse {
  data?: any;
  errors?: Array<{ message: string; [key: string]: any }>;
}

export class LinearClient {
  private endpoint: string;
  private apiKey: string;
  private projectSlug: string;
  private activeStates: string[];
  private terminalStates: string[];

  constructor(config: TrackerConfig) {
    if (!config.api_key) {
      throw new LinearClientError(
        'Missing Linear API key',
        'missing_tracker_api_key'
      );
    }
    if (!config.project_slug) {
      throw new LinearClientError(
        'Missing Linear project slug',
        'missing_tracker_project_slug'
      );
    }

    this.endpoint = config.endpoint || 'https://api.linear.app/graphql';
    this.apiKey = config.api_key;
    this.projectSlug = config.project_slug;
    this.activeStates = config.active_states.map(s => s.trim().toLowerCase());
    this.terminalStates = config.terminal_states.map(s => s.trim().toLowerCase());
  }

  /**
   * Fetch candidate issues in active states for the project.
   */
  async fetchCandidateIssues(): Promise<Issue[]> {
    const stateFilter = this.activeStates.map(s => `"${s}"`).join(', ');
    const issues: Issue[] = [];
    let hasMore = true;
    let afterCursor: string | null = null;

    while (hasMore) {
      const afterClause = afterCursor ? `, after: "${afterCursor}"` : '';
      const query = `
        query {
          issues(
            filter: {
              project: { slugId: { eq: "${this.projectSlug}" } }
              state: { name: { in: [${stateFilter}] } }
            }
            first: ${DEFAULT_PAGE_SIZE}${afterClause}
            orderBy: createdAt
          ) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              id
              identifier
              title
              description
              priority
              url
              branchName
              createdAt
              updatedAt
              state {
                name
              }
              labels {
                nodes {
                  name
                }
              }
              relations(filter: { type: { eq: "blocks" } }) {
                nodes {
                  relatedIssue {
                    id
                    identifier
                    state {
                      name
                    }
                  }
                }
              }
            }
          }
        }
      `;

      const response = await this.executeGraphQL(query);
      const data = response.data?.issues;
      if (!data) {
        throw new LinearClientError(
          'Unexpected response payload from Linear',
          'linear_unknown_payload'
        );
      }

      for (const node of data.nodes || []) {
        issues.push(this.normalizeIssue(node));
      }

      hasMore = data.pageInfo?.hasNextPage === true;
      if (hasMore) {
        afterCursor = data.pageInfo?.endCursor;
        if (!afterCursor) {
          throw new LinearClientError(
            'Missing endCursor in paginated response',
            'linear_missing_end_cursor'
          );
        }
      }
    }

    return issues;
  }

  /**
   * Fetch issues by specific state names (used for terminal cleanup).
   */
  async fetchIssuesByStates(stateNames: string[]): Promise<Issue[]> {
    if (stateNames.length === 0) return [];

    const stateFilter = stateNames.map(s => `"${s}"`).join(', ');
    const issues: Issue[] = [];
    let hasMore = true;
    let afterCursor: string | null = null;

    while (hasMore) {
      const afterClause = afterCursor ? `, after: "${afterCursor}"` : '';
      const query = `
        query {
          issues(
            filter: {
              project: { slugId: { eq: "${this.projectSlug}" } }
              state: { name: { in: [${stateFilter}] } }
            }
            first: ${DEFAULT_PAGE_SIZE}${afterClause}
          ) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              id
              identifier
              state {
                name
              }
            }
          }
        }
      `;

      const response = await this.executeGraphQL(query);
      const data = response.data?.issues;
      if (!data) break;

      for (const node of data.nodes || []) {
        issues.push(this.normalizeIssue(node));
      }

      hasMore = data.pageInfo?.hasNextPage === true;
      if (hasMore) {
        afterCursor = data.pageInfo?.endCursor;
        if (!afterCursor) break;
      }
    }

    return issues;
  }

  /**
   * Fetch current states for specific issue IDs (reconciliation).
   */
  async fetchIssueStatesByIds(issueIds: string[]): Promise<Issue[]> {
    if (issueIds.length === 0) return [];

    const idsStr = issueIds.map(id => `"${id}"`).join(', ');
    const query = `
      query {
        issues(filter: { id: { in: [${idsStr}] } }) {
          nodes {
            id
            identifier
            title
            description
            priority
            url
            branchName
            createdAt
            updatedAt
            state {
              name
            }
            labels {
              nodes {
                name
              }
            }
            relations(filter: { type: { eq: "blocks" } }) {
              nodes {
                relatedIssue {
                  id
                  identifier
                  state {
                    name
                  }
                }
              }
            }
          }
        }
      }
    `;

    const response = await this.executeGraphQL(query);
    const data = response.data?.issues;
    if (!data) return [];

    return (data.nodes || []).map((node: any) => this.normalizeIssue(node));
  }

  /**
   * Execute a raw GraphQL query (for the linear_graphql tool extension).
   */
  async executeRawGraphQL(
    queryStr: string,
    variables?: Record<string, any>
  ): Promise<{ success: boolean; data?: any; errors?: any[] }> {
    try {
      const body: any = { query: queryStr };
      if (variables) body.variables = variables;
      const response = await this.executeGraphQL(queryStr, variables);
      if (response.errors && response.errors.length > 0) {
        return { success: false, data: response.data, errors: response.errors };
      }
      return { success: true, data: response.data };
    } catch (err: any) {
      return { success: false, errors: [{ message: err.message }] };
    }
  }

  /**
   * Normalize a raw Linear issue node into the domain Issue model.
   */
  private normalizeIssue(node: any): Issue {
    const labels: string[] = (node.labels?.nodes || [])
      .map((l: any) => String(l.name || '').toLowerCase());

    const blockedBy: BlockedByEntry[] = (node.relations?.nodes || [])
      .map((rel: any) => {
        const related = rel.relatedIssue || rel.issue || {};
        return {
          id: related.id || null,
          identifier: related.identifier || null,
          state: related.state?.name || null,
        };
      });

    const priority = typeof node.priority === 'number' ? node.priority : null;

    return {
      id: node.id,
      identifier: node.identifier || '',
      title: node.title || '',
      description: node.description || null,
      priority,
      state: node.state?.name || '',
      branch_name: node.branchName || null,
      url: node.url || null,
      labels,
      blocked_by: blockedBy,
      created_at: node.createdAt ? new Date(node.createdAt) : null,
      updated_at: node.updatedAt ? new Date(node.updatedAt) : null,
    };
  }

  /**
   * Check if a state name is in the active states list.
   */
  isActiveState(stateName: string): boolean {
    return this.activeStates.includes(stateName.trim().toLowerCase());
  }

  /**
   * Check if a state name is in the terminal states list.
   */
  isTerminalState(stateName: string): boolean {
    return this.terminalStates.includes(stateName.trim().toLowerCase());
  }

  private async executeGraphQL(
    query: string,
    variables?: Record<string, any>
  ): Promise<GraphQLResponse> {
    const body = JSON.stringify({ query, variables });
    const url = new URL(this.endpoint);

    const options: https.RequestOptions = {
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname + url.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': this.apiKey,
        'Content-Length': Buffer.byteLength(body),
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
            reject(new LinearClientError(
              `Linear API returned status ${res.statusCode}: ${data.slice(0, 500)}`,
              'linear_api_status'
            ));
            return;
          }
          try {
            const parsed = JSON.parse(data);
            if (parsed.errors && parsed.errors.length > 0) {
              logger.warn('Linear GraphQL errors', {
                errors: parsed.errors.map((e: any) => e.message),
              });
            }
            resolve(parsed);
          } catch (err) {
            reject(new LinearClientError(
              'Failed to parse Linear API response',
              'linear_unknown_payload'
            ));
          }
        });
      });

      req.on('error', (err) => {
        reject(new LinearClientError(
          `Linear API request failed: ${err.message}`,
          'linear_api_request'
        ));
      });

      req.on('timeout', () => {
        req.destroy();
        reject(new LinearClientError(
          'Linear API request timed out',
          'linear_api_request'
        ));
      });

      req.write(body);
      req.end();
    });
  }
}
