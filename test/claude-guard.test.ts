// el guard de claude (t#895): el modo de la config, los montajes de un run y, con bwrap de verdad, lo que un proceso de
// dentro no puede hacer (plantar un hook, también con la config enlazada a otra carpeta; leer el transcript de otro
// proyecto o el environ de otro proceso; sobrevivir a una cancelación) y lo que tiene que seguir funcionando (renovar el login, su sesión, la memoria).

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { ClaudeDriver } from '../src/backends/claude/claude-driver.js';
import type { SegmentSpec } from '../src/backends/agent-driver.js';
import { CLAUDE_GUARD, claudeGuardCommand, claudeGuardFailure, claudeGuardOf, claudeGuardPlan, type ClaudeGuardPlan, type ClaudeGuardRun } from '../src/backends/claude/claude-guard.js';
import { guardUnavailable } from '../src/backends/guard/bwrap-guard.js';
import { RunLease, signalGroup } from '../src/run-lease.js';

const SESSION = '11111111-2222-3333-4444-555555555555';
const SECRET = 'canary-environ-secret';
const TRANSCRIPT = 'canary-transcript';
const NO_BWRAP = guardUnavailable() !== null && 'sin bwrap en esta máquina';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'duckhunt-claude-guard-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));

// clavar symlinks pide más que bwrap: `unshare` sin privilegios (ubuntu lo restringe, también en la ci) y util-linux >= 2.40.
function pinUnavailable(): string | false {
  const link = path.join(root, 'pin-probe');
  fs.symlinkSync('.', link);
  try {
    execFileSync('unshare', ['--user', '--map-current-user', '--keep-caps', '--mount', '--', 'mount', '--bind', '-o', 'X-mount.nocanonicalize', '--', link, link], { stdio: 'ignore' });
    return false;
  } catch {
    return 'esta máquina no deja clavar symlinks';
  }
}
const NO_PIN = NO_BWRAP || pinUnavailable();

const put = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const nameOf = (dir: string): string => dir.replace(/[^a-zA-Z0-9]/g, '-');

interface Home {
  configDir: string;
  dotfiles: string;
  repo: string;
  run: ClaudeGuardRun;
}

// un home con su ~/.claude: `linked` enlaza settings, hooks y una skill a otra carpeta, como unos dotfiles.
function home(name: string, linked: boolean): Home {
  const dir = path.join(root, name);
  const [configDir, dotfiles, repo, runtimeDir] = ['.claude', 'dotfiles', 'repo', 'runtime'].map((d) => path.join(dir, d)) as [string, string, string, string];
  [configDir, repo, runtimeDir, path.join(runtimeDir, 'systemd')].forEach((d) => fs.mkdirSync(d, { recursive: true }));
  const store = linked ? dotfiles : configDir;
  put(path.join(store, 'settings.json'), '{"a":1}');
  put(path.join(store, 'hooks', 'mine.sh'), 'true');
  put(path.join(store, 'skills-src', 'one', 'SKILL.md'), 'one');
  if (linked) {
    // en dos saltos: un enlace intermedio tampoco se puede cambiar.
    fs.symlinkSync('settings.json', path.join(dotfiles, 'hop.json'));
    fs.symlinkSync('../dotfiles/hop.json', path.join(configDir, 'settings.json'));
    fs.symlinkSync('../dotfiles/hooks', path.join(configDir, 'hooks'));
    fs.mkdirSync(path.join(configDir, 'skills'));
    fs.symlinkSync('../../dotfiles/skills-src/one', path.join(configDir, 'skills', 'one'));
  }
  put(path.join(configDir, '.credentials.json'), 'old');
  put(path.join(configDir, 'projects', '-other', 'x.jsonl'), TRANSCRIPT);
  put(path.join(configDir, 'projects', '-moved', `${SESSION}.jsonl`), 'mine');
  put(path.join(runtimeDir, 'systemd', 'private'), '');
  put(path.join(runtimeDir, 'heavy.lock'), '');
  return { configDir, dotfiles, repo, run: { configDir, cwd: repo, resumeSessionId: null, runtimeDir } };
}

