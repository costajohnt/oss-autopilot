#!/usr/bin/env node
/**
 * OSS Autopilot MCP Server
 * Entry point supporting stdio (default) and Streamable HTTP transports.
 */
import { createServer } from './server.js';
import { ensureHttpToken, validateBearerToken, isValidHost } from './auth.js';

export { createServer } from './server.js';
export { registerTools } from './tools.js';
export { registerResources } from './resources.js';
export { registerPrompts } from './prompts.js';

const MAX_BODY_BYTES = 1_048_576; // 1 MiB

const HELP_TEXT = `
OSS Autopilot MCP Server

Usage:
  oss-autopilot-mcp                      Run stdio transport (for MCP clients that spawn subprocesses)
  oss-autopilot-mcp --http [--port N]    Run Streamable HTTP transport on 127.0.0.1 (default port 3001)

Flags:
  --http           Use HTTP transport instead of stdio
  --port <N>       Port for HTTP transport (1-65535, default 3001; accepts --port=N or --port N)
  --help, -h       Show this help and exit
  --version, -v    Show version and exit

See packages/mcp-server/README.md in the oss-autopilot repo (the @oss-autopilot/mcp page on npm) for client configuration examples.
`.trim();

/**
 * The path of a request URL without its query string, and without one
 * trailing slash, so `/mcp/` and `/mcp?x=1` compare equal to `/mcp` (#2201).
 * An unparseable URL compares equal to nothing.
 */
export function requestPath(url = ''): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url, 'http://127.0.0.1');
  } catch {
    return null;
  }
  const { pathname } = parsed;
  return pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
}

async function readVersion(): Promise<string> {
  // Read our own package.json so `--version` doesn't drift from the npm manifest.
  try {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const { dirname, resolve } = await import('node:path');
    const here = typeof __dirname === 'string' ? __dirname : dirname(fileURLToPath(import.meta.url));
    const raw = readFileSync(resolve(here, '..', 'package.json'), 'utf8');
    return String(JSON.parse(raw).version ?? 'unknown');
  } catch {
    return 'unknown';
  }
}

