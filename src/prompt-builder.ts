/**
 * Prompt Builder
 *
 * Strict template rendering using Liquid-compatible engine.
 * Unknown variables and filters fail rendering.
 *
 * Template variables:
 * - issue: normalized issue object
 * - attempt: integer | null (null on first run)
 */

import { Liquid } from 'liquidjs';
import { Issue } from './types';

const DEFAULT_PROMPT = 'Resolve the issue: {{ issue.title }}\n\n{{ issue.description }}';

export class PromptBuildError extends Error {
  constructor(
    message: string,
    public readonly code: string
  ) {
    super(message);
    this.name = 'PromptBuildError';
  }
}

/**
 * Convert an Issue object to a template-safe plain object.
 * All values are stringified for template rendering compatibility.
 */
function issueToTemplateContext(issue: Issue): Record<string, any> {
  return {
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    description: issue.description || '',
    priority: issue.priority !== null ? String(issue.priority) : '',
    state: issue.state,
    branch_name: issue.branch_name || '',
    url: issue.url || '',
    labels: issue.labels,
    blocked_by: issue.blocked_by.map(b => ({
      id: b.id || '',
      identifier: b.identifier || '',
      state: b.state || '',
    })),
    created_at: issue.created_at ? issue.created_at.toISOString() : '',
    updated_at: issue.updated_at ? issue.updated_at.toISOString() : '',
  };
}

export class PromptBuilder {
  private engine: Liquid;

  constructor() {
    this.engine = new Liquid({
      strictVariables: true,
      strictFilters: true,
    });
  }

  /**
   * Render a prompt from the template with issue and attempt context.
   */
  async buildPrompt(
    template: string,
    issue: Issue,
    attempt: number | null
  ): Promise<string> {
    const effectiveTemplate = template || DEFAULT_PROMPT;

    const context = {
      issue: issueToTemplateContext(issue),
      attempt: attempt,
    };

    try {
      const rendered = await this.engine.parseAndRender(effectiveTemplate, context);
      return rendered.trim();
    } catch (err: any) {
      throw new PromptBuildError(
        `Prompt rendering failed: ${err.message}`,
        'prompt_render_error'
      );
    }
  }
}