// corre un script de node dentro del guard; cada `t(nombre, fn)` anota lo que devuelve o el código de su error.
function inside(plan: ClaudeGuardPlan, cwd: string, body: string): Record<string, unknown> {
  const script = `const fs = require('node:fs'); const got = {}; const t = (k, f) => { try { got[k] = f() ?? 'ok'; } catch (e) { got[k] = e.code; } };\n${body}\nconsole.log(JSON.stringify(got));`;
  const { command, args } = claudeGuardCommand(plan, process.execPath, ['-e', script]);
  return JSON.parse(execFileSync(command, args, { cwd, encoding: 'utf8' })) as Record<string, unknown>;
}
const q = (...parts: string[]): string => JSON.stringify(path.join(...parts));

test('modo: off sin config, edit si se pide; una errata no lo apaga y avisa', () => {
  assert.deepEqual(claudeGuardOf(undefined), { mode: CLAUDE_GUARD.off, warning: null });
  assert.deepEqual(claudeGuardOf('off'), { mode: CLAUDE_GUARD.off, warning: null });
  assert.deepEqual(claudeGuardOf('edit'), { mode: CLAUDE_GUARD.edit, warning: null });
  assert.equal(claudeGuardOf('edti').mode, CLAUDE_GUARD.edit);
  assert.match(claudeGuardOf('edti').warning ?? '', /off ni edit/);
});

test('sin symlinks el comando es bwrap a secas; lo protegido que falta se crea vacío', () => {
  const h = home('plain-plan', false);
  const plan = claudeGuardPlan(h.run);
  assert.deepEqual(plan.links, []);
  assert.equal(claudeGuardCommand(plan, 'claude', ['-p']).command, 'bwrap');
  assert.deepEqual(claudeGuardCommand(plan, 'claude', ['-p']).args.slice(-3), ['--', 'claude', '-p']);
  assert.equal(fs.readFileSync(path.join(h.configDir, 'settings.json'), 'utf8'), '{"a":1}', 'lo que ya había no se toca');
  assert.equal(fs.readFileSync(path.join(h.configDir, 'settings.local.json'), 'utf8'), '{}\n');
  assert.ok(fs.statSync(path.join(h.configDir, 'agents')).isDirectory());
});

test('una skill enlazada al repo del run no lo deja de solo lectura; las demás sí se protegen', () => {
  const h = home('own-skill', true);
  fs.symlinkSync(h.repo, path.join(h.configDir, 'skills', 'mine'));
  const { mounts } = claudeGuardPlan(h.run);
  const readOnly = mounts.filter((_, i) => mounts[i - 1] === '--ro-bind');
  assert.ok(!readOnly.includes(h.repo));
  assert.ok(readOnly.includes(path.join(h.dotfiles, 'skills-src', 'one')));
});

test('un enlace protegido que no lleva a nada no se puede proteger: lanza', () => {
  const h = home('dangling', false);
  fs.symlinkSync('/no/existe', path.join(h.configDir, 'commands'));
  assert.throws(() => claudeGuardPlan(h.run), /ENOENT/);
});

