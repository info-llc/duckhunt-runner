// el guard opcional de claude (t#895, t#440 P13): con `defaults.guard.claude: edit`, una conversación de edición corre
// dentro de bubblewrap. cierra dos huecos medidos: dejar en ~/.claude algo que otra sesión ejecute (t#652) y leer el
// environ de otro proceso del usuario (la contraseña del servidor de un run de opencode).
// - lo que claude ejecuta al cargar (settings, hooks, plugins, skills, agents, commands) queda de solo lectura, en su
//   ruta real, también lo que enlacen desde otra carpeta; los datos de los plugins siguen escribibles. lo que falte se crea
//   vacío: bwrap no monta sobre lo que no está.
// - un symlink no se protege montando su destino: se borra y se pone otro. cada enlace del camino se monta sobre sí mismo
//   (deja de poder borrarse o renombrarse) y cada directorio renombrable, también. bwrap no monta sobre un symlink: lo
//   hacen unshare y mount antes de entrar, y bwrap hereda esos montajes ya bloqueados.
// - en ~/.claude/projects se tapan los proyectos ajenos que hay al lanzar, menos la memoria nativa del repo y la sesión que
//   se retoma. el dir entero no: al entrar en un worktree claude muda la sesión a un proyecto nuevo, que se perdería.
// - pid propio: ni el environ ni la memoria de otros procesos. con él, los registros de claude por pid (`sessions`, sus
//   sockets) van vacíos: los pids de dentro se repiten entre runs y los de fuera parecerían muertos.
// - del runtime dir solo se tapan el bus y systemd (`systemd-run --user` lanzaría algo fuera del guard); el resto sigue: el
//   agente de ssh y los locks compartidos entre sesiones.
// decisiones:
// - ~/.claude en sí sigue escribible: claude renueva ahí su login con un rename.
// - bwrap admite 9000 argumentos: los proyectos ajenos van sin `--perms` (dos por proyecto).
// - falla cerrado: si el guard no arranca (se prueba con los montajes del run y `true`), el run no se lanza sin él.
// - el único paso por una shell es PIN_SCRIPT, constante; las rutas van como argumentos.
// non-goals: un sandbox. el resto del disco sigue escribible (~/.bashrc, ~/.claude.json, CLAUDE.md) y docker, si el usuario
// lo tiene, sale del guard.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BWRAP_COMMAND } from '../guard/bwrap-guard.js';

export const CLAUDE_GUARD = { off: 'off', edit: 'edit' } as const;
export type ClaudeGuard = (typeof CLAUDE_GUARD)[keyof typeof CLAUDE_GUARD];

const MODES = new Set<string>(Object.values(CLAUDE_GUARD));

// lo de ~/.claude que ejecuta código al cargar.
const PROTECTED_FILES = ['settings.json', 'settings.local.json'] as const;
const PROTECTED_DIRS = ['hooks', 'plugins', 'skills', 'agents', 'commands'] as const;
const PLUGIN_DATA = path.join('plugins', 'data');
const PROJECTS = 'projects';
const MEMORY = 'memory';
// lo que claude añade al nombre del proyecto en los worktrees que crea bajo el cwd (`<cwd>/.claude/worktrees/<x>`).
const CWD_WORKTREES = '--claude-worktrees-';
const SESSIONS = 'sessions';
const EMPTY_SETTINGS = '{}\n';
const TRANSCRIPT_EXT = '.jsonl';
// lo del runtime dir que se tapa: el bus de sesión, el socket privado de systemd y los sockets de claude por pid.
const RUNTIME_MASKED = ['bus', 'systemd', 'cc-socks'] as const;

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const MASK_DIR_MODE = '0700';
const DEV_NULL = '/dev/null';
// el tope de symlinks de una ruta (el del kernel) y el de un nombre de proyecto: más largo, claude lo recorta con un hash.
const MAX_LINKS = 40;
const PROJECT_NAME_MAX_CHARS = 200;
const PROBE_TIMEOUT_MS = 10_000;
const PROBE_COMMAND = 'true';
const REASON_MAX_CHARS = 300;
const PIN_END = '--';
// clava cada enlace sobre sí mismo hasta PIN_END, suelta las capabilities y ejecuta el resto.
const PIN_SCRIPT = `while [ "$1" != ${PIN_END} ]; do mount --bind -o X-mount.nocanonicalize -- "$1" "$1" || exit 1; shift; done; shift; exec setpriv --inh-caps=-all --ambient-caps=-all "$@"`;
const PIN_COMMAND = ['unshare', '--user', '--map-current-user', '--keep-caps', '--mount', '--', 'sh', '-c', PIN_SCRIPT, 'pin'] as const;

