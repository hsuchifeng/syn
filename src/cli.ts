#!/usr/bin/env node

/**
 * Symphony CLI Entry Point
 *
 * Usage:
 *   symphony [options]
 *
 * Options:
 *   --workflow <path>   Path to WORKFLOW.md (default: ./WORKFLOW.md)
 *   --port <number>     Enable HTTP server on specified port
 *   --help              Show help
 */

import * as path from 'path';
import * as fs from 'fs';
import { Orchestrator } from './orchestrator';
import { HttpServer } from './http-server';
import { logger } from './logger';

function printUsage(): void {
  console.log(`
Symphony - Autonomous coding agent orchestrator

Usage:
  symphony [options]

Options:
  --workflow <path>   Path to WORKFLOW.md (default: ./WORKFLOW.md)
  --port <number>     Enable HTTP server on specified port
  --help              Show this help message

Configuration:
  Symphony reads configuration from WORKFLOW.md with YAML front matter.
  See SPEC.md for the full configuration schema.

  Supported trackers:
    - linear   (Linear.app)
    - tapd     (Tencent TAPD)

Environment Variables:
  LINEAR_API_KEY      Linear API token
  TAPD_API_KEY        TAPD credentials (format: api_user:api_password)
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  let workflowPath = path.resolve('WORKFLOW.md');
  let port: number | undefined;

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--help':
      case '-h':
        printUsage();
        process.exit(0);
        break;
      case '--workflow':
        if (!args[i + 1]) {
          console.error('Error: --workflow requires a path argument');
          process.exit(1);
        }
        workflowPath = path.resolve(args[++i]);
        break;
      case '--port':
        if (!args[i + 1]) {
          console.error('Error: --port requires a number argument');
          process.exit(1);
        }
        port = parseInt(args[++i], 10);
        if (isNaN(port)) {
          console.error('Error: --port must be a valid number');
          process.exit(1);
        }
        break;
      default:
        console.error(`Unknown option: ${args[i]}`);
        printUsage();
        process.exit(1);
    }
  }

  // Verify workflow file exists
  if (!fs.existsSync(workflowPath)) {
    console.error(`Error: Workflow file not found: ${workflowPath}`);
    process.exit(1);
  }

  logger.info('Starting Symphony', { workflow: workflowPath, port });

  let orchestrator: Orchestrator;
  let httpServer: HttpServer | undefined;

  try {
    orchestrator = new Orchestrator(workflowPath, port);
  } catch (err: any) {
    logger.error(`Failed to initialize orchestrator: ${err.message}`);
    process.exit(1);
  }

  // Start HTTP server if port specified
  const effectivePort = port ?? (orchestrator as any).config?.server?.port;
  if (effectivePort !== undefined && effectivePort !== null) {
    httpServer = new HttpServer(orchestrator, effectivePort);
    try {
      await httpServer.start();
    } catch (err: any) {
      logger.error(`Failed to start HTTP server: ${err.message}`);
      process.exit(1);
    }
  }

  // Graceful shutdown
  const shutdown = async (signal: string) => {
    logger.info(`Received ${signal}, shutting down...`);
    try {
      httpServer?.stop();
      await orchestrator.stop();
      process.exit(0);
    } catch (err: any) {
      logger.error(`Shutdown error: ${err.message}`);
      process.exit(1);
    }
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // Handle uncaught errors
  process.on('uncaughtException', (err) => {
    logger.error(`Uncaught exception: ${err.message}`);
    // Continue running - don't crash the orchestrator
  });

  process.on('unhandledRejection', (reason) => {
    logger.error(`Unhandled rejection: ${reason}`);
  });

  // Start orchestrator
  try {
    await orchestrator.start();
  } catch (err: any) {
    logger.error(`Orchestrator startup failed: ${err.message}`);
    httpServer?.stop();
    process.exit(1);
  }
}

main().catch((err) => {
  logger.error(`Fatal error: ${err.message}`);
  process.exit(1);
});