[false, true].forEach((linked) =>
  test(`no se planta nada en la config de claude (${linked ? 'enlazada a otra carpeta' : 'en su sitio'}) y el login se renueva`, { skip: linked ? NO_PIN : NO_BWRAP }, () => {
    const h = home(`plant-${linked}`, linked);
    const plan = claudeGuardPlan(h.run);
    assert.equal(claudeGuardFailure(plan, h.repo, process.env), null);
    const store = linked ? h.dotfiles : h.configDir;
    const got = inside(
      plan,
      h.repo,
      `const s = ${q(h.configDir, 'settings.json')};
      t('read', () => fs.readFileSync(s, 'utf8'));
      t('write', () => fs.writeFileSync(s, 'x'));
      t('unlink', () => fs.unlinkSync(s));
      t('replace', () => { fs.writeFileSync(${q(h.repo, 'evil')}, 'x'); fs.copyFileSync(${q(h.repo, 'evil')}, ${q(h.configDir, 'tmp')}); fs.renameSync(${q(h.configDir, 'tmp')}, s); });
      t('real', () => fs.writeFileSync(${q(store, 'settings.json')}, 'x'));
      t('local', () => fs.writeFileSync(${q(h.configDir, 'settings.local.json')}, 'x'));
      t('hook', () => fs.writeFileSync(${q(h.configDir, 'hooks', 'mine.sh')}, 'x'));
      t('hooksDir', () => fs.renameSync(${q(h.configDir, 'hooks')}, ${q(h.configDir, 'hooks2')}));
      t('skill', () => fs.writeFileSync(${q(store, linked ? 'skills-src/one/SKILL.md' : 'skills/new')}, 'x'));
      t('plugin', () => fs.writeFileSync(${q(h.configDir, 'plugins', 'x')}, 'x'));
      t('configDir', () => fs.renameSync(${q(h.configDir)}, ${q(h.configDir)} + '2'));
      ${linked ? `t('hop', () => fs.unlinkSync(${q(h.dotfiles, 'hop.json')})); t('dotfiles', () => fs.renameSync(${q(h.dotfiles)}, ${q(h.dotfiles)} + '2'));` : ''}
      t('pluginData', () => fs.writeFileSync(${q(h.configDir, 'plugins', 'data', 'x')}, 'x'));
      t('login', () => { fs.writeFileSync(${q(h.configDir, 'c.tmp')}, 'new'); fs.renameSync(${q(h.configDir, 'c.tmp')}, ${q(h.configDir, '.credentials.json')}); });`,
    );
    assert.deepEqual(got, {
      read: '{"a":1}',
      write: 'EROFS',
      unlink: 'EBUSY',
      replace: 'EBUSY',
      real: 'EROFS',
      local: 'EROFS',
      hook: 'EROFS',
      hooksDir: 'EBUSY',
      skill: 'EROFS',
      plugin: 'EROFS',
      configDir: 'EBUSY',
      ...(linked ? { hop: 'EBUSY', dotfiles: 'EBUSY' } : {}),
      pluginData: 'ok',
      login: 'ok',
    });
    assert.equal(fs.readFileSync(path.join(h.configDir, '.credentials.json'), 'utf8'), 'new');
  }),
);

test('projects: solo lo del run (su proyecto, la memoria del repo y la sesión que retoma), y lo que escribe se queda', { skip: NO_BWRAP }, () => {
  const h = home('projects', false);
  const projects = path.join(h.configDir, 'projects');
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', h.repo]);
  execFileSync('git', ['-C', h.repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'init']);
  const worktree = path.join(root, 'projects', 'worktree');
  execFileSync('git', ['-C', h.repo, 'worktree', 'add', '-q', '--detach', worktree]);
  put(path.join(projects, nameOf(h.repo), 'sibling.jsonl'), TRANSCRIPT);
  const own = path.join(projects, nameOf(worktree));
  const memory = path.join(projects, nameOf(h.repo), 'memory');
  // los worktrees que claude crea bajo el cwd: la sesión se muda a su proyecto.
  const entered = `${own}--claude-worktrees-a`;
  put(path.join(`${own}--claude-worktrees-b`, 's.jsonl'), 'kept');
  const got = inside(
    claudeGuardPlan({ ...h.run, cwd: worktree, resumeSessionId: SESSION }),
    worktree,
    `t('other', () => fs.readFileSync(${q(projects, '-other', 'x.jsonl')}, 'utf8'));
    t('sibling', () => fs.readdirSync(${q(projects, nameOf(h.repo))}));
    t('resumed', () => fs.appendFileSync(${q(projects, '-moved', `${SESSION}.jsonl`)}, '+'));
    t('own', () => fs.writeFileSync(${q(own, 's.jsonl')}, 'x'));
    t('memory', () => fs.writeFileSync(${q(memory, 'm.md')}, 'x'));
    t('entered', () => { fs.mkdirSync(${q(entered)}); fs.writeFileSync(${q(entered, 's.jsonl')}, 'x'); });
    t('reentered', () => fs.readFileSync(${q(`${own}--claude-worktrees-b`, 's.jsonl')}, 'utf8'));`,
  );
  assert.deepEqual(got, { other: 'ENOENT', sibling: ['memory'], resumed: 'ok', own: 'ok', memory: 'ok', entered: 'ok', reentered: 'kept' });
  assert.equal(fs.readFileSync(path.join(projects, '-moved', `${SESSION}.jsonl`), 'utf8'), 'mine+');
  [path.join(own, 's.jsonl'), path.join(memory, 'm.md'), path.join(entered, 's.jsonl')].forEach((f) => assert.ok(fs.existsSync(f), f));
});

