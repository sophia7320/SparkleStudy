#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Host } from './host/index.mjs';
import { buildSystemPrompt } from './host/prompt.mjs';
import { listSkills, readSkill } from './host/skills.mjs';
import { createWorkspaceTools } from './pi-adapter/tools.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skillsSource = path.join(projectRoot, 'sidecar', 'skills');
const failures = [];

function check(name, pass, detail = '') {
  if (pass) console.log(`PASS ${name}${detail ? ` — ${detail}` : ''}`);
  else {
    failures.push(`${name}${detail ? `: ${detail}` : ''}`);
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function errorCode(fn) {
  try {
    fn();
    return 'E_NONE';
  } catch (e) {
    return typeof e?.code === 'string' ? e.code : 'E_UNKNOWN';
  }
}

async function toolCall(tool, args = {}) {
  return tool.execute(args, {}, {});
}

async function smokeStagedSidecar(stageDir, appdataDir) {
  const child = spawn(process.execPath, [path.join(stageDir, 'server.mjs')], {
    cwd: stageDir,
    env: {
      ...process.env,
      SPARKEL_APPDATA: appdataDir,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  try {
    const info = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`staged server start timeout; stderr=${err.slice(0, 300)}`)),
        10000,
      );
      child.stdout.on('data', (chunk) => {
        out += chunk;
        const port = /PORT=(\d+)/.exec(out);
        const token = /TOKEN=([0-9a-fA-F]+)/.exec(out);
        if (port && token) {
          clearTimeout(timer);
          resolve({ port: Number(port[1]), token: token[1] });
        }
      });
      child.stderr.on('data', (chunk) => {
        err += chunk;
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`staged server exited early code=${code}; stderr=${err.slice(0, 300)}`));
      });
      child.once('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
    const res = await fetch(`http://127.0.0.1:${info.port}/health`, {
      headers: { authorization: `Bearer ${info.token}` },
    });
    const body = await res.json().catch(() => null);
    return {
      ok: res.status === 200 && body?.ok === true && body?.service === 'sparkelstudy-sidecar',
      detail: `status=${res.status} service=${body?.service ?? 'none'}`,
    };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  } finally {
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 1500);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.kill('SIGTERM');
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }
}

function toolErrorCode(result) {
  return result?.isError === true ? result.details?.error?.code ?? 'E_UNKNOWN' : 'E_NONE';
}

