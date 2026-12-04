import { describe, it, expect } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  assembleAnatomyInput,
  interpolatedVariableNames,
  parseAnatomy,
  parseEnvKeys,
  formatGitSource,
  imageName,
  primaryPublishedHostPort,
} from './anatomy';
import { buildStackAnatomyMarkdown } from './anatomyMarkdown';

const COMPOSE = `services:
  plex:
    image: plexinc/pms-docker
    restart: unless-stopped
    ports:
      - "32400:32400"
      - "1900:1900/udp"
    volumes:
      - ./config:/config
    env_file: .env
    networks:
      - media
networks:
  media:
`;

describe('parseAnatomy', () => {
  it('extracts services, ports, volumes, restart, env file, and networks', () => {
    const a = parseAnatomy(COMPOSE)!;
    expect(a.services).toEqual(['plex']);
    expect(a.ports.plex).toEqual([
      { host: '32400', container: '32400', proto: 'tcp', published: true },
      { host: '1900', container: '1900', proto: 'udp', published: true },
    ]);
    expect(a.volumes.plex).toEqual([{ host: './config', container: '/config' }]);
    expect(a.restart).toBe('unless-stopped');
    expect(a.envFiles).toEqual(['.env']);
    expect(a.networks).toContain('media');
  });

  it('returns null for empty or unparseable compose', () => {
    expect(parseAnatomy('')).toBeNull();
    expect(parseAnatomy('   ')).toBeNull();
    expect(parseAnatomy('::: not yaml :::\n  - [')).toBeNull();
  });

  it('keeps both service names when a YAML 1.1 directive would retype `on`', () => {
    const a = parseAnatomy([
      '%YAML 1.1',
      '---',
      'x-a: &a',
      '  restart: unless-stopped',
      'services:',
      '  on:',
      '    <<: *a',
      '    image: nginx:alpine',
      '  "true":',
      '    <<: *a',
      '    image: alpine',
      '',
    ].join('\n'))!;

    expect(a.services).toEqual(['on', 'true']);
    expect(a.restart).toBe('unless-stopped');
  });

  it('keeps a literal string-tagged merge key without dropping ordinary merges', () => {
    const a = parseAnatomy([
      'x-defaults: &defaults',
      '  restart: unless-stopped',
      '  ports:',
      '    - "8080:80"',
      'x-more: &more',
      '  worker:',
      '    image: alpine',
      '    <<: *defaults',
      'services:',
      '  <<: *more',
      '  web:',
      '    image: nginx:alpine',
      '    labels:',
      '      !!str <<: a literal label key',
      '',
    ].join('\n'))!;

    expect([...a.services].sort()).toEqual(['web', 'worker']);
    expect(a.services).not.toContain('<<');
    expect(a.ports.worker).toEqual([{ host: '8080', container: '80', proto: 'tcp', published: true }]);
    expect(a.restart).toBe('unless-stopped');
  });

  it('parses the 3-part bind-IP port form, picking host and container', () => {
    const a = parseAnatomy('services:\n  web:\n    image: x\n    ports:\n      - "127.0.0.1:8080:80"\n')!;
    expect(a.ports.web).toEqual([{ host: '8080', container: '80', proto: 'tcp', published: true }]);
  });

  it('keeps ports and volumes for service names that shadow Object properties', () => {
    const a = parseAnatomy([
      'services:',
      '  "__proto__":',
      '    image: x',
      '    ports:',
      '      - "18085:80"',
      '  constructor:',
      '    image: x',
      '    volumes:',
      '      - ./data:/data',
      '',
    ].join('\n'))!;
    expect(a.services).toEqual(['__proto__', 'constructor']);
    expect(Object.prototype.hasOwnProperty.call(a.ports, '__proto__')).toBe(true);
    expect(a.ports.__proto__).toEqual([{ host: '18085', container: '80', proto: 'tcp', published: true }]);
    expect(a.ports.constructor).toBeUndefined();
    expect(primaryPublishedHostPort(a.ports)).toBe(18085);
    expect(a.volumes.constructor).toEqual([{ host: './data', container: '/data' }]);
    expect(a.volumes.__proto__).toBeUndefined();
  });

  it('parses long-syntax object ports and volumes', () => {
    const a = parseAnatomy(
      'services:\n  app:\n    image: x\n    ports:\n      - target: 80\n        published: 8080\n        protocol: udp\n    volumes:\n      - type: bind\n        source: ./data\n        target: /data\n',
    )!;
    expect(a.ports.app).toEqual([{ host: '8080', container: '80', proto: 'udp', published: true }]);
    expect(a.volumes.app).toEqual([{ host: './data', container: '/data' }]);
  });

  it('folds a long-syntax protocol written in upper case, so its host port is still linkable', () => {
    const a = parseAnatomy(
      'services:\n  app:\n    image: x\n    ports:\n      - target: 80\n        published: 8080\n        protocol: TCP\n',
    )!;
    expect(a.ports.app).toEqual([{ host: '8080', container: '80', proto: 'tcp', published: true }]);
    expect(primaryPublishedHostPort(a.ports)).toBe(8080);
  });

  it('keeps an unresolved long-syntax protocol template as written', () => {
    const a = parseAnatomy(
      'services:\n  app:\n    image: x\n    ports:\n      - target: 51820\n        published: "51820"\n        protocol: "${WG_PROTO}"\n',
    )!;
    expect(a.ports.app).toEqual([
      { host: '51820', container: '51820', proto: '${WG_PROTO}', published: true },
    ]);
  });

  it('treats ${VAR:-default} as satisfied but ${VAR} as referenced', () => {
    const a = parseAnatomy('services:\n  app:\n    image: x\n    environment:\n      - A=${NEEDED}\n      - B=${HAS:-fallback}\n')!;
    expect(a.referencedVars).toContain('NEEDED');
    expect(a.referencedVars).not.toContain('HAS');
  });

  it('skips the $${ESCAPED} literal (Compose escape)', () => {
    const a = parseAnatomy('services:\n  app:\n    image: x\n    labels:\n      - template=$${ESCAPED}\n')!;
    expect(a.referencedVars).not.toContain('ESCAPED');
  });

  it('skips $$ escaped vars but still catches real interpolations', () => {
    const a = parseAnatomy('services:\n  app:\n    image: x\n    environment:\n      - A=${REAL}\n      - B=$${ESCAPED}\n')!;
    expect(a.referencedVars).toContain('REAL');
    expect(a.referencedVars).not.toContain('ESCAPED');
  });

  it('marks container-only short-form ports as not published', () => {
    const a = parseAnatomy('services:\n  web:\n    image: x\n    ports:\n      - "80"\n')!;
    expect(a.ports.web).toEqual([{ host: '80', container: '80', proto: 'tcp', published: false }]);
  });
});

