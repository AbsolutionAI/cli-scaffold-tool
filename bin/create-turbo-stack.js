#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import readline from 'readline';
import { execSync } from 'child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const TEMPLATES = path.join(ROOT, 'templates');

const args = process.argv.slice(2);
function flag(name, fallback) {
  const i = args.indexOf(`--${name}`);
  if (i >= 0) return args[i + 1] || true;
  return fallback;
}

const yes = args.includes('--yes') || args.includes('-y');
const nameArg = args.find((a) => !a.startsWith('-'));

async function ask(q, def) {
  if (yes && def !== undefined) return def;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ans = await new Promise((res) => rl.question(`${q}${def ? ` (${def})` : ''}: `, res));
  rl.close();
  return (ans || def || '').trim();
}

function copyDir(src, dest, vars) {
  fs.mkdirSync(dest, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (ent.name === 'node_modules') continue;
    const s = path.join(src, ent.name);
    const d = path.join(dest, ent.name);
    if (ent.isDirectory()) copyDir(s, d, vars);
    else {
      let text = fs.readFileSync(s, 'utf8');
      for (const [k, v] of Object.entries(vars)) {
        text = text.split(`{{${k}}}`).join(v);
      }
      fs.writeFileSync(d, text);
    }
  }
}

// Local Docker defaults. They are dev-only placeholders, never production secrets:
// the generated API refuses to start in production on a placeholder JWT_SECRET.
const PG = { service: 'db', port: 5432, user: 'app', password: 'app', database: 'app' };

// Host URL (npm run db:push / dev on the host) reaches the published Postgres port.
function hostDatabaseUrl(db) {
  return db === 'postgres'
    ? `postgresql://${PG.user}:${PG.password}@localhost:${PG.port}/${PG.database}`
    : 'file:./dev.db';
}

// docker-compose.yml for the generated project, matched to the chosen database.
// Secrets come from the project .env (cp .env.example .env) via ${VAR} interpolation.
function dockerCompose(cfg) {
  const pg = cfg.db === 'postgres';
  const lines = ['services:'];
  if (pg) {
    lines.push(
      `  ${PG.service}:`,
      '    image: postgres:16-alpine',
      '    environment:',
      `      POSTGRES_USER: ${PG.user}`,
      `      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD:-${PG.password}}`,
      `      POSTGRES_DB: ${PG.database}`,
      '    ports:',
      `      - "${PG.port}:${PG.port}"`,
      '    volumes:',
      '      - pgdata:/var/lib/postgresql/data',
      '    healthcheck:',
      `      test: ["CMD-SHELL", "pg_isready -U ${PG.user} -d ${PG.database}"]`,
      '      interval: 5s',
      '      timeout: 5s',
      '      retries: 10',
    );
  }
  lines.push(
    '  api:',
    '    build: ./apps/api',
    '    ports: ["4000:4000"]',
    '    environment:',
    '      PORT: 4000',
    '      # Read from the project .env; set 32+ random characters before deploying.',
    '      JWT_SECRET: ${JWT_SECRET:-change-me}',
  );
  if (pg) {
    lines.push(
      `      DATABASE_URL: postgresql://${PG.user}:\${POSTGRES_PASSWORD:-${PG.password}}@${PG.service}:${PG.port}/${PG.database}`,
      '    depends_on:',
      `      ${PG.service}:`,
      '        condition: service_healthy',
    );
  } else {
    lines.push('      DATABASE_URL: file:./dev.db');
  }
  lines.push(
    '  web:',
    '    build: ./apps/web',
    '    ports: ["5173:80"]',
    '    depends_on: [api]',
  );
  if (pg) lines.push('', 'volumes:', '  pgdata:');
  return lines.join('\n') + '\n';
}

