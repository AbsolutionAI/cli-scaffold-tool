// Scaffold-output tests for create-turbo-stack (node --test, no dependencies).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin', 'create-turbo-stack.js');
const FRONTENDS = ['react', 'vue', 'svelte'];
const BACKENDS = ['express', 'fastify'];
const DBS = ['sqlite', 'postgres'];

function scaffold(args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cts-test-'));
  const target = path.join(dir, 'app');
  const r = spawnSync(process.execPath, [CLI, target, '--yes', ...args], { encoding: 'utf8' });
  return { ...r, target, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const read = (target, rel) => fs.readFileSync(path.join(target, rel), 'utf8');

function walk(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

function envValue(text, key) {
  const line = text.split('\n').find((l) => l.startsWith(`${key}=`));
  return line === undefined ? undefined : line.slice(key.length + 1);
}

for (const frontend of FRONTENDS) {
  for (const backend of BACKENDS) {
    for (const db of DBS) {
      test(`scaffold ${frontend}+${backend}+${db}: db config, docker-compose, no hardcoded secrets`, () => {
        const g = scaffold(['--frontend', frontend, '--backend', backend, '--db', db]);
        try {
          assert.equal(g.status, 0, g.stderr);
          const compose = read(g.target, 'docker-compose.yml');
          const env = read(g.target, '.env.example');
          const schema = read(g.target, 'apps/api/prisma/schema.prisma');
          const pkg = JSON.parse(read(g.target, 'package.json'));

          // REQ-CLI-003: generated project ships Docker + CI.
          assert.ok(fs.existsSync(path.join(g.target, 'apps/api/Dockerfile')));
          assert.ok(fs.existsSync(path.join(g.target, 'apps/web/Dockerfile')));
          assert.ok(fs.existsSync(path.join(g.target, '.github/workflows/ci.yml')));
          assert.ok(pkg.scripts.test && pkg.scripts.build && pkg.scripts['db:push']);

          // No hardcoded JWT secret anywhere in the generated tree.
          for (const f of walk(g.target)) {
            const text = fs.readFileSync(f, 'utf8');
            // config.js/config tests list 'docker-secret' only as a rejected placeholder.
            assert.ok(
              !/JWT_SECRET\s*[:=]\s*['"]?docker-secret/.test(text),
              `hardcoded JWT_SECRET=docker-secret in ${path.relative(g.target, f)}`,
            );
          }
          assert.match(compose, /JWT_SECRET: \$\{JWT_SECRET:-change-me\}/);

          if (db === 'postgres') {
            assert.match(schema, /provider = "postgresql"/);
            const url = envValue(env, 'DATABASE_URL');
            assert.equal(url, 'postgresql://app:app@localhost:5432/app');
            assert.equal(envValue(env, 'POSTGRES_PASSWORD'), 'app');
            assert.ok(!env.includes('file:./dev.db'));

            assert.match(compose, /^  db:\n    image: postgres:16-alpine$/m);
            assert.match(compose, /POSTGRES_USER: app\n/);
            assert.match(compose, /POSTGRES_DB: app\n/);
            assert.match(compose, /- "5432:5432"/);
            assert.match(
              compose,
              /DATABASE_URL: postgresql:\/\/app:\$\{POSTGRES_PASSWORD:-app\}@db:5432\/app\n/,
            );
            assert.ok(!compose.includes('file:./dev.db'), 'postgres compose must not use SQLite');
            assert.match(compose, /condition: service_healthy/);

            // Host URL and in-compose URL agree on user / password default / port / db.
            const host = new URL(url);
            const inCompose = compose.match(/DATABASE_URL: (postgresql:\/\/[^\n]+)/)[1];
            const m = inCompose.match(/^postgresql:\/\/([^:]+):\$\{POSTGRES_PASSWORD:-([^}]+)\}@([^:]+):(\d+)\/(\S+)$/);
            assert.ok(m, inCompose);
            assert.equal(m[1], decodeURIComponent(host.username));
            assert.equal(m[2], decodeURIComponent(host.password));
            assert.equal(m[3], 'db');
            assert.equal(m[4], host.port);
            assert.equal(m[5], host.pathname.slice(1));
          } else {
            assert.match(schema, /provider = "sqlite"/);
            assert.equal(envValue(env, 'DATABASE_URL'), 'file:./dev.db');
            assert.equal(envValue(env, 'POSTGRES_PASSWORD'), undefined);
            assert.match(compose, /DATABASE_URL: file:\.\/dev\.db/);
            assert.ok(!compose.includes('postgres'), 'sqlite compose must not add Postgres');
            assert.ok(!compose.includes('postgresql://'));
          }
        } finally {
          g.cleanup();
        }
      });
    }
  }
}

test('default database is sqlite', () => {
  const g = scaffold(['--frontend', 'react', '--backend', 'express']);
  try {
    assert.equal(g.status, 0, g.stderr);
    assert.equal(envValue(read(g.target, '.env.example'), 'DATABASE_URL'), 'file:./dev.db');
  } finally {
    g.cleanup();
  }
});

test('unknown --db is rejected with exit 1 and writes nothing', () => {
  const g = scaffold(['--frontend', 'react', '--backend', 'express', '--db', 'mysql']);
  try {
    assert.equal(g.status, 1);
    assert.match(g.stderr, /Invalid database: mysql/);
    assert.ok(!fs.existsSync(g.target));
  } finally {
    g.cleanup();
  }
});

test('root package.json exposes build and test scripts', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.scripts && pkg.scripts.build && pkg.scripts.test);
});
