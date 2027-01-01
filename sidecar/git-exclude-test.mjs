#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Host } from './host/index.mjs';
import { DEFAULT_GITIGNORE } from './host/git.mjs';

const failures = [];
const GIT_OFF = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const BEGIN = '# sparkelstudy internal (managed)';
const END = '# end sparkelstudy internal';
const PATTERNS = DEFAULT_GITIGNORE.trimEnd().split('\n');

function check(name, pass, detail = '') {
  if (pass) console.log(`PASS ${name}${detail ? ` — ${detail}` : ''}`);
  else {
    failures.push(`${name}${detail ? `: ${detail}` : ''}`);
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, ...GIT_OFF },
    encoding: 'utf8',
  });
}

function initRepoAt(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'user.email', 'test@localhost']);
}

async function errorCode(fn) {
  try {
    await fn();
    return 'E_NONE';
  } catch (e) {
    return typeof e?.code === 'string' ? e.code : 'E_UNKNOWN';
  }
}

function excludePath(ws) {
  return path.join(ws, '.git', 'info', 'exclude');
}

function blockPatterns(text) {
  const lines = text.split('\n');
  const start = lines.indexOf(BEGIN);
  const end = lines.indexOf(END, start);
  return start >= 0 && end > start ? lines.slice(start + 1, end) : null;
}

function count(text, needle) {
  return text.split(needle).length - 1;
}

const internalRe = /(^|\/)\.sparkel\/(events[^/]*|meta\/|extracts\/|chat-sessions\.json|sessions\/)/;

function statusFiles(ws) {
  return git(ws, ['status', '--porcelain', '-uall'])
    .split('\n')
    .filter((l) => l.length >= 4)
    .map((l) => l.slice(3));
}

function stagedFiles(ws) {
  git(ws, ['add', '-A']);
  return git(ws, ['ls-files']).split('\n').filter(Boolean);
}

function createInternalFiles(ws) {
  const files = [
    ['.sparkel/chat-sessions.json', '{"sessions":[]}\n'],
    ['.sparkel/sessions/c1.jsonl', '{}\n'],
    ['.sparkel/events.jsonl', '{}\n'],
    ['.sparkel/events/archive.jsonl', '{}\n'],
    ['.sparkel/meta/m.json', '{}\n'],
    ['.sparkel/extracts/a/meta.json', '{}\n'],
    ['math/.sparkel/chat-sessions.json', '{}\n'],
    ['math/.sparkel/sessions/c2.jsonl', '{}\n'],
    ['math/.sparkel/events.jsonl', '{}\n'],
    ['math/.sparkel/meta/m.json', '{}\n'],
    ['math/.sparkel/extracts/b/meta.json', '{}\n'],
  ];
  for (const [rel, data] of files) {
    const abs = path.join(ws, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, data, 'utf8');
  }
  const trackable = [
    ['sparkel.config.json', '{}\n'],
    ['.sparkel/uploads/a.txt', 'asset\n'],
    ['math/notes.md', 'note\n'],
  ];
  for (const [rel, data] of trackable) {
    const abs = path.join(ws, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, data, 'utf8');
  }
}