function snapshotDir(dir) {
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(`${path.relative(dir, full)}:${fs.statSync(full).size}`);
    }
  };
  walk(dir);
  return out.sort().join('|');
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkel-skill-test-'));
  try {
    const host = new Host({ configDir: path.join(tmpRoot, 'appdata') });
    const tools = createWorkspaceTools(host);

    // ---------- skill_list / skill_read through the AI tool surface ----------
    const listTool = tools.find((t) => t.name === 'skill_list');
    const readTool = tools.find((t) => t.name === 'skill_read');
    const skillTools = tools.filter((t) => t.name.includes('skill'));
    const listResult = listTool ? await toolCall(listTool, {}) : null;
    const skills = listResult?.details?.skills;
    const builtin = Array.isArray(skills) ? skills.find((s) => s.name === 'sparkelstudy') : null;
    check(
      'skill-list-contains-builtin',
      Boolean(listTool) &&
        listResult?.isError !== true &&
        listResult?.details?.ok === true &&
        Array.isArray(skills) &&
        Boolean(builtin) &&
        typeof builtin.description === 'string' &&
        builtin.description.length > 0,
      `skills=${Array.isArray(skills) ? skills.map((s) => s.name).join(',') : 'none'}`,
    );

    const readResult = readTool ? await toolCall(readTool, { name: 'sparkelstudy' }) : null;
    const content = readResult?.details?.content ?? '';
    const sections = [
      '## 软件是什么',
      '## 用户界面长什么样',
      '## 工作区与数据',
      '## 能力与工具',
      '## 掌握度与偏好（不固化）',
      '## 常见上限与配置',
      '## 边界与安全',
    ];
    check(
      'skill-read-returns-body',
      Boolean(readTool) &&
        readResult?.isError !== true &&
        readResult?.details?.ok === true &&
        readResult?.details?.name === 'sparkelstudy' &&
        typeof readResult?.details?.description === 'string' &&
        content.startsWith('---\nname: sparkelstudy\n') &&
        sections.every((heading) => content.includes(heading)) &&
        content.split('\n').length <= 240,
      `lines=${content.split('\n').length} bytes=${content.length}`,
    );

    // ---------- invalid / unknown names ----------
    const unknownCases = ['no-such-skill', 'missing'];
    const unknownCodes = [];
    for (const name of unknownCases) {
      unknownCodes.push(toolErrorCode(await toolCall(readTool, { name })));
    }
    const invalidNames = ['SparkelStudy', '../escape', '', 'a_b', '-leading', 'with space', 'a/b'];
    const invalidCodes = [];
    for (const name of invalidNames) {
      invalidCodes.push(toolErrorCode(await toolCall(readTool, { name })));
    }
    const missingNameCode = toolErrorCode(await toolCall(readTool, {}));
    check(
      'skill-read-unknown-and-invalid',
      unknownCodes.every((code) => code === 'E_SKILL_NOT_FOUND') &&
        invalidCodes.every((code) => code === 'E_INVALID_ARG') &&
        missingNameCode === 'E_INVALID_ARG',
      `unknown=${unknownCodes.join(',')} invalid=${invalidCodes.join(',')} missing=${missingNameCode}`,
    );

    // ---------- no write/create/modify path ----------
    const before = snapshotDir(skillsSource);
    const writeNames = tools
      .map((t) => t.name)
      .filter((name) => name.includes('skill') && /(write|create|delete|edit|save|update|remove)/.test(name));
    const proto = Object.getPrototypeOf(host);
    const hostWriteMethods = Object.getOwnPropertyNames(proto).filter(
      (name) => /^skill/i.test(name) && /(write|create|delete|edit|save|update|remove)/.test(name),
    );
    const skillMethodNames = Object.getOwnPropertyNames(proto)
      .filter((name) => /^skill/i.test(name))
      .sort();
    const after = snapshotDir(skillsSource);
    check(
      'skill-surface-read-only',
      skillTools.length === 2 &&
        skillTools.every((t) => t.name === 'skill_list' || t.name === 'skill_read') &&
        writeNames.length === 0 &&
        hostWriteMethods.length === 0 &&
        skillMethodNames.join(',') === 'skillList,skillRead' &&
        before === after,
      `tools=${skillTools.map((t) => t.name).join(',')} host=${skillMethodNames.join(',')}`,
    );

    // ---------- prompt lists names + truncated description + skill_read hint, not full body ----------
    const ws = path.join(tmpRoot, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const prompt = buildSystemPrompt(ws, null);
    check(
      'prompt-skill-line-progressive',
      Boolean(builtin) &&
        prompt.includes('sparkelstudy') &&
        prompt.includes(builtin.description.slice(0, 24)) &&
        prompt.includes('skill_read') &&
        prompt.includes('skill_list') &&
        !prompt.includes('## 软件是什么') &&
        !prompt.includes('本文件是软件介绍类内置技能'),
      `promptChars=${prompt.length}`,
    );

    // ---------- tolerant when skills dir is missing, empty or malformed ----------
    const emptyDir = path.join(tmpRoot, 'skills-empty');
    fs.mkdirSync(emptyDir, { recursive: true });
    const missingDir = path.join(tmpRoot, 'skills-missing');
    fs.mkdirSync(path.join(tmpRoot, 'skills-broken', 'broken'), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, 'skills-broken', 'broken', 'SKILL.md'), '---\nname: broken\n---\nbody\n', 'utf8');
    const brokenDir = path.join(tmpRoot, 'skills-broken');
    check(
      'skill-dir-tolerance',
      listSkills(emptyDir).length === 0 &&
        listSkills(missingDir).length === 0 &&
        listSkills(brokenDir).length === 0 &&
        errorCode(() => readSkill('broken', brokenDir)) === 'E_SKILL_NOT_FOUND' &&
        errorCode(() => readSkill('anything', missingDir)) === 'E_SKILL_NOT_FOUND' &&
        errorCode(() => readSkill('Bad', missingDir)) === 'E_INVALID_ARG',
      `empty=${listSkills(emptyDir).length} missing=${listSkills(missingDir).length} broken=${listSkills(brokenDir).length}`,
    );

    // ---------- release staging includes skills and runtime closure ----------
    const stage = spawnSync(process.execPath, [path.join(projectRoot, 'scripts', 'stage-sidecar.mjs')], {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: 60000,
    });
    const stageDir = path.join(projectRoot, 'src-tauri', 'sidecar-runtime');
    const stagedSkill = path.join(stageDir, 'skills', 'sparkelstudy', 'SKILL.md');
    const stagedModule = path.join(stageDir, 'host', 'skills.mjs');
    const stagedExternal = path.join(stageDir, 'external.mjs');
    check(
      'staging-includes-skills',
      stage.status === 0 &&
        fs.existsSync(stagedSkill) &&
        fs.existsSync(stagedModule) &&
        fs.existsSync(stagedExternal) &&
        fs.readFileSync(stagedSkill, 'utf8') === fs.readFileSync(path.join(skillsSource, 'sparkelstudy', 'SKILL.md'), 'utf8'),
      `exit=${stage.status} external=${fs.existsSync(stagedExternal)} stderr=${String(stage.stderr ?? '').trim().slice(0, 120)}`,
    );
    const smoke = stage.status === 0
      ? await smokeStagedSidecar(stageDir, path.join(tmpRoot, 'stage-appdata'))
      : { ok: false, detail: 'stage-sidecar failed' };
    check('staging-server-smoke', smoke.ok, smoke.detail);

    const smokeDir = path.join(tmpRoot, 'stage-smoke');
    fs.mkdirSync(smokeDir, { recursive: true });
    const booted = await new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(stageDir, 'server.mjs')], {
        cwd: stageDir,
        env: { ...process.env, SPARKEL_APPDATA: smokeDir, SPARKEL_RELEASE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          child.kill('SIGKILL');
        } catch {
          // already exited
        }
        resolve(value);
      };
      const timer = setTimeout(() => finish({ ok: false, detail: `timeout stderr=${err.slice(0, 200)}` }), 12000);
      child.stdout.on('data', (chunk) => {
        out += chunk;
        const portMatch = /PORT=(\d+)/.exec(out);
        const tokenMatch = /TOKEN=([0-9a-fA-F]+)/.exec(out);
        if (!portMatch || !tokenMatch || settled) return;
        void fetch(`http://127.0.0.1:${portMatch[1]}/health`, {
          headers: { authorization: `Bearer ${tokenMatch[1]}` },
        })
          .then(async (res) => {
            const body = await res.json();
            finish({ ok: res.status === 200 && body?.ok === true, detail: `port=${portMatch[1]}` });
          })
          .catch((e) => finish({ ok: false, detail: String(e?.message ?? e) }));
      });
      child.stderr.on('data', (chunk) => {
        err += chunk;
      });
      child.once('exit', (code) => finish({ ok: false, detail: `exited early code=${code} stderr=${err.slice(0, 200)}` }));
    });
    check('staging-runtime-boots', booted.ok, booted.detail);

    host.shutdown();
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    console.error(`\n${failures.length} failure(s):`);
    for (const failure of failures) console.error(`- ${failure}`);
    process.exit(1);
  }
  console.log('\nskill test: all checks passed');
}

main().catch((e) => {
  console.error(`skill test crashed: ${e?.stack ?? e}`);
  process.exit(1);
});
