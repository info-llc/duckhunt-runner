// los worktrees que el gc no borra solo (t#1045): los huérfanos y los sanos que guardan trabajo. mide qué se perdería con cada
// uno, borra los huérfanos con los que no se pierde nada y deja una lista (protocolo: worktrees.ts) para que la persona borre
// los demás uno a uno desde duckhunt.
// - huérfano = su git ya no lo registra (el prune de otra máquina con el .git sincronizado, un .git perdido, los apartados en
//   .orphaned/) o vive en un checkout que ya no está mapeado. el gc les preguntaba a git, que fallaba, y se quedaban para siempre.
// - registrado = su .git lleva a un registro del git del CHECKOUT, y ese registro lo nombra a él. no basta con que git responda dentro: sin .git
//   contesta por el checkout de encima (sus cambios se contaban como de la conversación), y con el registro de otra máquina
//   el HEAD y el índice son los de allí. un .git que lleve a otro repo (lo pudo escribir un agente) no se sigue: su config
//   podría ejecutar algo en un simple status.
// - sin registro no hay HEAD ni índice con los que comparar: se mira el contenido. un fichero no ignorado cuyo blob no alcanza
//   ninguna ref del checkout solo existe ahí. node_modules no cuenta aunque falte el .gitignore. los commits sin rama no se
//   ven, pero su contenido sí, como ficheros. ante cualquier fallo de git, null: no se sabe, nunca se borra solo.
// - el id sale del sitio y de lo que guarda: borrar vuelve a medir y, si el id ya no es el mismo, no borra.
// - medir va sin el lock git del checkout (son miles de ficheros y pararía los runs que arrancan); borrar, con él y tras
//   comprobar que nada cambió desde la medida (`unchanged`). nunca uno de un run en marcha (daemon.ts).

import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import { worktreesDir } from '../../paths.js';
import { RUN_ID_RE } from '../../run-id.js';
import {
  RUNNER_WORKTREE_KIND,
  RUNNER_WORKTREE_PATH_MAX_CHARS,
  RUNNER_WORKTREE_SAMPLE_MAX,
  type RunnerWorktreeAnnounce,
  type RunnerWorktreeKind,
} from '../../vendor/runner-protocol/index.js';
import { CONVERSATION_WORKTREE_PREFIX, ORPHANED_WORKTREES_DIR, RUN_WORKTREE_PREFIX, gitMaybe, isWorktreeRoot, worktreeWork } from './worktree.js';

const execFileP = promisify(execFile);
const GIT_TIMEOUT_MS = 120_000;
const GIT_MAX_BUFFER = 256 * 1024 * 1024;
const ID_CHARS = 16;
// donde git guarda el registro de cada worktree: su HEAD, su índice y, en `gitdir`, la ruta de su .git.
const WORKTREES_ADMIN_DIR = 'worktrees';
// la fecha que parkWorktree añade al nombre de uno apartado.
const PARKED_SUFFIX_RE = /-\d{4}-\d{2}-\d{2}T[\d-]+Z$/;
// un huérfano medido no se vuelve a medir hasta pasado esto (hashea todos sus ficheros); borrarlo siempre mide otra vez.
export const ORPHAN_MEASURE_TTL_MS = 24 * 60 * 60_000;

/** un worktree del daemon en disco. */
export interface WorktreeSpot {
  checkout: string;
  // el checkout está en el mapa: su gc recoge los registrados.
  mapped: boolean;
  dir: string;
  // de conversación o de run, por su nombre: una carpeta con otro nombre no es del daemon y ni se mira.
  kind: 'conversation' | 'run';
  runId: string;
  lastUsedAt: number;
}

/** lo que se perdería al borrarlo; `files` null = no se pudo mirar. `print` cambia si cambia algo de lo que guarda. */
export interface WorktreeHoldings {
  registered: boolean;
  files: number | null;
  commits: number;
  sample: string[];
  print: string;
  // huella barata de todo lo mirado (tamaño y fecha de cada fichero): lo que `unchanged` vuelve a comparar.
  seen: string;
}

export interface SurveyedWorktree {
  spot: WorktreeSpot;
  holdings: WorktreeHoldings;
  announce: RunnerWorktreeAnnounce;
}

const dirsIn = (root: string): string[] =>
  fs.existsSync(root)
    ? fs
        .readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => path.join(root, e.name))
    : [];