function writeMergedRoot(target, cfg) {
  const pkg = {
    name: cfg.name,
    version: '1.0.0',
    private: true,
    workspaces: ['apps/*'],
    scripts: {
      dev: 'npm run dev -w apps/api & npm run dev -w apps/web',
      'dev:api': 'npm run dev -w apps/api',
      'dev:web': 'npm run dev -w apps/web',
      build: 'npm run build -w apps/web',
      test: 'npm run test -w apps/api',
      'db:push': 'npm run db:push -w apps/api',
    },
  };
  fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify(pkg, null, 2));
  fs.writeFileSync(
    path.join(target, '.env.example'),
    `PORT=4000\n# Set 32+ random characters before deploying:\n#   node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"\n# With NODE_ENV=production the API refuses to start on a placeholder.\nJWT_SECRET=change-me\nDATABASE_URL=${cfg.databaseUrl}\n` +
      (cfg.db === 'postgres'
        ? `# Local dev password for the docker-compose Postgres service; change it for anything shared.\nPOSTGRES_PASSWORD=${PG.password}\n`
        : '') +
      `CLIENT_URL=http://localhost:5173\n`
  );
  fs.writeFileSync(
    path.join(target, '.gitignore'),
    'node_modules/\n.env\ndist/\n*.db\n.DS_Store\n'
  );
  fs.writeFileSync(path.join(target, 'docker-compose.yml'), dockerCompose(cfg));
  fs.mkdirSync(path.join(target, '.github/workflows'), { recursive: true });
  fs.writeFileSync(
    path.join(target, '.github/workflows/ci.yml'),
    `name: CI\non: [push, pull_request]\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/setup-node@v4\n        with: { node-version: 20 }\n      - run: npm install\n      - run: npm test\n      - run: npm run build\n`
  );
  fs.writeFileSync(
    path.join(target, 'README.md'),
    `# ${cfg.name}\n\nGenerated by **create-turbo-stack**.\n\nFrontend: **${cfg.frontend}** · Backend: **${cfg.backend}** · DB: **${cfg.db}**\n\n## Quick start\n\n\`\`\`bash\ncp .env.example .env\nnpm install\nnpm run db:push\nnpm run dev:api\nnpm run dev:web\n\`\`\`\n`
  );
}

async function main() {
  console.log('\ncreate-turbo-stack — full-stack scaffolder\n');
  const name = nameArg || (await ask('Project name', 'my-app'));
  const frontend = (flag('frontend') || (await ask('Frontend (react|vue|svelte)', 'react'))).toLowerCase();
  const backend = (flag('backend') || (await ask('Backend (express|fastify)', 'express'))).toLowerCase();
  const db = (flag('db') || (await ask('Database (sqlite|postgres)', 'sqlite'))).toLowerCase();

  if (!['react', 'vue', 'svelte'].includes(frontend)) {
    console.error('Invalid frontend');
    process.exit(1);
  }
  if (!['express', 'fastify'].includes(backend)) {
    console.error('Invalid backend');
    process.exit(1);
  }
  if (!['sqlite', 'postgres'].includes(db)) {
    console.error(`Invalid database: ${db} (expected sqlite or postgres)`);
    process.exit(1);
  }

  const target = path.resolve(process.cwd(), name);
  if (fs.existsSync(target) && fs.readdirSync(target).length) {
    console.error(`Directory not empty: ${target}`);
    process.exit(1);
  }
  fs.mkdirSync(target, { recursive: true });

  const vars = {
    PROJECT_NAME: name,
    FRONTEND: frontend,
    BACKEND: backend,
    DB_PROVIDER: db === 'postgres' ? 'postgresql' : 'sqlite',
    DATABASE_URL: hostDatabaseUrl(db),
  };

  copyDir(path.join(TEMPLATES, `frontend-${frontend}`), path.join(target, 'apps/web'), vars);
  copyDir(path.join(TEMPLATES, `backend-${backend}`), path.join(target, 'apps/api'), vars);
  writeMergedRoot(target, { name, frontend, backend, db, databaseUrl: vars.DATABASE_URL });

  // patch prisma provider if needed
  const schemaPath = path.join(target, 'apps/api/prisma/schema.prisma');
  if (fs.existsSync(schemaPath)) {
    let schema = fs.readFileSync(schemaPath, 'utf8');
    schema = schema.replace('provider = "sqlite"', `provider = "${vars.DB_PROVIDER}"`);
    fs.writeFileSync(schemaPath, schema);
  }

  console.log(`\n✔ Created ${name}`);
  console.log(`\n  cd ${name}`);
  console.log('  cp .env.example .env');
  console.log('  npm install');
  console.log('  npm run db:push');
  if (db === 'postgres') {
    console.log('  docker compose up -d db   # starts Postgres from docker-compose.yml');
  }
  console.log('  npm run dev:api   # + npm run dev:web\n');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
