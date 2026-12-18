import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

const MAX_SESSIONS = 128;
const IDLE_MS = 30 * 60 * 1000;

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {string} message
 * @param {number} [code]
 */
function replyError(res, status, message, code = -32000) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }));
}

/** @param {() => import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} createServer */
export function createMcpHttpService(createServer) {
  /** @type {Map<string, {transport: StreamableHTTPServerTransport, lastUsed: number, activePosts: number}>} */
  const sessions = new Map();
  let starting = 0;
  let stopping = false;

  /** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
  async function route(req, res) {
    const host = (req.headers.host || '').replace(/:\d+$/, '');
    if (!['127.0.0.1', 'localhost'].includes(host)) return replyError(res, 403, 'Invalid Host');
    if (req.url !== '/mcp') return replyError(res, 404, 'Not found');
    if (req.headers.origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.origin)) {
      return replyError(res, 403, 'Invalid Origin');
    }
    if (stopping) return replyError(res, 503, 'MCP service is shutting down');

    const id = req.headers['mcp-session-id'];
    if (id !== undefined) {
      const session = typeof id === 'string' ? sessions.get(id) : null;
      if (!session) return replyError(res, 404, 'MCP session not found');
      const post = req.method === 'POST';
      session.lastUsed = Date.now();
      if (post) session.activePosts++;
      try {
        await session.transport.handleRequest(req, res);
      } finally {
        if (post) session.activePosts--;
        session.lastUsed = Date.now();
      }
      return;
    }

    if (req.method !== 'POST') return replyError(res, 400, 'Mcp-Session-Id header is required');
    if (sessions.size + starting >= MAX_SESSIONS) return replyError(res, 503, 'Too many MCP sessions');
    starting++;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: sessionId => {
        sessions.set(sessionId, { transport, lastUsed: Date.now(), activePosts: 0 });
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    try {
      await createServer().connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      await transport.close();
      throw error;
    } finally {
      starting--;
      if (!transport.sessionId || stopping) await transport.close();
    }
  }

  const server = http.createServer((req, res) => {
    void route(req, res).catch(error => {
      console.error('MCP HTTP request failed:', error.message);
      if (!res.headersSent) replyError(res, 500, 'Internal MCP error', -32603);
      else res.destroy();
    });
  });

  const sweep = setInterval(() => {
    const cutoff = Date.now() - IDLE_MS;
    for (const [id, session] of sessions) {
      if (session.activePosts || session.lastUsed > cutoff) continue;
      sessions.delete(id);
      void session.transport.close().catch(() => {});
    }
  }, 60 * 1000);
  sweep.unref();

  return {
    server,
    async close() {
      stopping = true;
      clearInterval(sweep);
      const stopped = server.listening ? new Promise(resolve => server.close(resolve)) : null;
      const open = Array.from(sessions.values());
      sessions.clear();
      await Promise.allSettled(open.map(({ transport }) => transport.close()));
      server.closeAllConnections?.();
      await stopped;
    },
  };
}