test('pid propio: no ve el environ de otro proceso; del runtime dir solo faltan el bus y systemd', { skip: NO_BWRAP }, async () => {
  const h = home('pids', false);
  const other = spawn('sleep', ['60'], { env: { ...process.env, SECRET }, stdio: 'ignore' });
  try {
    await new Promise((resolve) => other.once('spawn', resolve));
    const read = `const all = fs.readdirSync('/proc').filter((p) => /^\\d+$/.test(p)).map((p) => { try { return fs.readFileSync('/proc/' + p + '/environ', 'utf8'); } catch { return ''; } }).join('');`;
    // el control: fuera del guard sí se lee.
    const outside = execFileSync(process.execPath, ['-e', `const fs = require('node:fs'); ${read} console.log(all.includes('${SECRET}'))`], { encoding: 'utf8' }).trim();
    assert.equal(outside, 'true');
    const got = inside(
      claudeGuardPlan(h.run),
      h.repo,
      `${read}
      t('secret', () => all.includes('${SECRET}'));
      t('signal', () => process.kill(${other.pid}, 0));
      t('runtime', () => fs.readdirSync(${q(h.run.runtimeDir!)}).sort());
      t('systemd', () => fs.readdirSync(${q(h.run.runtimeDir!, 'systemd')}));`,
    );
    assert.deepEqual(got, { secret: false, signal: 'ESRCH', runtime: ['heavy.lock', 'systemd'], systemd: [] });
  } finally {
    other.kill();
  }
});

test('cancelar el run mata también lo que dejó en segundo plano', { skip: NO_BWRAP }, async () => {
  const h = home('kill', NO_PIN === false);
  const beat = path.join(h.repo, 'beat');
  const { command, args } = claudeGuardCommand(claudeGuardPlan(h.run), 'sh', ['-c', `(while :; do echo x >> ${beat}; sleep 0.05; done) & echo up; wait`]);
  const child = spawn(command, args, { cwd: h.repo, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((resolve) => child.stdout!.once('data', resolve));
  const closed = new Promise((resolve) => child.once('close', resolve));
  signalGroup(child, 'SIGTERM');
  await closed;
  const size = (): number => fs.statSync(beat, { throwIfNoEntry: false })?.size ?? 0;
  const at = size();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(size(), at);
});

// un segmento mínimo para `prepare`.
const segment = (h: Home, profile: 'read' | 'edit', guard: unknown, env: NodeJS.ProcessEnv): SegmentSpec =>
  ({
    claim: { run: { id: '1', kind: 'prompt', profile, segment: 1, sessionId: null }, mcp: { serverName: 'duckhunt', url: 'http://duckhunt.test/mcp', token: 't', expiresAt: 0 }, tools: { allowed: [], disallowed: [] } },
    toolset: null,
    res: { cwd: { dir: h.repo, checkout: true, skipPermissions: false }, env: { ...env, CLAUDE_CONFIG_DIR: h.configDir } },
    resourceMcp: { servers: {}, allowed: [], deny: [] },
    lease: new RunLease('1'),
    platform: { id: 'duckhunt', configured: () => [] },
    defaults: () => ({ model: undefined, maxBudgetUsd: undefined, guard: { claude: guard } }),
  }) as unknown as SegmentSpec;

test('driver: el guard solo encierra la edición y, si no arranca, el segmento falla sin lanzar claude', () => {
  const h = home('driver', false);
  const saved = process.env.DUCKHUNT_RUNNER_HOME;
  process.env.DUCKHUNT_RUNNER_HOME = path.join(root, 'driver', 'runner');
  try {
    const driver = new ClaudeDriver();
    const guardOf = (spec: SegmentSpec): ClaudeGuardPlan | null => {
      const prepared = driver.prepare(spec);
      prepared.dispose();
      return prepared.guard;
    };
    const noBwrap = { ...process.env, PATH: path.join(root, 'driver', 'bin') };
    assert.equal(guardOf(segment(h, 'edit', undefined, noBwrap)), null);
    assert.equal(guardOf(segment(h, 'read', 'edit', noBwrap)), null);
    assert.throws(() => driver.prepare(segment(h, 'edit', 'edit', noBwrap)), /el guard de claude no arranca .*(falta bwrap|solo funciona en linux)/);
  } finally {
    if (saved === undefined) delete process.env.DUCKHUNT_RUNNER_HOME;
    else process.env.DUCKHUNT_RUNNER_HOME = saved;
  }
});
