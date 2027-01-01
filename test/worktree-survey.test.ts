// los worktrees que el gc no borra solo (t#1045) contra repos git de verdad en un tmpdir: qué cuenta como huérfano, qué se
// pierde con cada uno y que nada con contenido propio se borra sin que alguien lo pida viendo lo que hay.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import type { StoredConfig } from '../src/config.js';
import { LEGACY_PLATFORM_ID, worktreesDir } from '../src/paths.js';
import type { RepoCommand, RepoCommandResult } from '../src/repo-commands.js';
import { removeWorktrees } from '../src/resources/repo/gc.js';
import { deleteWorktree, holdsNothing, isRegisteredWorktree, measureWorktrees, unchanged, worktreeSpots, type SurveyedWorktree, type WorktreeSpot } from '../src/resources/repo/worktree-survey.js';
import { ORPHANED_WORKTREES_DIR, prepareConversationWorktree } from '../src/resources/repo/worktree.js';
import { scrubEnv } from '../src/scrub-env.js';
import { internals } from './daemon-harness.js';
import { FakePlatform } from './fake-platform.js';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'duckhunt-survey-')));
const original = { ...process.env };
const configFile = path.join(root, 'config.json');
process.env.DUCKHUNT_RUNNER_HOME = path.join(root, 'home');
process.env.DUCKHUNT_RUNNER_CONFIG = configFile;
after(() => {
  process.env = original;
  fs.rmSync(root, { recursive: true, force: true });
});

const env: NodeJS.ProcessEnv = {
  ...scrubEnv(process.env),
  LC_ALL: 'C',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false',
};
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, env, encoding: 'utf-8' }).trim();
const OLD = new Date(Date.now() - 30 * 24 * 60 * 60_000);
const REPO = 'acme/app';

let base = '';
let clone = '';
let n = 0;
beforeEach(() => {
  base = path.join(root, `case-${++n}`);
  clone = path.join(base, 'app');
  fs.mkdirSync(clone, { recursive: true });
  git(clone, 'init', '-q', '-b', 'main');
  git(clone, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
  fs.writeFileSync(path.join(clone, '.gitignore'), 'dist/\n');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'uno\n');
  fs.symlinkSync('a.txt', path.join(clone, 'link'));
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'init');
});

const wt = async (id: string, checkout = clone): Promise<string> => (await prepareConversationWorktree(checkout, id, null, env, LEGACY_PLATFORM_ID)).workdir;
// lo que hizo el prune de otra máquina: el directorio sigue, su registro no.
const orphan = (dir: string): void => fs.rmSync(path.join(clone, '.git', 'worktrees', path.basename(dir)), { recursive: true, force: true });
const age = (dir: string): void => fs.utimesSync(dir, OLD, OLD);
const spots = (): WorktreeSpot[] => worktreeSpots([{ path: clone, mapped: true }], LEGACY_PLATFORM_ID);
const measure = async (dir: string) => (await measureWorktrees(clone, spots().filter((s) => s.dir === dir), env)).get(dir)!;

test('sin registro: lo que ya está en una ref no cuenta; lo que solo existe ahí, sí, con su ruta', async () => {
  const same = await wt('1');
  fs.mkdirSync(path.join(same, 'node_modules'));
  fs.writeFileSync(path.join(same, 'node_modules', 'x.js'), 'x');
  fs.mkdirSync(path.join(same, 'dist'));
  fs.writeFileSync(path.join(same, 'dist', 'y.js'), 'y');
  orphan(same);
  assert.equal(await isRegisteredWorktree(clone, same, env), false);
  assert.equal(holdsNothing(await measure(same)), true, 'ignorados y node_modules fuera; el enlace simbólico es el suyo');

  const own = await wt('2');
  fs.writeFileSync(path.join(own, 'a.txt'), 'dos\n');
  fs.writeFileSync(path.join(own, 'nuevo\nraro.txt'), 'z');
  orphan(own);
  const held = await measure(own);
  assert.deepEqual([held.files, held.sample.includes('a.txt')], [2, true]);
});

test('un commit que solo hizo el worktree cuenta por su contenido, aunque git ya no sepa su HEAD', async () => {
  const dir = await wt('3');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'solo aquí');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'sin rama');
  orphan(dir);
  assert.deepEqual((await measure(dir)).sample, ['b.txt']);
  git(clone, 'branch', 'salvada', git(clone, 'fsck', '--unreachable', '--no-reflogs').split('\n').find((l) => l.includes('commit'))!.split(' ')[2]!);
  assert.equal((await measure(dir)).files, 0, 'con una rama que lo alcanza, ya no se pierde');
});

test('sin .git no se cuentan los cambios del checkout de encima, y el gc de siempre no lo toca', async () => {
  const dir = await wt('4');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'cambio del checkout\n');
  fs.rmSync(path.join(dir, '.git'));
  const res = await removeWorktrees([{ repoPath: clone, dir, kind: 'conversation', runId: '4', lastUsedAt: 0 }], env);
  assert.deepEqual(res, { removed: 0, kept: [], keptDirs: [] });
  assert.equal((await measure(dir)).files, 0);
});

