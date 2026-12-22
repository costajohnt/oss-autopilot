import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';

// Mock core dependencies (required by server.ts -> tools.ts/resources.ts/prompts.ts)
vi.mock('@oss-autopilot/core/commands', () => ({
  runDaily: vi.fn(),
  runStatus: vi.fn(),
  runStrategy: vi.fn(),
  runEval: vi.fn(),
  runSearch: vi.fn(),
  runVet: vi.fn(),
  runVerifyIssue: vi.fn(),
  runIssueThread: vi.fn(),
  runVetList: vi.fn(),
  runTrack: vi.fn(),
  runComplianceScore: vi.fn(),
  runRepoVet: vi.fn(),
  runComments: vi.fn(),
  runPost: vi.fn(),
  runClaim: vi.fn(),
  runConfig: vi.fn(),
  runInit: vi.fn(),
  runSetup: vi.fn(),
  runCheckSetup: vi.fn(),
  runStartup: vi.fn(),
  runDismiss: vi.fn(),
  runUndismiss: vi.fn(),
  runWorkClaim: vi.fn(),
  runWorkFinish: vi.fn(),
  runWorkRelease: vi.fn(),
  runWorkList: vi.fn(),
  runMove: vi.fn(),
  runFeatures: vi.fn(),
  MAX_SEARCH_RESULTS: 100,
  DEFAULT_SEARCH_RESULTS: 15,
  MAX_FEATURES_RESULTS: 100,
}));

vi.mock('@oss-autopilot/core', () => ({
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  getStateManager: vi.fn().mockReturnValue({
    getState: vi.fn().mockReturnValue({
      lastDigest: { openPRs: [], shelvedPRs: [] },
    }),
  }),
  getGitHubTokenAsync: vi.fn().mockResolvedValue(null),
  ensureGistPersistence: vi.fn().mockResolvedValue(undefined),
  getSetupKeys: () => ['username', 'languages', 'minStars'],
  getConfigKeys: () => ['username', 'add-label', 'remove-label'],
  getKeyTrust: () => 'preference',
  CONFIG_KEY_REGISTRY: [],
}));

// Mock StdioServerTransport — must use function() not arrow to support `new`
// Needs start/close methods since McpServer.connect() calls transport.start()
vi.mock('@modelcontextprotocol/server/stdio', () => ({
  StdioServerTransport: vi.fn().mockImplementation(function () {
    return { start: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined) };
  }),
}));

// Mock HTTP server
const mockListen = vi.fn((_port: number, _host: string, cb: () => void) => cb());
const mockClose = vi.fn();
const mockOn = vi.fn();
const mockHttpServer = { listen: mockListen, close: mockClose, on: mockOn };

vi.mock('node:http', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:http')>();
  return {
    ...original,
    createServer: vi.fn((_handler: unknown) => mockHttpServer),
  };
});

// Mock the Node adapter around createMcpHandler: the handler it returns serves each request.
const mockHandleRequest = vi.fn().mockResolvedValue(undefined);
vi.mock('@modelcontextprotocol/node', () => ({
  toNodeHandler: vi.fn(() => mockHandleRequest),
}));

// Mock auth.js so tests don't touch the real ~/.oss-autopilot/mcp.token
// (#1028). Tests pass the stub token through the Authorization header.
// `vi.hoisted` is required because vi.mock factories are hoisted above the
// file; a plain `const` outside the factory would be `undefined` at mock
// resolution time.
const { TEST_TOKEN } = vi.hoisted(() => ({
  TEST_TOKEN: 'test-bearer-token-0123456789abcdef0123456789abcdef012345678',
}));
vi.mock('./auth.js', () => ({
  ensureHttpToken: vi.fn().mockResolvedValue({
    token: TEST_TOKEN,
    path: '/tmp/fake-mcp-token',
    freshlyGenerated: false,
  }),
  validateBearerToken: vi.fn(
    (header: string | undefined, expected: string) => typeof header === 'string' && header === `Bearer ${expected}`,
  ),
  isValidHost: vi.fn(
    (host: string | undefined, port: number) => host === `127.0.0.1:${port}` || host === `localhost:${port}`,
  ),
}));

import { main, ENTRY_SUFFIXES, isEntryPoint, requestPath } from './index.js';

/** The 'error' listener main() put on the HTTP server, which Node calls when the bind fails (#2201). */
async function errorListener(): Promise<(err: NodeJS.ErrnoException) => void> {
  process.argv = ['node', 'test', '--http', '--port=3001'];
  await main();
  const registration = mockOn.mock.calls.find(([event]) => event === 'error');
  expect(registration).toBeDefined();
  return registration![1] as (err: NodeJS.ErrnoException) => void;
}