export async function main() {
  const args = process.argv.slice(2);

  // `--help` / `--version` short-circuit BEFORE we try to spin up any
  // transport (#1059 L9). Previously `npx @oss-autopilot/mcp --help` fell
  // through to stdio mode and hung waiting on stdin.
  if (args.includes('--help') || args.includes('-h')) {
    console.log(HELP_TEXT);
    return;
  }
  if (args.includes('--version') || args.includes('-v')) {
    console.log(await readVersion());
    return;
  }

  const httpMode = args.includes('--http');

  if (httpMode) {
    // Parse port from --port=N or --port N.
    //
    // Validates the raw argument before parseInt (#1059 L6) — previously
    // `--port abc` silently became NaN → terse error with no hint at the
    // real problem. Now we reject non-numeric values with a clear message.
    const portArg = args.find((a) => a.startsWith('--port='));
    const portIdx = args.indexOf('--port');
    let port = 3001;
    let portRaw: string | undefined;
    if (portArg) {
      portRaw = portArg.split('=', 2)[1];
    } else if (portIdx >= 0) {
      portRaw = args[portIdx + 1];
      if (portRaw === undefined) {
        // Bare `--port` with no value — don't silently fall back to the
        // default; the user meant to specify something (#1059 L6 follow-up).
        console.error('Missing value for --port. Usage: --port <N> or --port=<N>.');
        process.exit(1);
      }
    }
    if (portRaw !== undefined) {
      if (!/^\d+$/.test(portRaw)) {
        console.error(`Invalid --port value: "${portRaw}". Must be an integer between 1 and 65535.`);
        process.exit(1);
      }
      port = parseInt(portRaw, 10);
    }

    if (isNaN(port) || port < 1 || port > 65_535) {
      console.error(`Invalid port: ${port}. Must be 1-65535.`);
      process.exit(1);
    }

    // Ensure a bearer token exists before accepting any requests (#1028).
    const tokenInfo = await ensureHttpToken();

    const { createServer: createHttpServer } = await import('node:http');
    const { createMcpHandler } = await import('@modelcontextprotocol/server');
    const { toNodeHandler } = await import('@modelcontextprotocol/node');

    // Stateless mode: a fresh server per request, so concurrent requests
    // never share an instance (no race between concurrent connect() calls).
    // createMcpHandler serves protocol 2026-07-28, where every request
    // carries the host's capabilities, so a host that can show a form is
    // asked before a write (#2083). Older revisions get the same stateless
    // per-request serving as before: those servers never see the host's
    // initialize, know no capabilities, and refuse writes.
    //
    // Measurement (#1118, hey -n 1000 -c 10): createServer() costs ~0.87ms
    // per call (~30 registerTool/Resource/Prompt calls into the MCP SDK).
    // Average request latency is 16-19ms (initialize / tools/list), so the
    // registration overhead is 4.6%-5.4% of avg latency and <3% of p95.
    // Real-world MCP HTTP traffic is paced by LLM thinking time and lands
    // far below 500 req/s, so this is not a meaningful bottleneck.
    // Keeping the per-request pattern intact: memoizing the McpServer would
    // either require sharing the instance (the race condition this guards
    // against) or rebuilding wrappers around a cached registry, which adds
    // complexity for ~1ms savings on a request already dominated by I/O.
    const onerror = (err: Error) => console.error('[MCP] Request error:', err);
    const handleMcp = toNodeHandler(
      createMcpHandler(() => createServer(), { onerror }),
      {
        onerror,
        maxRequestBodySize: MAX_BODY_BYTES,
      },
    );

    const httpServer = createHttpServer(async (req, res) => {
      // DNS-rebinding defense: reject Host headers outside the loopback
      // allow-list BEFORE doing any other work (#1028).
      if (!isValidHost(req.headers['host'], port)) {
        res.writeHead(403);
        res.end('Invalid host');
        return;
      }

      // The path alone: `/mcp/` and `/mcp?x=1` are the endpoint too (#2201).
      if (requestPath(req.url) !== '/mcp') {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405);
        res.end('Method Not Allowed');
        return;
      }

      // Require every request to declare a numeric Content-Length within the
      // cap. Rejecting missing / non-numeric / chunked up-front avoids
      // relying on the MCP SDK's transport-internal limits (which are not
      // documented to exist for the streamable HTTP POST reader) and closes
      // the "send chunked to skip the cap" bypass noted in #1028 review.
      // A chunked body of any size has no length to compare: say so (#2201).
      const contentLengthHeader = req.headers['content-length'];
      const contentLength = typeof contentLengthHeader === 'string' ? parseInt(contentLengthHeader, 10) : NaN;
      if (!Number.isFinite(contentLength) || contentLength < 0) {
        res.writeHead(411);
        res.end('Length Required');
        return;
      }
      if (contentLength > MAX_BODY_BYTES) {
        res.writeHead(413);
        res.end('Payload Too Large');
        return;
      }

      // Bearer-token auth: every /mcp request must carry Authorization.
      if (!validateBearerToken(req.headers['authorization'], tokenInfo.token)) {
        res.writeHead(401, { 'WWW-Authenticate': 'Bearer realm="oss-autopilot-mcp"' });
        res.end('Unauthorized');
        return;
      }

      try {
        await handleMcp(req, res);
      } catch (err) {
        onerror(err as Error);
        if (!res.headersSent) {
          res.writeHead(500);
          res.end('Internal Server Error');
        }
      }
    });

    const shutdown = () => {
      // Drain in-flight requests before exiting. Hard-exit after 5s so a
      // hung client cannot prevent shutdown.
      httpServer.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 5000).unref();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    // A port in use (or any other bind failure) used to end in Node's raw
    // stack trace for an unhandled 'error' event (#2201).
    httpServer.on('error', (err: NodeJS.ErrnoException) => {
      console.error(
        err.code === 'EADDRINUSE'
          ? `Port ${port} on 127.0.0.1 is already in use. Stop the other process or pass --port <N>.`
          : `Could not listen on 127.0.0.1:${port}: ${err.message}`,
      );
      process.exit(1);
    });

    httpServer.listen(port, '127.0.0.1', () => {
      console.error(`OSS Autopilot MCP server listening on http://127.0.0.1:${port}/mcp`);
      console.error(
        `Authentication: Bearer token${tokenInfo.freshlyGenerated ? ' (newly generated)' : ''} at ${tokenInfo.path}`,
      );
      console.error('Clients must send: Authorization: Bearer <token-file-contents>');
    });
  } else {
    // Default: stdio transport
    const server = createServer();
    const { StdioServerTransport } = await import('@modelcontextprotocol/server/stdio');
    const transport = new StdioServerTransport();
    await server.connect(transport);
  }
}

// Only run main() when this is the entry point, not when imported as a module
export const ENTRY_SUFFIXES = [
  '/mcp-server/src/index.ts',
  '/mcp-server/dist/index.js',
  '/mcp-server.bundle.cjs',
  '/oss-autopilot-mcp',
];

export function isEntryPoint(entryPath: string | undefined): boolean {
  const normalizedPath = entryPath?.replaceAll('\\', '/');
  return Boolean(normalizedPath && ENTRY_SUFFIXES.some((suffix) => normalizedPath.endsWith(suffix)));
}

const isMain = isEntryPoint(process.argv[1]);

if (isMain) {
  main().catch((err) => {
    console.error('MCP server fatal error:', err);
    process.exit(1);
  });
}