/** el modo de la config; uno desconocido es `edit` (lo dice `warning`): una errata no apaga el guard. */
export function claudeGuardOf(wanted: unknown): { mode: ClaudeGuard; warning: string | null } {
  if (wanted === undefined) return { mode: CLAUDE_GUARD.off, warning: null };
  if (typeof wanted === 'string' && MODES.has(wanted)) return { mode: wanted as ClaudeGuard, warning: null };
  return { mode: CLAUDE_GUARD.edit, warning: `defaults.guard.claude no es ${[...MODES].join(' ni ')}: uso ${CLAUDE_GUARD.edit}` };
}

/** el run que se encierra. */
export interface ClaudeGuardRun {
  configDir: string;
  cwd: string;
  resumeSessionId: string | null;
  // el $XDG_RUNTIME_DIR del run (null = sin él).
  runtimeDir: string | null;
}

/** los montajes de un run: los enlaces que se clavan y los argumentos de bwrap. */
export interface ClaudeGuardPlan {
  links: string[];
  mounts: string[];
}

interface Walk {
  real: string;
  links: string[];
  dirs: string[];
}

// recorre `p` como el kernel: su ruta real, los symlinks que cruza y los directorios por los que pasa.
function walk(p: string): Walk {
  const links: string[] = [];
  const dirs: string[] = [];
  const step = (base: string, rest: readonly string[]): string => {
    const [name, ...tail] = rest;
    if (name === undefined) return base;
    if (name === '' || name === '.') return step(base, tail);
    if (name === '..') return step(path.dirname(base), tail);
    const at = path.join(base, name);
    const st = fs.lstatSync(at);
    if (st.isSymbolicLink()) {
      links.push(at);
      if (links.length > MAX_LINKS) throw new Error(`demasiados symlinks en ${p}`);
      const target = fs.readlinkSync(at);
      return step(path.isAbsolute(target) ? '/' : base, [...target.split('/'), ...tail]);
    }
    if (st.isDirectory()) dirs.push(at);
    return step(at, tail);
  };
  const real = step('/', path.resolve(p).split('/'));
  return { real, links, dirs: dirs.filter((d) => d !== real) };
}

