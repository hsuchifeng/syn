/**
 * Optional HTTP Server Extension
 *
 * Provides:
 * - Human-readable dashboard at /
 * - JSON REST API at /api/v1/*
 *
 * Endpoints:
 * - GET /api/v1/state - System state summary
 * - GET /api/v1/:issue_identifier - Issue details
 * - POST /api/v1/refresh - Trigger immediate poll
 */

import * as http from 'http';
import { Orchestrator } from './orchestrator';
import { logger } from './logger';

export class HttpServer {
  private server: http.Server | null = null;
  private orchestrator: Orchestrator;
  private port: number;

  constructor(orchestrator: Orchestrator, port: number) {
    this.orchestrator = orchestrator;
    this.port = port;
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      this.handleRequest(req, res);
    });

    return new Promise((resolve, reject) => {
      this.server!.listen(this.port, '127.0.0.1', () => {
        const addr = this.server!.address() as any;
        logger.info(`HTTP server listening on http://127.0.0.1:${addr.port}`);
        resolve();
      });
      this.server!.on('error', reject);
    });
  }

  stop(): void {
    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    try {
      if (pathname === '/' && req.method === 'GET') {
        this.serveDashboard(req, res);
      } else if (pathname === '/api/v1/state' && req.method === 'GET') {
        this.serveState(req, res);
      } else if (pathname === '/api/v1/refresh' && req.method === 'POST') {
        this.serveRefresh(req, res);
      } else if (pathname.startsWith('/api/v1/') && req.method === 'GET') {
        const identifier = decodeURIComponent(pathname.slice('/api/v1/'.length));
        this.serveIssueDetails(req, res, identifier);
      } else if (pathname.startsWith('/api/v1/')) {
        this.sendError(res, 405, 'method_not_allowed', 'Method not allowed');
      } else {
        this.sendError(res, 404, 'not_found', 'Not found');
      }
    } catch (err: any) {
      logger.error(`HTTP handler error: ${err.message}`);
      this.sendError(res, 500, 'internal_error', 'Internal server error');
    }
  }

  private serveDashboard(_req: http.IncomingMessage, res: http.ServerResponse): void {
    const snapshot = this.orchestrator.getSnapshot();

    const runningRows = snapshot.running.map((r: any) => `
      <tr>
        <td>${this.esc(r.issue_identifier)}</td>
        <td>${this.esc(r.state)}</td>
        <td>${this.esc(r.session_id || '-')}</td>
        <td>${r.turn_count}</td>
        <td>${this.esc(r.last_event || '-')}</td>
        <td>${this.esc(r.last_message || '-')}</td>
        <td>${r.tokens.total_tokens}</td>
        <td>${this.esc(r.started_at)}</td>
      </tr>
    `).join('');

    const retryRows = snapshot.retrying.map((r: any) => `
      <tr>
        <td>${this.esc(r.issue_identifier)}</td>
        <td>${r.attempt}</td>
        <td>${this.esc(r.due_at)}</td>
        <td>${this.esc(r.error || '-')}</td>
      </tr>
    `).join('');

    const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Symphony Dashboard</title>
  <meta http-equiv="refresh" content="10">
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, monospace; margin: 2rem; background: #0d1117; color: #c9d1d9; }
    h1 { color: #58a6ff; }
    h2 { color: #8b949e; margin-top: 2rem; }
    table { border-collapse: collapse; width: 100%; margin: 1rem 0; }
    th, td { border: 1px solid #30363d; padding: 0.5rem 0.75rem; text-align: left; }
    th { background: #161b22; color: #58a6ff; }
    tr:hover { background: #161b22; }
    .stat { display: inline-block; margin: 0.5rem 1rem; padding: 0.5rem 1rem; background: #161b22; border-radius: 6px; }
    .stat-label { font-size: 0.8rem; color: #8b949e; }
    .stat-value { font-size: 1.2rem; font-weight: bold; color: #58a6ff; }
    .empty { color: #8b949e; font-style: italic; }
  </style>
</head>
<body>
  <h1>Symphony Dashboard</h1>

  <div>
    <div class="stat">
      <div class="stat-label">Running</div>
      <div class="stat-value">${snapshot.running.length}</div>
    </div>
    <div class="stat">
      <div class="stat-label">Retrying</div>
      <div class="stat-value">${snapshot.retrying.length}</div>
    </div>
    <div class="stat">
      <div class="stat-label">Total Tokens</div>
      <div class="stat-value">${snapshot.codex_totals.total_tokens.toLocaleString()}</div>
    </div>
    <div class="stat">
      <div class="stat-label">Runtime (s)</div>
      <div class="stat-value">${snapshot.codex_totals.seconds_running}</div>
    </div>
  </div>

  <h2>Running Sessions</h2>
  ${snapshot.running.length > 0 ? `
    <table>
      <thead>
        <tr>
          <th>Issue</th>
          <th>State</th>
          <th>Session</th>
          <th>Turns</th>
          <th>Last Event</th>
          <th>Last Message</th>
          <th>Tokens</th>
          <th>Started</th>
        </tr>
      </thead>
      <tbody>${runningRows}</tbody>
    </table>
  ` : '<p class="empty">No active sessions</p>'}

  <h2>Retry Queue</h2>
  ${snapshot.retrying.length > 0 ? `
    <table>
      <thead>
        <tr>
          <th>Issue</th>
          <th>Attempt</th>
          <th>Due At</th>
          <th>Error</th>
        </tr>
      </thead>
      <tbody>${retryRows}</tbody>
    </table>
  ` : '<p class="empty">No pending retries</p>'}

  <p style="color:#8b949e;font-size:0.8rem;margin-top:2rem;">
    Auto-refreshes every 10 seconds. Last rendered: ${new Date().toISOString()}
  </p>
</body>
</html>`;

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  }

  private serveState(_req: http.IncomingMessage, res: http.ServerResponse): void {
    const snapshot = this.orchestrator.getSnapshot();
    this.sendJson(res, 200, snapshot);
  }

  private serveIssueDetails(
    _req: http.IncomingMessage,
    res: http.ServerResponse,
    identifier: string
  ): void {
    const details = this.orchestrator.getIssueDetails(identifier);
    if (!details) {
      this.sendError(res, 404, 'not_found', `Issue ${identifier} not found`);
      return;
    }
    this.sendJson(res, 200, details);
  }

  private serveRefresh(_req: http.IncomingMessage, res: http.ServerResponse): void {
    this.orchestrator.triggerRefresh();
    this.sendJson(res, 202, {
      queued: true,
      coalesced: false,
      requested_at: new Date().toISOString(),
      operations: ['poll', 'reconciliation'],
    });
  }

  private sendJson(res: http.ServerResponse, status: number, data: any): void {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data, null, 2));
  }

  private sendError(
    res: http.ServerResponse,
    status: number,
    code: string,
    message: string
  ): void {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code, message } }));
  }

  private esc(str: string): string {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
}