// Sentinel error for mocked process.exit
class ExitError extends Error {
  constructor(public code: number) {
    super(`process.exit(${code})`);
  }
}

describe('main() in-process', () => {
  const originalArgv = process.argv;
  let mockExit: ReturnType<typeof vi.spyOn>;

  beforeAll(() => {
    process.setMaxListeners(20); // Avoid MaxListenersExceededWarning
  });

  beforeEach(() => {
    vi.clearAllMocks();
    // Mock process.exit to throw so execution stops
    mockExit = vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
      throw new ExitError(code ?? 0);
    }) as never);
  });

  afterEach(() => {
    process.argv = originalArgv;
    mockExit.mockRestore();
    // Clean up SIGINT/SIGTERM listeners added by main()
    process.removeAllListeners('SIGINT');
    process.removeAllListeners('SIGTERM');
  });

  afterAll(() => {
    process.setMaxListeners(10);
  });

  describe('stdio mode', () => {
    it('starts stdio transport when no --http flag', async () => {
      process.argv = ['node', 'test'];

      await main();

      const { StdioServerTransport } = await import('@modelcontextprotocol/server/stdio');
      expect(StdioServerTransport).toHaveBeenCalled();
    });
  });

  describe('HTTP mode - port parsing', () => {
    it('uses default port 3001 when --http and no --port', async () => {
      process.argv = ['node', 'test', '--http'];

      await main();

      expect(mockListen).toHaveBeenCalledWith(3001, '127.0.0.1', expect.any(Function));
    });

    it('parses --port=N form', async () => {
      process.argv = ['node', 'test', '--http', '--port=8080'];

      await main();

      expect(mockListen).toHaveBeenCalledWith(8080, '127.0.0.1', expect.any(Function));
    });

    it('parses --port N (space form)', async () => {
      process.argv = ['node', 'test', '--http', '--port', '9090'];

      await main();

      expect(mockListen).toHaveBeenCalledWith(9090, '127.0.0.1', expect.any(Function));
    });
  });

  describe('HTTP mode - port validation', () => {
    it('exits with error for port 0', async () => {
      process.argv = ['node', 'test', '--http', '--port=0'];

      await expect(main()).rejects.toThrow(ExitError);
      expect(mockExit).toHaveBeenCalledWith(1);
    });

    it('exits with error for port > 65535', async () => {
      process.argv = ['node', 'test', '--http', '--port=70000'];

      await expect(main()).rejects.toThrow(ExitError);
      expect(mockExit).toHaveBeenCalledWith(1);
    });

    it('exits with error for NaN port', async () => {
      process.argv = ['node', 'test', '--http', '--port=abc'];

      await expect(main()).rejects.toThrow(ExitError);
      expect(mockExit).toHaveBeenCalledWith(1);
    });
  });

  describe('HTTP mode - port in use (#2201)', () => {
    it('prints one line naming the port and exits 1 when the port is in use', async () => {
      const onError = await errorListener();
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

      expect(() =>
        onError(Object.assign(new Error('listen EADDRINUSE: address already in use'), { code: 'EADDRINUSE' })),
      ).toThrow(ExitError);

      expect(mockExit).toHaveBeenCalledWith(1);
      expect(consoleError).toHaveBeenCalledTimes(1);
      expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('Port 3001 on 127.0.0.1 is already in use'));
      expect(consoleError).not.toHaveBeenCalledWith(expect.objectContaining({ stack: expect.anything() }));
      consoleError.mockRestore();
    });

    it('prints the message of any other bind failure and exits 1', async () => {
      const onError = await errorListener();
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

      expect(() => onError(Object.assign(new Error('listen EACCES: permission denied'), { code: 'EACCES' }))).toThrow(
        ExitError,
      );

      expect(consoleError).toHaveBeenCalledWith('Could not listen on 127.0.0.1:3001: listen EACCES: permission denied');
      consoleError.mockRestore();
    });
  });

  describe('HTTP mode - request handling', () => {
    // Structural stand-in for http.IncomingMessage; the handler only reads
    // url, method, and headers.
    type FakeRequest = { url?: string; method?: string; headers?: Record<string, string | undefined> };

    async function setupHttpHandler(): Promise<(req: FakeRequest, res: Record<string, unknown>) => Promise<void>> {
      process.argv = ['node', 'test', '--http', '--port=3001'];

      const { createServer: mockCreateServer } = await import('node:http');
      let requestHandler!: (req: FakeRequest, res: Record<string, unknown>) => Promise<void>;
      vi.mocked(mockCreateServer).mockImplementationOnce((handler: unknown) => {
        requestHandler = handler as typeof requestHandler;
        // Partial mock: main() only calls listen/close on the server.
        return mockHttpServer as unknown as ReturnType<typeof mockCreateServer>;
      });

      await main();
      return requestHandler;
    }

    // Common request fixture: every /api/ route now requires a loopback
    // Host header and a bearer token. Tests that exercise the post-auth
    // code paths use this helper; Host/Auth negative tests construct their
    // own request objects directly.
    const withAuthHeaders = (req: Partial<{ url: string; method: string }>) => ({
      url: req.url,
      method: req.method,
      headers: {
        host: '127.0.0.1:3001',
        authorization: `Bearer ${TEST_TOKEN}`,
        // POSTs now require a numeric Content-Length in range (#1028 review).
        // GETs ignore it.
        'content-length': '100',
      },
    });

    it('returns 404 for non-/mcp paths', async () => {
      const handler = await setupHttpHandler();

      const res = { writeHead: vi.fn(), end: vi.fn(), headersSent: false };
      await handler(withAuthHeaders({ url: '/wrong-path', method: 'POST' }), res);

      expect(res.writeHead).toHaveBeenCalledWith(404);
      expect(res.end).toHaveBeenCalledWith('Not Found');
    });

    it.each(['/mcp/', '/mcp?x=1', '/mcp/?x=1'])(
      'serves %s as the endpoint: only the path is compared (#2201)',
      async (url) => {
        const handler = await setupHttpHandler();

        const req = withAuthHeaders({ url, method: 'POST' });
        const res = { writeHead: vi.fn(), end: vi.fn(), headersSent: false };
        await handler(req, res);

        expect(res.writeHead).not.toHaveBeenCalled();
        expect(mockHandleRequest).toHaveBeenCalledWith(req, res);
      },
    );

    it('still answers 404 for a path under /mcp', async () => {
      const handler = await setupHttpHandler();

      const res = { writeHead: vi.fn(), end: vi.fn(), headersSent: false };
      await handler(withAuthHeaders({ url: '/mcp/extra', method: 'POST' }), res);

      expect(res.writeHead).toHaveBeenCalledWith(404);
    });

    it('answers 411 Length Required for a body with no Content-Length, such as a chunked one (#2201)', async () => {
      const handler = await setupHttpHandler();

      const res = { writeHead: vi.fn(), end: vi.fn(), headersSent: false };
      await handler(
        {
          url: '/mcp',
          method: 'POST',
          headers: { host: '127.0.0.1:3001', authorization: `Bearer ${TEST_TOKEN}`, 'transfer-encoding': 'chunked' },
        },
        res,
      );

      expect(res.writeHead).toHaveBeenCalledWith(411);
      expect(res.end).toHaveBeenCalledWith('Length Required');
      expect(mockHandleRequest).not.toHaveBeenCalled();
    });

    it('returns 405 for non-POST to /mcp', async () => {
      const handler = await setupHttpHandler();

      const res = { writeHead: vi.fn(), end: vi.fn(), headersSent: false };
      await handler(withAuthHeaders({ url: '/mcp', method: 'GET' }), res);

      expect(res.writeHead).toHaveBeenCalledWith(405);
      expect(res.end).toHaveBeenCalledWith('Method Not Allowed');
    });

    it('processes valid POST /mcp through transport', async () => {
      const handler = await setupHttpHandler();

      const req = withAuthHeaders({ url: '/mcp', method: 'POST' });
      const res = { writeHead: vi.fn(), end: vi.fn(), headersSent: false };
      await handler(req, res);

      const { toNodeHandler } = await import('@modelcontextprotocol/node');
      expect(toNodeHandler).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ maxRequestBodySize: 1_048_576 }),
      );
      expect(mockHandleRequest).toHaveBeenCalledWith(req, res);
    });

    it('returns 500 on transport error', async () => {
      const handler = await setupHttpHandler();

      mockHandleRequest.mockRejectedValueOnce(new Error('Transport error'));

      const res = { writeHead: vi.fn(), end: vi.fn(), headersSent: false };
      await handler(withAuthHeaders({ url: '/mcp', method: 'POST' }), res);

      expect(res.writeHead).toHaveBeenCalledWith(500);
      expect(res.end).toHaveBeenCalledWith('Internal Server Error');
    });

    it('skips writeHead when headers already sent on error', async () => {
      const handler = await setupHttpHandler();

      mockHandleRequest.mockRejectedValueOnce(new Error('Transport error'));

      const res = { writeHead: vi.fn(), end: vi.fn(), headersSent: true };
      await handler(withAuthHeaders({ url: '/mcp', method: 'POST' }), res);

      expect(res.writeHead).not.toHaveBeenCalled();
    });

    it('rejects requests with an invalid Host header (403)', async () => {
      const handler = await setupHttpHandler();

      const res = { writeHead: vi.fn(), end: vi.fn(), headersSent: false };
      await handler(
        {
          url: '/mcp',
          method: 'POST',
          headers: { host: 'evil.example.com', authorization: `Bearer ${TEST_TOKEN}` },
        },
        res,
      );

      expect(res.writeHead).toHaveBeenCalledWith(403);
      expect(res.end).toHaveBeenCalledWith('Invalid host');
    });

    it('rejects requests with a missing Authorization header (401)', async () => {
      const handler = await setupHttpHandler();

      const res = { writeHead: vi.fn(), end: vi.fn(), headersSent: false };
      await handler(
        {
          url: '/mcp',
          method: 'POST',
          headers: { host: '127.0.0.1:3001', 'content-length': '100' },
        },
        res,
      );

      expect(res.writeHead).toHaveBeenCalledWith(
        401,
        expect.objectContaining({
          'WWW-Authenticate': expect.stringMatching(/Bearer/),
        }),
      );
      expect(res.end).toHaveBeenCalledWith('Unauthorized');
    });

    it('rejects requests whose Content-Length exceeds 1 MiB (413)', async () => {
      const handler = await setupHttpHandler();

      const res = { writeHead: vi.fn(), end: vi.fn(), headersSent: false };
      await handler(
        {
          url: '/mcp',
          method: 'POST',
          headers: {
            host: '127.0.0.1:3001',
            authorization: `Bearer ${TEST_TOKEN}`,
            'content-length': String(1_048_577),
          },
        },
        res,
      );

      expect(res.writeHead).toHaveBeenCalledWith(413);
      expect(res.end).toHaveBeenCalledWith('Payload Too Large');
    });
  });
});