// ¿puede este usuario renombrar o borrar `p`? si el directorio es suyo, también: le basta un chmod.
function replaceable(p: string): boolean {
  const parent = path.dirname(p);
  if (parent === p) return false;
  if (fs.statSync(parent).uid === process.getuid?.()) return true;
  try {
    fs.accessSync(parent, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

const present = (p: string): fs.Stats | null => fs.lstatSync(p, { throwIfNoEntry: false }) ?? null;

// crea lo protegido que falte (ver cabecera); otro proceso puede haberlo creado a la vez.
function ensureProtected(configDir: string): void {
  [...PROTECTED_DIRS, PLUGIN_DATA].map((d) => path.join(configDir, d)).forEach((d) => present(d) ?? fs.mkdirSync(d, { recursive: true, mode: DIR_MODE }));
  PROTECTED_FILES.map((f) => path.join(configDir, f))
    .filter((f) => present(f) === null)
    .forEach((f) => {
      try {
        fs.writeFileSync(f, EMPTY_SETTINGS, { flag: 'wx', mode: FILE_MODE });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    });
}

// las entradas de un directorio protegido que son symlinks (skills y agentes de otra carpeta): su destino se protege igual.
const linkedEntries = (dir: string): Walk[] =>
  fs.statSync(dir).isDirectory()
    ? fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isSymbolicLink() && fs.existsSync(path.join(dir, e.name)))
        .map((e) => walk(path.join(dir, e.name)))
    : [];

// el nombre con el que claude guarda un proyecto (su ruta real sin lo que no es alfanumérico).
function projectName(dir: string): string {
  const name = fs.realpathSync.native(dir).replace(/[^a-zA-Z0-9]/g, '-');
  if (name.length > PROJECT_NAME_MAX_CHARS) throw new Error(`la ruta ${dir} es demasiado larga para saber dónde guarda claude su sesión`);
  return name;
}

// el checkout principal del repo de `cwd`: la memoria nativa de un worktree vive en su proyecto. null = no es un repo.
function mainCheckout(cwd: string): string | null {
  try {
    const common = execFileSync('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: PROBE_TIMEOUT_MS }).trim();
    return path.basename(common) === '.git' ? path.dirname(common) : null;
  } catch {
    return null;
  }
}

const byDepth = (a: string, b: string): number => a.split('/').length - b.split('/').length || (a < b ? -1 : 1);
const unique = (items: readonly string[]): string[] => Array.from(new Set(items));
const bind = (p: string): string[] => ['--bind', p, p];
const mask = (p: string): string[] => ['--perms', MASK_DIR_MODE, '--tmpfs', p];

// los montajes de ~/.claude/projects: se tapan los proyectos ajenos que hay al lanzar y, dentro de ellos, se dejan la
// memoria del repo y la sesión que se retoma si se guardó en otro proyecto (su transcript y su carpeta).
function projectMounts(projects: string, run: ClaudeGuardRun): string[] {
  const own = projectName(run.cwd);
  const main = mainCheckout(run.cwd);
  const mainName = main === null ? own : projectName(main);
  fs.mkdirSync(path.join(projects, own), { recursive: true, mode: DIR_MODE });
  const memory = path.join(projects, mainName, MEMORY);
  if (mainName !== own) fs.mkdirSync(memory, { recursive: true, mode: DIR_MODE });
  const foreign = fs
    .readdirSync(projects)
    .filter((name) => name !== own && !name.startsWith(`${own}${CWD_WORKTREES}`))
    .map((name) => path.join(projects, name))
    .filter((p) => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() === true)
    .map((p) => fs.realpathSync.native(p));
  const { resumeSessionId: sid } = run;
  const resumed = sid === null || path.basename(sid) !== sid ? [] : foreign.flatMap((dir) => [path.join(dir, `${sid}${TRANSCRIPT_EXT}`), path.join(dir, sid)]).filter((p) => fs.existsSync(p));
  return [...foreign.flatMap((p) => ['--tmpfs', p]), ...[...(mainName === own ? [] : [fs.realpathSync.native(memory)]), ...resumed].flatMap(bind)];
}

/** los montajes que encierran un run (ver cabecera). crea en ~/.claude lo protegido que falte; lanza si algo no se puede
 *  proteger. */
export function claudeGuardPlan(run: ClaudeGuardRun): ClaudeGuardPlan {
  ensureProtected(run.configDir);
  const top = [...PROTECTED_FILES, ...PROTECTED_DIRS].map((name) => walk(path.join(run.configDir, name)));
  const cwd = fs.realpathSync.native(run.cwd);
  // una skill enlazada al repo en el que trabaja el run se queda como está: protegerla dejaría el run sin escribir.
  const linked = top.flatMap((w) => linkedEntries(w.real)).filter((w) => !`${cwd}/`.startsWith(`${w.real}/`));
  const guarded = [...top, ...linked];
  const data = walk(path.join(run.configDir, PLUGIN_DATA)).real;
  const [projects, sessions] = [PROJECTS, SESSIONS].map((name) => {
    const dir = path.join(run.configDir, name);
    fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    return fs.realpathSync.native(dir);
  }) as [string, string];
  const pinned = unique(guarded.flatMap((w) => w.dirs)).filter(replaceable).sort(byDepth);
  const { runtimeDir } = run;
  const runtime = runtimeDir === null ? [] : RUNTIME_MASKED.map((name) => path.join(runtimeDir, name));
  return {
    links: unique(guarded.flatMap((w) => w.links)).filter(replaceable),
    mounts: [
      ...pinned.flatMap(bind),
      ...unique(guarded.map((w) => w.real)).sort(byDepth).flatMap((p) => ['--ro-bind', p, p]),
      ...bind(data),
      ...projectMounts(projects, run),
      ...mask(sessions),
      ...runtime.flatMap((p) => {
        const st = present(p);
        if (st === null) return [];
        return st.isDirectory() ? mask(p) : ['--ro-bind', DEV_NULL, p];
      }),
    ],
  };
}

/** el comando que corre `command` dentro del guard. */
export function claudeGuardCommand(plan: ClaudeGuardPlan, command: string, args: readonly string[]): { command: string; args: string[] } {
  // `--dev-bind`: los dispositivos del host (kvm, gpu, shm) siguen disponibles.
  const bwrap = [BWRAP_COMMAND, '--die-with-parent', '--new-session', '--unshare-pid', '--dev-bind', '/', '/', '--proc', '/proc', ...plan.mounts, '--', command, ...args];
  const [first, ...rest] = plan.links.length === 0 ? bwrap : [...PIN_COMMAND, ...plan.links, PIN_END, ...bwrap];
  return { command: first!, args: rest };
}

/** por qué el guard de este run no arranca en esta máquina; null = arranca. */
export function claudeGuardFailure(plan: ClaudeGuardPlan, cwd: string, env: NodeJS.ProcessEnv): string | null {
  if (process.platform !== 'linux') return 'solo funciona en linux';
  const probe = claudeGuardCommand(plan, PROBE_COMMAND, []);
  try {
    execFileSync(probe.command, probe.args, { cwd, env, stdio: ['ignore', 'ignore', 'pipe'], timeout: PROBE_TIMEOUT_MS });
    return null;
  } catch (err) {
    const { code, stderr, message } = err as NodeJS.ErrnoException & { stderr?: Buffer };
    if (code === 'ENOENT') return `falta ${probe.command}`;
    return (stderr?.toString().trim() || message).slice(0, REASON_MAX_CHARS);
  }
}
