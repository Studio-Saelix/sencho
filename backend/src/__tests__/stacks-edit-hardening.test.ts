import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from 'vitest';
import request from 'supertest';
import YAML from 'yaml';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from './helpers/setupTestDb';
import { MAX_COMPOSE_ALIAS_COUNT } from '../helpers/composeInputParse';

const {
  mockGetContainersByStack,
  mockGetStackContent,
} = vi.hoisted(() => ({
  mockGetContainersByStack: vi.fn(),
  mockGetStackContent: vi.fn(),
}));

vi.mock('../services/DockerController', async () => {
  const actual = await vi.importActual<typeof import('../services/DockerController')>(
    '../services/DockerController',
  );
  return {
    ...actual,
    default: {
      ...actual.default,
      getInstance: () => ({
        getContainersByStack: mockGetContainersByStack,
      }),
    },
  };
});

vi.mock('../services/FileSystemService', () => ({
  FileSystemService: {
    getInstance: () => ({
      getStacks: vi.fn().mockResolvedValue([]),
      getBaseDir: () => '/tmp/compose',
      hasComposeFile: vi.fn().mockResolvedValue(true),
      getStackContent: mockGetStackContent,
      getStackContentWithMtime: async () => ({
        content: await mockGetStackContent(),
        mtimeMs: 0,
        filename: 'compose.yaml',
      }),
    }),
  },
}));

let tmpDir: string;
let app: import('express').Express;
let authCookie: string;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  authCookie = await loginAsTestAdmin(app);
});

afterAll(() => {
  vi.restoreAllMocks();
  cleanupTestDb(tmpDir);
});

beforeEach(() => {
  mockGetContainersByStack.mockReset();
  mockGetStackContent.mockReset();
});

describe('GET /:stackName/containers — input validation', () => {
  it('returns 400 for a stackName containing path traversal', async () => {
    const res = await request(app)
      .get('/api/stacks/..%2Fetc%2Fpasswd/containers')
      .set('Cookie', authCookie);
    expect(res.status).toBe(400);
    expect(mockGetContainersByStack).not.toHaveBeenCalled();
  });

  it('passes a valid stackName through to the DockerController', async () => {
    mockGetContainersByStack.mockResolvedValue([]);
    const res = await request(app)
      .get('/api/stacks/myapp/containers')
      .set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(mockGetContainersByStack).toHaveBeenCalledWith('myapp');
  });
});

describe('GET /:stackName/services — YAML parse size guard', () => {
  it('returns 413 when the compose file exceeds the parse cap', async () => {
    // 1 MiB cap; produce 1 MiB + 1 byte of content.
    mockGetStackContent.mockResolvedValue('x'.repeat(1_048_577));
    const res = await request(app)
      .get('/api/stacks/myapp/services')
      .set('Cookie', authCookie);
    expect(res.status).toBe(413);
    expect(res.body.error).toMatch(/too large/i);
  });

  it('parses a small compose file normally', async () => {
    mockGetStackContent.mockResolvedValue('services:\n  web:\n    image: nginx\n');
    const res = await request(app)
      .get('/api/stacks/myapp/services')
      .set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(['web']);
  });
});

/** One scalar anchor referenced by `count` services. */
function anchoredCompose(count: number): string {
  let compose = 'x-image: &image nginx:alpine\nservices:\n';
  for (let i = 1; i <= count; i++) compose += `  svc${i}:\n    image: *image\n`;
  return compose;
}

/** Nested alias chain whose weighted expansion exceeds the alias budget. */
function nestedAliasBomb(width: number, depth: number): string {
  let compose = 'x-l0: &l0\n';
  for (let i = 0; i < width; i++) compose += `  - ${i}\n`;
  for (let level = 1; level <= depth; level++) {
    compose += `x-l${level}: &l${level}\n`;
    for (let i = 0; i < width; i++) compose += `  - *l${level - 1}\n`;
  }
  return compose + 'services:\n  web:\n    image: nginx\n';
}

describe('GET /:stackName/services: YAML alias budget', () => {
  it('lists every service when one anchor is referenced more than 100 times', async () => {
    mockGetStackContent.mockResolvedValue(anchoredCompose(101));
    const res = await request(app)
      .get('/api/stacks/myapp/services')
      .set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(101);
    expect(res.body).toContain('svc1');
    expect(res.body).toContain('svc101');
  });

  it('still refuses a nested alias bomb above the finite budget', async () => {
    const bomb = nestedAliasBomb(11, 4);
    // The fixture is valid YAML: with the budget disabled it parses, so the
    // refusal below comes from the alias budget rather than a syntax error.
    expect(YAML.parse(bomb, { maxAliasCount: -1 })).toBeTruthy();
    expect(YAML.parse(nestedAliasBomb(11, 3), { maxAliasCount: MAX_COMPOSE_ALIAS_COUNT })).toBeTruthy();
    mockGetStackContent.mockResolvedValue(bomb);
    const res = await request(app)
      .get('/api/stacks/myapp/services')
      .set('Cookie', authCookie);
    // The route answers the alias budget as a structured refusal, naming the
    // budget rather than reporting a generic failure.
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('compose_inputs_refused');
    expect(res.body.error).toContain('beyond the 10,000-reference budget');
  });
});