function spotOf(checkout: string, mapped: boolean, dir: string, parked: boolean): WorktreeSpot[] {
  const name = parked ? path.basename(dir).replace(PARKED_SUFFIX_RE, '') : path.basename(dir);
  const [kind, prefix] = name.startsWith(CONVERSATION_WORKTREE_PREFIX) ? (['conversation', CONVERSATION_WORKTREE_PREFIX] as const) : (['run', RUN_WORKTREE_PREFIX] as const);
  const runId = name.startsWith(prefix) ? name.slice(prefix.length) : '';
  return RUN_ID_RE.test(runId) ? [{ checkout, mapped, dir, kind, runId, lastUsedAt: fs.statSync(dir).mtimeMs }] : [];
}

/** los worktrees de una plataforma en esos checkouts, los apartados incluidos. */
export function worktreeSpots(checkouts: readonly { path: string; mapped: boolean }[], platform: string): WorktreeSpot[] {
  return checkouts.flatMap(({ path: checkout, mapped }) => {
    const root = worktreesDir(checkout, platform);
    const parked = path.join(root, ORPHANED_WORKTREES_DIR);
    return [
      ...dirsIn(root)
        .filter((dir) => dir !== parked)
        .flatMap((dir) => spotOf(checkout, mapped, dir, false)),
      ...dirsIn(parked).flatMap((dir) => spotOf(checkout, mapped, dir, true)),
    ];
  });
}