async function main() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkel-git-exclude-'));
  const hosts = [];
  try {
    const host = new Host({ configDir: path.join(rootDir, 'appdata') });
    await host.init();
    hosts.push(host);

    // 1) New workspace: default .gitignore + managed .git/info/exclude; internal data stays untracked.
    {
      const ws = path.join(rootDir, 'ws-new');
      fs.mkdirSync(ws);
      fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# AGENTS\n', 'utf8');
      const res = await host.workspaceUse({ path: ws, confirm: true });
      const ignore = fs.readFileSync(path.join(ws, '.gitignore'), 'utf8');
      const exclude = fs.readFileSync(excludePath(ws), 'utf8');
      createInternalFiles(ws);
      const status = statusFiles(ws);
      const staged = stagedFiles(ws);
      check(
        'new-workspace-ignore-and-exclude',
        res.gitignore?.created === true &&
          res.exclude?.updated === true &&
          ignore === DEFAULT_GITIGNORE &&
          exclude.includes(BEGIN) &&
          exclude.includes(END) &&
          (blockPatterns(exclude) ?? []).join('\n') === PATTERNS.join('\n') &&
          !status.some((f) => internalRe.test(f)) &&
          !staged.some((f) => internalRe.test(f)) &&
          staged.includes('sparkel.config.json') &&
          staged.includes('.sparkel/uploads/a.txt') &&
          staged.includes('math/notes.md'),
        `staged=${staged.join(',')}`,
      );
    }

    // 2) Existing repo with custom .gitignore: preserved, exclude block added, sessions stay unstaged.
    const ordered = path.join(rootDir, 'ws-existing');
    {
      initRepoAt(ordered);
      fs.writeFileSync(path.join(ordered, '.gitignore'), 'custom-ignore\n', 'utf8');
      fs.writeFileSync(path.join(ordered, 'README.md'), '# existing\n', 'utf8');
      git(ordered, ['add', '-A']);
      git(ordered, ['commit', '-q', '-m', 'init']);

      const res = await host.workspaceUse({ path: ordered, confirm: true });
      const ignore = fs.readFileSync(path.join(ordered, '.gitignore'), 'utf8');
      const exclude = fs.readFileSync(excludePath(ordered), 'utf8');
      createInternalFiles(ordered);
      const status = statusFiles(ordered);
      const staged = stagedFiles(ordered);
      check(
        'existing-repo-custom-gitignore-preserved',
        res.git?.reused === true &&
          res.git?.initialized === false &&
          res.gitignore?.created === false &&
          res.exclude?.updated === true &&
          ignore === 'custom-ignore\n' &&
          (blockPatterns(exclude) ?? []).join('\n') === PATTERNS.join('\n') &&
          !status.some((f) => internalRe.test(f)) &&
          !staged.some((f) => internalRe.test(f)) &&
          staged.includes('sparkel.config.json') &&
          staged.includes('math/notes.md') &&
          staged.includes('.gitignore'),
        `status=${status.join(',')} staged=${staged.join(',')}`,
      );
    }

    // 3) Idempotent re-init: one block only, outdated patterns refreshed, surrounding content kept.
    {
      const seeded = `# user top\nuser-rule.txt\n${BEGIN}\n**/.sparkel/stale/\n${END}\n# user bottom\nbottom-rule.txt\n`;
      fs.writeFileSync(excludePath(ordered), seeded, 'utf8');
      await host.workspaceUse({ path: ordered, confirm: true });
      const updated = fs.readFileSync(excludePath(ordered), 'utf8');
      await host.workspaceUse({ path: ordered, confirm: true });
      const again = fs.readFileSync(excludePath(ordered), 'utf8');
      check(
        'exclude-block-idempotent-and-updated',
        count(updated, BEGIN) === 1 &&
          count(updated, END) === 1 &&
          (blockPatterns(updated) ?? []).join('\n') === PATTERNS.join('\n') &&
          !updated.includes('stale') &&
          updated.startsWith('# user top\nuser-rule.txt\n') &&
          updated.endsWith('# user bottom\nbottom-rule.txt\n') &&
          again === updated,
        `begin=${count(updated, BEGIN)} end=${count(updated, END)}`,
      );
    }

    // 4) Pre-existing user content in info/exclude is preserved when appending the block.
    {
      const ws = path.join(rootDir, 'ws-user-exclude');
      initRepoAt(ws);
      fs.writeFileSync(excludePath(ws), '# user comment\nlocal-only.txt', 'utf8');
      await host.workspaceUse({ path: ws, confirm: true });
      const exclude = fs.readFileSync(excludePath(ws), 'utf8');
      fs.writeFileSync(path.join(ws, 'local-only.txt'), 'private\n', 'utf8');
      const status = statusFiles(ws);
      check(
        'exclude-user-content-preserved',
        exclude.startsWith(`# user comment\nlocal-only.txt\n${BEGIN}\n`) &&
          (blockPatterns(exclude) ?? []).join('\n') === PATTERNS.join('\n') &&
          !status.includes('local-only.txt'),
        `status=${status.join(',')}`,
      );
    }

    // 5) Symlinked .git/info/exclude and .git/info directory are rejected.
    {
      const victim = path.join(rootDir, 'exclude-victim');
      fs.writeFileSync(victim, '# VICTIM\n', 'utf8');

      const wsSymFile = path.join(rootDir, 'ws-symlink-exclude');
      initRepoAt(wsSymFile);
      fs.rmSync(excludePath(wsSymFile), { force: true });
      fs.symlinkSync(victim, excludePath(wsSymFile));
      const fileCode = await errorCode(() => host.workspaceUse({ path: wsSymFile, confirm: true }));

      const outsideInfo = path.join(rootDir, 'info-outside');
      fs.mkdirSync(outsideInfo);
      const wsSymDir = path.join(rootDir, 'ws-symlink-info');
      initRepoAt(wsSymDir);
      fs.rmSync(path.join(wsSymDir, '.git', 'info'), { recursive: true, force: true });
      fs.symlinkSync(outsideInfo, path.join(wsSymDir, '.git', 'info'));
      const dirCode = await errorCode(() => host.workspaceUse({ path: wsSymDir, confirm: true }));

      check(
        'symlinked-exclude-rejected',
        fileCode === 'E_PATH_OUTSIDE' &&
          dirCode === 'E_PATH_OUTSIDE' &&
          fs.readFileSync(victim, 'utf8') === '# VICTIM\n' &&
          fs.readdirSync(outsideInfo).length === 0,
        `file=${fileCode} dir=${dirCode}`,
      );
    }
  } finally {
    for (const h of hosts) h.shutdown();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    console.log(`\n${failures.length} failure(s):`);
    for (const failure of failures) console.log(`- ${failure}`);
    process.exit(1);
  }
  console.log('\nAll git exclude checks passed.');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