test('un checkout roto: no se sabe qué guardan, así que nunca es «nada»', async () => {
  const dir = await wt('5');
  orphan(dir);
  fs.rmSync(path.join(clone, '.git', 'HEAD'));
  const held = await measure(dir);
  assert.deepEqual([held.files, holdsNothing(held)], [null, false]);
});

test('un repo propio dentro de la carpeta de worktrees no pasa por registrado', async () => {
  const dir = path.join(worktreesDir(clone, LEGACY_PLATFORM_ID), 'conv-6');
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'solo en su rama');
  assert.equal(await isRegisteredWorktree(clone, dir, env), false);
});

test('unchanged nota un cambio tras medir; borrar solo toca lo que cuelga de su carpeta', async () => {
  const dir = await wt('7');
  orphan(dir);
  const spot = spots().find((s) => s.dir === dir)!;
  const held = await measure(dir);
  assert.equal(await unchanged(spot, held, env), true);
  fs.writeFileSync(path.join(dir, 'tarde.txt'), 'x');
  assert.equal(await unchanged(spot, held, env), false);
  await assert.rejects(deleteWorktree({ ...spot, dir: clone }, false, LEGACY_PLATFORM_ID, env), /no es un worktree del daemon/);
  assert.ok(fs.existsSync(path.join(clone, 'a.txt')));
});

test('un .git que lleva a otro repo no se sigue, y su config no ejecuta nada', async () => {
  const dir = await wt('8');
  const evil = path.join(base, 'evil');
  const ran = path.join(base, 'ejecutado');
  git(base, 'init', '-q', '-b', 'main', evil);
  git(evil, 'commit', '-q', '--allow-empty', '-m', 'x');
  git(evil, 'config', 'core.fsmonitor', `touch ${ran}; false`);
  fs.writeFileSync(path.join(dir, '.git'), `gitdir: ${path.join(evil, '.git')}\n`);
  assert.equal(await isRegisteredWorktree(clone, dir, env), false);
  await measure(dir);
  assert.equal(fs.existsSync(ran), false);
});

test('un .git que lleva al registro de otro worktree: se medirían el HEAD y el índice del otro, así que no vale', async () => {
  const [a, b] = [await wt('50'), await wt('51')];
  assert.deepEqual([await isRegisteredWorktree(clone, a, env), await isRegisteredWorktree(clone, b, env)], [true, true]);
  fs.copyFileSync(path.join(b, '.git'), path.join(a, '.git'));
  assert.equal(await isRegisteredWorktree(clone, a, env), false);
  const elsewhere = path.join(base, 'otro');
  git(base, 'init', '-q', '-b', 'main', elsewhere);
  fs.writeFileSync(path.join(clone, '.git', 'worktrees', 'conv-51', 'commondir'), `${path.join(elsewhere, '.git')}\n`);
  assert.equal(await isRegisteredWorktree(clone, b, env), false, 'ni uno cuyo registro lleva a otro repo');
});

test('una carpeta de worktrees que es un enlace a otro sitio no se borra', async () => {
  const outside = path.join(base, 'fuera');
  fs.mkdirSync(path.join(outside, 'worktrees', 'conv-9'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'worktrees', 'conv-9', 'x'), 'x');
  fs.symlinkSync(outside, path.join(clone, '.duckhunt'));
  const spot = spots()[0]!;
  await assert.rejects(deleteWorktree(spot, false, LEGACY_PLATFORM_ID, env), /no es un worktree del daemon/);
  assert.ok(fs.existsSync(path.join(outside, 'worktrees', 'conv-9', 'x')));
});

class Wire extends FakePlatform {
  queue: RepoCommand[] = [];
  acks: RepoCommandResult[] = [];
  open = new Set<string>();
  override async openConversations(): Promise<Set<string>> {
    return this.open;
  }
  override async commands(): Promise<RepoCommand[]> {
    return this.queue.splice(0);
  }
  override async ackCommands(results: RepoCommandResult[]): Promise<void> {
    this.acks.push(...results);
  }
}

function daemon(defaults: StoredConfig['defaults'] = {}) {
  const credential = { baseUrl: 'https://duckhunt.test', clientId: 'c', refreshToken: 'r' };
  const cfg: StoredConfig = { ...credential, repos: { [REPO]: { path: clone } }, aws: {}, defaults };
  fs.writeFileSync(configFile, JSON.stringify(cfg));
  const d = internals(cfg) as unknown as { collectWorktrees(sup: object): Promise<void>; surveys: Map<string, Promise<void>>; syncRepoCommands(sup: object): Promise<void> };
  const wire = new Wire(LEGACY_PLATFORM_ID, credential);
  const sup = { id: LEGACY_PLATFORM_ID, platform: wire, wake: () => undefined, lastGcAt: 0, leases: new Set<{ runId: string }>(), keptWorktrees: null, worktrees: null as SurveyedWorktree[] | null };
  const gc = async (): Promise<string[]> => {
    sup.lastGcAt = 0;
    await d.collectWorktrees(sup);
    await d.surveys.get(sup.id);
    return (sup.worktrees ?? []).map((w) => `${w.announce.kind} ${path.basename(w.spot.dir)} ${w.announce.files}/${w.announce.commits}`).sort();
  };
  const remove = async (id: string, repo = REPO): Promise<RepoCommandResult> => {
    wire.queue.push({ id: 1, action: 'remove_worktree', repo, candidateId: id });
    await d.syncRepoCommands(sup);
    return wire.acks.at(-1)!;
  };
  return { sup, wire, gc, remove, idOf: (dir: string) => sup.worktrees!.find((w) => w.spot.dir === dir)!.announce.id };
}