describe('requestPath (#2201)', () => {
  it.each([
    ['/mcp', '/mcp'],
    ['/mcp/', '/mcp'],
    ['/mcp?x=1', '/mcp'],
    ['/mcp/?x=1#frag', '/mcp'],
    ['/mcp/extra', '/mcp/extra'],
    ['/', '/'],
    [undefined, '/'],
  ])('%s compares as %s', (url, expected) => {
    expect(requestPath(url)).toBe(expected);
  });

  it('compares an unparseable URL as nothing', () => {
    expect(requestPath('//[::1')).toBeNull();
  });
});

describe('ENTRY_SUFFIXES', () => {
  it('contains expected paths for isMain detection', () => {
    expect(ENTRY_SUFFIXES).toContain('/mcp-server/src/index.ts');
    expect(ENTRY_SUFFIXES).toContain('/mcp-server/dist/index.js');
    expect(ENTRY_SUFFIXES).toContain('/mcp-server.bundle.cjs');
    expect(ENTRY_SUFFIXES).toContain('/oss-autopilot-mcp');
    expect(ENTRY_SUFFIXES).toHaveLength(4);
  });
});

describe('isEntryPoint', () => {
  it.each([
    '/workspace/mcp-server/src/index.ts',
    '/workspace/mcp-server/dist/index.js',
    '/workspace/node_modules/@oss-autopilot/mcp/dist/mcp-server.bundle.cjs',
    '/usr/local/bin/oss-autopilot-mcp',
    String.raw`C:\workspace\mcp-server\src\index.ts`,
    String.raw`C:\workspace\mcp-server\dist\index.js`,
    String.raw`C:\workspace\node_modules\@oss-autopilot\mcp\dist\mcp-server.bundle.cjs`,
    String.raw`C:\Users\developer\AppData\Roaming\npm\oss-autopilot-mcp`,
  ])('detects a supported entry path: %s', (entryPath) => {
    expect(isEntryPoint(entryPath)).toBe(true);
  });

  it.each([undefined, '', '/workspace/mcp-server/src/server.ts', String.raw`C:\workspace\src\server.js`])(
    'rejects a non-entry path: %s',
    (entryPath) => {
      expect(isEntryPoint(entryPath)).toBe(false);
    },
  );
});