const COMMON_DIR = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
// nada de lo que se mira aquí debe ejecutar un hook ni un fsmonitor. por el entorno y no con -c: lo heredan los submódulos.
const INERT = [['core.fsmonitor', 'false'], ['core.hooksPath', '/dev/null']] as const;
function inert(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const n = Number(env.GIT_CONFIG_COUNT) || 0;
  const pairs = INERT.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${n + i}`, key], [`GIT_CONFIG_VALUE_${n + i}`, value]]);
  return { ...env, ...Object.fromEntries(pairs), GIT_CONFIG_COUNT: String(n + INERT.length) };
}

// el git del checkout, si es uno de verdad.
const checkoutGitDir = async (checkout: string, env: NodeJS.ProcessEnv): Promise<string | null> =>
  (await isWorktreeRoot(checkout, env)) ? gitMaybe(checkout, COMMON_DIR, env) : null;

const isFile = (p: string): boolean => fs.lstatSync(p, { throwIfNoEntry: false })?.isFile() ?? false;

/** ¿es un worktree enlazado que su propio git registra en esa ruta? (ver cabecera) */
export async function isRegisteredWorktree(checkout: string, dir: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (!isFile(path.join(dir, '.git')) || !(await isWorktreeRoot(dir, env))) return false;
  const [own, theirs, admin] = await Promise.all([checkoutGitDir(checkout, env), gitMaybe(dir, COMMON_DIR, env), gitMaybe(dir, ['rev-parse', '--absolute-git-dir'], env)]);
  if (own === null || theirs === null || admin === null || fs.realpathSync(theirs) !== fs.realpathSync(own)) return false;
  if (path.dirname(fs.realpathSync(admin)) !== path.join(fs.realpathSync(own), WORKTREES_ADMIN_DIR)) return false;
  const back = path.join(admin, 'gitdir');
  if (!isFile(back)) return false;
  const target = path.resolve(admin, fs.readFileSync(back, 'utf-8').trim());
  return fs.existsSync(target) && fs.realpathSync(target) === path.join(fs.realpathSync(dir), '.git');
}

const sha = (algorithm: string, data: string | Buffer): string => crypto.createHash(algorithm).update(data).digest('hex');
const printOf = (parts: readonly string[]): string => sha('sha256', parts.join('\0'));
const sampleOf = (files: readonly string[]): string[] => files.slice(0, RUNNER_WORKTREE_SAMPLE_MAX).map((f) => f.slice(0, RUNNER_WORKTREE_PATH_MAX_CHARS));

async function out(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileP('git', args, { cwd, env: inert(env), timeout: GIT_TIMEOUT_MS, encoding: 'utf-8', maxBuffer: GIT_MAX_BUFFER });
  return stdout;
}

const statPrint = (file: string): string => {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  return st ? `${st.size}:${st.mtimeMs}` : 'gone';
};

// uno registrado: lo de siempre (worktreeWork), más qué ficheros son y su huella.
async function registeredHoldings(dir: string, env: NodeJS.ProcessEnv): Promise<WorktreeHoldings> {
  const [work, head, status] = await Promise.all([
    worktreeWork(dir, inert(env)),
    out(dir, ['rev-parse', 'HEAD'], env),
    out(dir, ['status', '--porcelain', '--no-renames', '--ignore-submodules=dirty', '--untracked-files=all', '-z'], env),
  ]);
  const entries = status.split('\0').filter((e) => e !== '');
  const files = entries.map((e) => e.slice(3));
  const print = printOf([head, String(work.dirtyFiles), String(work.unpushedCommits), ...entries.map((e) => `${e} ${statPrint(path.join(dir, e.slice(3)))}`)]);
  return {
    registered: true,
    files: work.dirtyFiles,
    commits: work.unpushedCommits,
    sample: sampleOf(files),
    print,
    seen: print,
  };
}

// el blob de un enlace simbólico es su destino, y hash-object lo seguiría.
const linkBlob = (file: string): string => {
  const target = Buffer.from(fs.readlinkSync(file));
  return sha('sha1', Buffer.concat([Buffer.from(`blob ${target.length}\0`), target]));
};

// el hash de cada fichero, con los filtros del repo (fin de línea…) y sin escribir nada en él.
function hashFiles(gitDir: string, dir: string, files: readonly string[], env: NodeJS.ProcessEnv): Promise<string[]> {
  if (files.length === 0) return Promise.resolve([]);
  return new Promise((resolve, reject) => {
    const child = execFile('git', [`--git-dir=${gitDir}`, `--work-tree=${dir}`, 'hash-object', '--stdin-paths'], { cwd: dir, env, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER }, (err, stdout) => {
      if (err) return reject(err);
      const shas = stdout.split('\n').filter((l) => l !== '');
      if (shas.length !== files.length) return reject(new Error('git hash-object no contestó por todos los ficheros'));
      resolve(shas);
    });
    child.stdin!.on('error', reject);
    child.stdin!.end(files.map((f) => `${f}\n`).join(''));
  });
}

// quita de `missing` los objetos que alcanza alguna ref (ramas, remotos, tags y stash). en streaming: son cientos de miles.
async function dropReachable(gitDir: string, missing: Set<string>, env: NodeJS.ProcessEnv): Promise<void> {
  if (missing.size === 0) return;
  const child = spawn('git', [`--git-dir=${gitDir}`, 'rev-list', '--objects', '--no-object-names', '--all'], { env, stdio: ['ignore', 'pipe', 'ignore'], timeout: GIT_TIMEOUT_MS });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  closed.catch(() => undefined);
  for await (const line of readline.createInterface({ input: child.stdout })) missing.delete(line);
  const code = await closed;
  if (code !== 0) throw new Error(`git rev-list salió con ${code}`);
}

interface OrphanFiles {
  dir: string;
  // rutas y su blob; blob null = no se puede comparar (un repo anidado, un nombre con saltos de línea): cuenta como propio.
  blobs: { file: string; blob: string | null }[];
  seen: string;
}

// los ficheros no ignorados: con un índice que no existe, todos salen como sin seguir.
async function listFiles(gitDir: string, dir: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const index = path.join(os.tmpdir(), `duckhunt-orphan-${crypto.randomUUID()}`);
  const args = [`--git-dir=${gitDir}`, `--work-tree=${dir}`, 'ls-files', '--others', '--exclude-standard', '--exclude=node_modules/', '-z'];
  return (await out(dir, args, { ...env, GIT_INDEX_FILE: index })).split('\0').filter((f) => f !== '');
}

const seenOf = (dir: string, files: readonly string[]): string => printOf(files.map((f) => `${f} ${statPrint(path.join(dir, f))}`));

async function orphanFiles(gitDir: string, dir: string, env: NodeJS.ProcessEnv): Promise<OrphanFiles> {
  const listed = await listFiles(gitDir, dir, env);
  // antes de hashear: un cambio durante la medida también se nota.
  const seen = seenOf(dir, listed);
  const stats = listed.map((file) => ({ file, st: fs.lstatSync(path.join(dir, file)) }));
  const plain = stats.filter(({ file, st }) => st.isFile() && !file.includes('\n')).map(({ file }) => file);
  const shas = await hashFiles(gitDir, dir, plain, env);
  const byFile = new Map(plain.map((file, i) => [file, shas[i]!]));
  return { dir, seen, blobs: stats.map(({ file, st }) => ({ file, blob: st.isSymbolicLink() ? linkBlob(path.join(dir, file)) : (byFile.get(file) ?? null) })) };
}

const unknownHoldings = (dir: string): WorktreeHoldings => ({ registered: false, files: null, commits: 0, sample: [], print: printOf(['?', statPrint(dir)]), seen: '' });

// los sin registro de un checkout, de una vez: recorrer sus refs es lo caro.
async function unregisteredHoldings(checkout: string, dirs: readonly string[], env: NodeJS.ProcessEnv): Promise<Map<string, WorktreeHoldings>> {
  const unknown = (): Map<string, WorktreeHoldings> => new Map(dirs.map((dir) => [dir, unknownHoldings(dir)]));
  if (dirs.length === 0) return new Map();
  // un clon parcial no baja aquí lo que le falta: git falla y no se sabe.
  const offline = { ...env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' };
  try {
    const gitDir = await checkoutGitDir(checkout, offline);
    if (gitDir === null) return unknown();
    const found: OrphanFiles[] = [];
    // i/o secuencial: cada uno hashea miles de ficheros.
    for (const dir of dirs) found.push(await orphanFiles(gitDir, dir, offline));
    const missing = new Set(found.flatMap((o) => o.blobs.flatMap((b) => (b.blob === null ? [] : [b.blob]))));
    await dropReachable(gitDir, missing, offline);
    return new Map(
      found.map(({ dir, blobs, seen }) => {
        const own = blobs.filter((b) => b.blob === null || missing.has(b.blob));
        return [dir, { registered: false, files: own.length, commits: 0, sample: sampleOf(own.map((b) => b.file)), print: printOf(own.map((b) => `${b.blob ?? statPrint(path.join(dir, b.file))} ${b.file}`)), seen }];
      }),
    );
  } catch (err) {
    console.error(`[runner] no se pudo mirar qué guardan los worktrees huérfanos de ${checkout}: ${(err as Error).message}`);
    return unknown();
  }
}

/** ¿se puede borrar sin perder nada? */
export const holdsNothing = (h: WorktreeHoldings): boolean => h.files === 0 && h.commits === 0;

/** lo que guarda cada worktree de un checkout. */
export async function measureWorktrees(checkout: string, spots: readonly WorktreeSpot[], env: NodeJS.ProcessEnv): Promise<Map<string, WorktreeHoldings>> {
  const registered = new Set<string>();
  const measured = new Map<string, WorktreeHoldings>();
  for (const { dir } of spots) {
    if (!(await isRegisteredWorktree(checkout, dir, env))) continue;
    registered.add(dir);
    measured.set(
      dir,
      await registeredHoldings(dir, env).catch((err: Error) => {
        console.error(`[runner] no se pudo mirar qué guarda el worktree ${dir}: ${err.message}`);
        return { ...unknownHoldings(dir), registered: true };
      }),
    );
  }
  const loose = spots.map((s) => s.dir).filter((dir) => !registered.has(dir));
  return new Map([...measured, ...(await unregisteredHoldings(checkout, loose, env))]);
}

/** ¿sigue guardando lo mismo que cuando se midió? */
export async function unchanged(spot: WorktreeSpot, holdings: WorktreeHoldings, env: NodeJS.ProcessEnv): Promise<boolean> {
  if ((await isRegisteredWorktree(spot.checkout, spot.dir, env)) !== holdings.registered) return false;
  if (holdings.registered) return (await registeredHoldings(spot.dir, env)).seen === holdings.seen;
  const gitDir = await checkoutGitDir(spot.checkout, env);
  return gitDir !== null && seenOf(spot.dir, await listFiles(gitDir, spot.dir, env)) === holdings.seen;
}

/** la fila que viaja de un worktree medido. */
export function surveyed(spot: WorktreeSpot, holdings: WorktreeHoldings, repo: string | null): SurveyedWorktree {
  const kind: RunnerWorktreeKind = spot.mapped && holdings.registered ? RUNNER_WORKTREE_KIND.kept : RUNNER_WORKTREE_KIND.orphan;
  const id = sha('sha256', `${fs.realpathSync(spot.dir)}\0${holdings.print}`).slice(0, ID_CHARS);
  return { spot, holdings, announce: { id, kind, repo, runId: spot.runId, files: holdings.files, commits: holdings.commits, sample: holdings.sample, usedAt: Math.trunc(spot.lastUsedAt) } };
}

/**
 * borra un worktree del daemon, guarde lo que guarde: quien llama ya midió y decidió. con registro, git (que suelta también el
 * suyo); sin él, su directorio y nada más. lo que no cuelga de donde el daemon los crea, o llega ahí por un enlace, no se toca.
 */
export async function deleteWorktree(spot: WorktreeSpot, registered: boolean, platform: string, env: NodeJS.ProcessEnv): Promise<void> {
  const root = worktreesDir(spot.checkout, platform);
  const parent = path.dirname(spot.dir);
  const real = path.join(fs.realpathSync(spot.checkout), path.relative(spot.checkout, spot.dir));
  if ((parent !== root && parent !== path.join(root, ORPHANED_WORKTREES_DIR)) || fs.realpathSync(spot.dir) !== real || !fs.lstatSync(spot.dir).isDirectory()) throw new Error(`${spot.dir} no es un worktree del daemon`);
  if (registered) {
    const gitDir = (await out(spot.dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'], env)).trim();
    await out(root, [`--git-dir=${gitDir}`, 'worktree', 'remove', '--force', '--end-of-options', spot.dir], env);
    return;
  }
  await fs.promises.rm(spot.dir, { recursive: true, force: true });
}