test('la recogida: borra sola el huérfano vacío y cerrado; lista el que guarda algo y el sano con trabajo', async () => {
  const [empty, full, open, running, healthy] = [await wt('10'), await wt('11'), await wt('12'), await wt('13'), await wt('14')];
  fs.writeFileSync(path.join(full, 'mio.txt'), 'x');
  fs.writeFileSync(path.join(healthy, 'mio.txt'), 'x');
  [empty, full, open, running].forEach(orphan);
  // apartado por la reparación de t#784, con lo suyo.
  const parked = path.join(worktreesDir(clone, LEGACY_PLATFORM_ID), ORPHANED_WORKTREES_DIR, 'conv-15-2026-12-01T10-00-00-000Z');
  fs.mkdirSync(parked, { recursive: true });
  fs.writeFileSync(path.join(parked, 'resto.txt'), 'x');
  const d = daemon();
  d.wire.open = new Set(['12']);
  d.sup.leases.add({ runId: '13' });
  assert.deepEqual(await d.gc(), ['kept conv-14 1/0', 'orphan conv-11 1/0', 'orphan conv-15-2026-12-01T10-00-00-000Z 1/0']);
  assert.deepEqual([empty, full, open, running, healthy, parked].map((p) => fs.existsSync(p)), [false, true, true, true, true, true]);
  assert.equal(d.sup.worktrees!.find((w) => w.spot.dir === parked)!.announce.runId, '15');
  assert.ok(!JSON.stringify(d.sup.worktrees!.map((w) => w.announce)).includes(root), 'sin rutas de la máquina');
});

test('un checkout sin mapear: lo vacío solo se borra por tiempo; lo sano con trabajo se lista como huérfano', async () => {
  const other = path.join(base, 'app-viejo');
  git(base, 'clone', '-q', clone, other);
  const [recent, idle, work] = [await wt('20', other), await wt('21', other), await wt('22', other)];
  fs.writeFileSync(path.join(work, 'mio.txt'), 'x');
  age(idle);
  const d = daemon();
  assert.deepEqual(await d.gc(), ['orphan conv-22 1/0']);
  assert.deepEqual([recent, idle, work].map((p) => fs.existsSync(p)), [true, false, true]);
});

test('borrar a petición: el que se vio, nunca uno que cambió ni el de una conversación en marcha', async () => {
  const [a, b, kept] = [await wt('30'), await wt('31'), await wt('32')];
  [a, b, kept].forEach((dir) => fs.writeFileSync(path.join(dir, 'mio.txt'), 'x'));
  [a, b].forEach(orphan);
  const d = daemon();
  await d.gc();
  assert.equal((await d.remove(d.idOf(a), 'acme/otro')).ok, false, 'el id de otro repo no vale');
  assert.equal((await d.remove(d.idOf(a))).ok, true);
  assert.equal(fs.existsSync(a), false);

  const seen = d.idOf(b);
  fs.writeFileSync(path.join(b, 'otro.txt'), 'y');
  assert.deepEqual([(await d.remove(seen)).ok, fs.existsSync(b)], [false, true]);
  assert.notEqual(d.idOf(b), seen, 'la lista ya enseña lo nuevo');
  assert.equal((await d.remove(d.idOf(b))).ok, true);

  d.sup.leases.add({ runId: '32' });
  assert.deepEqual([(await d.remove(d.idOf(kept))).ok, fs.existsSync(kept)], [false, true]);
  d.sup.leases.clear();
  assert.equal((await d.remove(d.idOf(kept))).ok, true);
  assert.deepEqual([fs.existsSync(kept), git(clone, 'worktree', 'list').includes('conv-32'), d.sup.worktrees], [false, false, []]);
  assert.equal((await d.remove('inventado')).ok, false);
});

test('con los cambios remotos apagados en la máquina, no borra nada', async () => {
  const dir = await wt('40');
  fs.writeFileSync(path.join(dir, 'mio.txt'), 'x');
  orphan(dir);
  const d = daemon({ remoteRepoEdits: false });
  await d.gc();
  assert.deepEqual([(await d.remove(d.idOf(dir))).ok, fs.existsSync(dir)], [false, true]);
});