describe('parseAnatomy YAML alias budget', () => {
  /** One scalar anchor referenced by `count` services. */
  function anchoredCompose(count: number): string {
    let compose = 'x-restart: &restart unless-stopped\nservices:\n';
    for (let i = 1; i <= count; i++) compose += `  svc${i}:\n    restart: *restart\n`;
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

  it('reads every service when one anchor is referenced more than 100 times', () => {
    const a = parseAnatomy(anchoredCompose(101))!;
    expect(a.services).toHaveLength(101);
    expect(a.services).toContain('svc101');
    expect(a.restart).toBe('unless-stopped');
  });

  it('still refuses a nested alias bomb above the finite budget', () => {
    const bomb = nestedAliasBomb(11, 4);
    // The fixture is valid YAML: with the budget disabled it parses, so the
    // refusal below comes from the alias budget rather than a syntax error.
    expect(parseYaml(bomb, { maxAliasCount: -1 })).toBeTruthy();
    expect(parseYaml(nestedAliasBomb(11, 3), { maxAliasCount: 10_000 })).toBeTruthy();
    expect(parseAnatomy(bomb)).toBeNull();
  });
});

describe('interpolation-aware short-form parsing', () => {
  const portsOf = (...specs: string[]) => parseAnatomy([
    'services:',
    '  app:',
    '    image: x',
    '    ports:',
    ...specs.map(s => `      - "${s}"`),
    '',
  ].join('\n'))!.ports.app;

  const volumesOf = (...specs: string[]) => parseAnatomy([
    'services:',
    '  app:',
    '    image: x',
    '    volumes:',
    ...specs.map(s => `      - "${s}"`),
    '',
  ].join('\n'))!.volumes.app;

  it('keeps a defaulted variable host whole instead of reading the bind-IP form', () => {
    expect(portsOf('${WEB_PORT:-8080}:80')).toEqual([
      { host: '${WEB_PORT:-8080}', container: '80', proto: 'tcp', published: true },
    ]);
  });

  it('never yields a fragment of the expression as the host port', () => {
    const rows = portsOf('${WEB_PORT:-8080}:80');
    expect(rows.map(r => r.host)).not.toContain('-8080}');
    expect(rows[0].host).toBe('${WEB_PORT:-8080}');
  });

  it('keeps the protocol suffix beside a variable host', () => {
    expect(portsOf('${DNS_PORT:-5353}:53/udp')).toEqual([
      { host: '${DNS_PORT:-5353}', container: '53', proto: 'udp', published: true },
    ]);
  });

  it('reads the variable as the host in the bind-IP form', () => {
    expect(portsOf('127.0.0.1:${P:-8080}:80')).toEqual([
      { host: '${P:-8080}', container: '80', proto: 'tcp', published: true },
    ]);
  });

  it('reads a literal host port when the bind address is a variable', () => {
    expect(portsOf('${BIND:-0.0.0.0}:8080:80')).toEqual([
      { host: '8080', container: '80', proto: 'tcp', published: true },
    ]);
  });

  it('handles a nested default expression', () => {
    expect(portsOf('${A:-${B:-8080}}:80')).toEqual([
      { host: '${A:-${B:-8080}}', container: '80', proto: 'tcp', published: true },
    ]);
  });

  it('handles a variable with no default', () => {
    expect(portsOf('${WEB_PORT}:80')).toEqual([
      { host: '${WEB_PORT}', container: '80', proto: 'tcp', published: true },
    ]);
  });

  it('parses a bracketed IPv6 bind address', () => {
    expect(portsOf('[::1]:8080:80')).toEqual([
      { host: '8080', container: '80', proto: 'tcp', published: true },
    ]);
  });

  it('keeps a whole variable in the long published form', () => {
    const a = parseAnatomy(
      'services:\n  app:\n    image: x\n    ports:\n      - target: 80\n        published: "${WEB_PORT:-8080}"\n',
    )!;
    expect(a.ports.app).toEqual([
      { host: '${WEB_PORT:-8080}', container: '80', proto: 'tcp', published: true },
    ]);
  });

  it('keeps a whole variable in a volume host path, with and without a mode', () => {
    expect(volumesOf('${DATA_DIR:-./data}:/data')).toEqual([
      { host: '${DATA_DIR:-./data}', container: '/data' },
    ]);
    expect(volumesOf('${DATA_DIR:-./data}:/data:ro')).toEqual([
      { host: '${DATA_DIR:-./data}', container: '/data' },
    ]);
  });

  it('leaves literal short forms exactly as before', () => {
    expect(portsOf('8080:80', '127.0.0.1:8080:80', '80')).toEqual([
      { host: '8080', container: '80', proto: 'tcp', published: true },
      { host: '8080', container: '80', proto: 'tcp', published: true },
      { host: '80', container: '80', proto: 'tcp', published: false },
    ]);
    expect(volumesOf('./data:/data:ro')).toEqual([{ host: './data', container: '/data' }]);
  });
});

describe('interpolatedVariableNames', () => {
  it('lists the referenced names in order, without duplicates', () => {
    expect(interpolatedVariableNames('${A:-1}:${B}')).toEqual(['A', 'B']);
    expect(interpolatedVariableNames('${A}:${A}')).toEqual(['A']);
    // The shared interpolation pattern reads the outer name of a nested default;
    // the inner fallback is a value, and the host port is the outer variable's.
    expect(interpolatedVariableNames('${A:-${B:-1}}')).toEqual(['A']);
  });

  it('returns nothing for a literal value or an escaped reference', () => {
    expect(interpolatedVariableNames('8080')).toEqual([]);
    expect(interpolatedVariableNames('$${ESCAPED}')).toEqual([]);
  });
});

describe('imageName', () => {
  it('strips a plain image tag', () => {
    expect(imageName('nginx:1.25')).toBe('nginx');
  });

  it('keeps registry host and repository path', () => {
    expect(imageName('ghcr.io/karakeep-app/karakeep:release')).toBe('ghcr.io/karakeep-app/karakeep');
  });

  it('treats only the colon after the last slash as a tag separator', () => {
    expect(imageName('registry:5000/app:1.2')).toBe('registry:5000/app');
  });

  it('strips a digest suffix', () => {
    expect(imageName('nginx:1.25@sha256:abc123')).toBe('nginx');
  });
});

describe('primaryPublishedHostPort', () => {
  const portsFrom = (ports: string) =>
    parseAnatomy(`services:\n  web:\n    image: x\n    ports:\n${ports}`)!.ports;

  it('returns the first published TCP host port as a number', () => {
    expect(primaryPublishedHostPort(portsFrom('      - "8443:443"\n'))).toBe(8443);
  });

  it('picks the host port from the 3-part bind-IP form', () => {
    expect(primaryPublishedHostPort(portsFrom('      - "127.0.0.1:8080:80"\n'))).toBe(8080);
  });

  it('returns null for a container-only short-form port', () => {
    expect(primaryPublishedHostPort(portsFrom('      - "80"\n'))).toBeNull();
  });

  it('returns null for an unresolved variable port', () => {
    expect(primaryPublishedHostPort(portsFrom('      - "${PORT}:80"\n'))).toBeNull();
    expect(primaryPublishedHostPort(portsFrom('      - "${PORT:-8080}:80"\n'))).toBeNull();
    expect(primaryPublishedHostPort(portsFrom('      - "[::1]:8080:80"\n'))).toBe(8080);
  });

  it('returns null for a port range', () => {
    expect(primaryPublishedHostPort(portsFrom('      - "8000-8002:8000-8002"\n'))).toBeNull();
  });

  it('returns null for an out-of-range host port', () => {
    expect(primaryPublishedHostPort(portsFrom('      - "70000:80"\n'))).toBeNull();
  });

  it('returns null for a UDP published port (short and long form)', () => {
    expect(primaryPublishedHostPort(portsFrom('      - "5353:53/udp"\n'))).toBeNull();
    const longUdp = parseAnatomy(
      'services:\n  web:\n    image: x\n    ports:\n      - target: 53\n        published: 5353\n        protocol: udp\n',
    )!.ports;
    expect(primaryPublishedHostPort(longUdp)).toBeNull();
  });

  it('skips a non-published row and returns the next published TCP port', () => {
    expect(primaryPublishedHostPort(portsFrom('      - "80"\n      - "8443:443"\n'))).toBe(8443);
  });

  it('returns null when there are no ports', () => {
    expect(primaryPublishedHostPort({})).toBeNull();
  });
});

describe('parseEnvKeys', () => {
  it('collects keys and ignores comments and blank lines', () => {
    const keys = parseEnvKeys('# comment\nFOO=1\n\nBAR=2\n=novalue\n');
    expect(keys.has('FOO')).toBe(true);
    expect(keys.has('BAR')).toBe(true);
    expect(keys.size).toBe(2);
  });
});

describe('formatGitSource', () => {
  it('formats a URL into host/repo#branch', () => {
    expect(formatGitSource({ repo_url: 'https://github.com/acme/stack.git', branch: 'main' }))
      .toBe('github.com/acme/stack#main');
  });

  it('falls back to repo#branch for a non-URL', () => {
    expect(formatGitSource({ repo_url: 'git@host:repo', branch: 'dev' })).toBe('git@host:repo#dev');
  });
});

describe('assembleAnatomyInput', () => {
  it('builds the markdown input, computing env count and missing vars', () => {
    const input = assembleAnatomyInput({
      stackName: 'plex',
      content: 'services:\n  plex:\n    image: x\n    env_file: .env\n    environment:\n      - TOKEN=${TOKEN}\n',
      envContent: 'OTHER=1\n',
      selectedEnvFile: '.env',
      gitSource: { repo_url: 'https://github.com/acme/plex.git', branch: 'main' },
    })!;
    expect(input.stackName).toBe('plex');
    expect(input.envFile).toBe('.env');
    expect(input.envVarCount).toBe(1);
    expect(input.missingVars).toEqual(['TOKEN']);
    expect(input.gitSource).toBe('github.com/acme/plex#main');
  });

  it('lists both YAML 1.1 service names in the dossier services section', () => {
    const input = assembleAnatomyInput({
      stackName: 'collision',
      content: [
        '%YAML 1.1',
        '---',
        'x-a: &a',
        '  restart: unless-stopped',
        'services:',
        '  on:',
        '    <<: *a',
        '    image: nginx:alpine',
        '  "true":',
        '    <<: *a',
        '    image: alpine',
        '',
      ].join('\n'),
      envContent: '',
      selectedEnvFile: null,
      gitSource: null,
    })!;

    expect(input.services).toEqual(['on', 'true']);
    const markdown = buildStackAnatomyMarkdown(input);
    expect(markdown).toContain('## Services\n- `on`\n- `true`');
  });

  it('keeps merged services next to a literal string-tagged merge key', () => {
    const input = assembleAnatomyInput({
      stackName: 'mixed',
      content: [
        'x-defaults: &defaults',
        '  restart: unless-stopped',
        '  ports:',
        '    - "8080:80"',
        'x-more: &more',
        '  worker:',
        '    image: alpine',
        '    <<: *defaults',
        'services:',
        '  <<: *more',
        '  web:',
        '    image: nginx:alpine',
        '    labels:',
        '      !!str <<: a literal label key',
        '',
      ].join('\n'),
      envContent: '',
      selectedEnvFile: null,
      gitSource: null,
    })!;

    expect([...input.services].sort()).toEqual(['web', 'worker']);
    const markdown = buildStackAnatomyMarkdown(input);
    expect(markdown).toContain('## Services\n- `worker`\n- `web`');
    expect(markdown).toContain('| worker | 8080 | 80 | tcp |');
  });

  it('excludes $$ escaped vars from missingVars while real refs still appear', () => {
    const input = assembleAnatomyInput({
      stackName: 'test',
      content: 'services:\n  app:\n    image: x\n    labels:\n      - template=$${ESCAPED}\n    environment:\n      - TOKEN=${REAL}\n',
      envContent: '',
      selectedEnvFile: null,
      gitSource: null,
    })!;
    expect(input.missingVars).toContain('REAL');
    expect(input.missingVars).not.toContain('ESCAPED');
  });

  it('returns null when compose cannot be parsed', () => {
    expect(assembleAnatomyInput({
      stackName: 's', content: '', envContent: '', selectedEnvFile: null, gitSource: null,
    })).toBeNull();
  });

  it('falls back to <stack>_default when no network is declared', () => {
    const input = assembleAnatomyInput({
      stackName: 'web', content: 'services:\n  web:\n    image: x\n', envContent: '', selectedEnvFile: null, gitSource: null,
    })!;
    expect(input.networkName).toBe('web_default');
  });

  it('never carries .env values, only key names and counts', () => {
    const input = assembleAnatomyInput({
      stackName: 's',
      content: 'services:\n  s:\n    image: x\n    env_file: .env\n',
      envContent: 'SECRET=hunter2\nAPI_KEY=abc\n',
      selectedEnvFile: '.env',
      gitSource: null,
    })!;
    expect(input.envVarCount).toBe(2);
    expect(JSON.stringify(input)).not.toContain('hunter2');
    expect(JSON.stringify(input)).not.toContain('abc');
  });
});
