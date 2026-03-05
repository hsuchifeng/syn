/**
 * Workflow Loader
 *
 * Reads and parses WORKFLOW.md files with YAML front matter and Markdown body.
 *
 * Parsing rules:
 * - If file starts with `---`, parse until next `---` as YAML
 * - Remaining lines are prompt body (trimmed)
 * - If no front matter, entire file is prompt with empty config
 * - Front matter must decode to a map; non-map YAML is an error
 */

import * as fs from 'fs';
import * as yaml from 'js-yaml';
import { WorkflowDefinition } from './types';
import { logger } from './logger';

export class WorkflowLoadError extends Error {
  constructor(
    message: string,
    public readonly code: string
  ) {
    super(message);
    this.name = 'WorkflowLoadError';
  }
}

export function loadWorkflow(filePath: string): WorkflowDefinition {
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf-8');
  } catch (err: any) {
    throw new WorkflowLoadError(
      `Failed to read workflow file: ${filePath}: ${err.message}`,
      'missing_workflow_file'
    );
  }

  return parseWorkflow(content);
}

export function parseWorkflow(content: string): WorkflowDefinition {
  const lines = content.split('\n');

  // Check for YAML front matter
  if (lines[0]?.trim() === '---') {
    const endIndex = findFrontMatterEnd(lines);
    if (endIndex === -1) {
      throw new WorkflowLoadError(
        'Unterminated YAML front matter: missing closing ---',
        'invalid_yaml'
      );
    }

    const yamlContent = lines.slice(1, endIndex).join('\n');
    const bodyLines = lines.slice(endIndex + 1);
    const prompt_template = bodyLines.join('\n').trim();

    let config: any;
    try {
      config = yaml.load(yamlContent);
    } catch (err: any) {
      throw new WorkflowLoadError(
        `Invalid YAML in front matter: ${err.message}`,
        'invalid_yaml'
      );
    }

    // Empty YAML yields null
    if (config === null || config === undefined) {
      config = {};
    }

    // Non-map YAML is an error
    if (typeof config !== 'object' || Array.isArray(config)) {
      throw new WorkflowLoadError(
        'Front matter must be a YAML mapping (object), not a scalar or array',
        'invalid_yaml'
      );
    }

    return { config, prompt_template };
  }

  // No front matter: entire file is prompt with empty config
  return {
    config: {},
    prompt_template: content.trim(),
  };
}

function findFrontMatterEnd(lines: string[]): number {
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      return i;
    }
  }
  return -1;
}
