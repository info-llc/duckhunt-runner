// los tokens que gasta un turno de codex y su tope (t#893, t#892). lo usan la sesión de un segmento (codex-session.ts) y la
// puerta que lo mide contra el binario real (G18).
// decisiones:
// - `total` es el acumulado del hilo, también al reanudarlo, así que se resta el que había al empezar el turno (el primer
//   `total` del turno menos su `last`); sumar cada `last` contaría los repetidos.
// - el tope (`limits.budgetTokens` del claim) cuenta lo mismo que la cuota diaria: lo nuevo, sin la caché (quotaTokens).
// - codex informa cuando acaban las tools de cada respuesta (medido en 0.177.4): el corte cae entre dos llamadas al modelo, con
//   la última respuesta ya gastada, y nunca corta un comando a medias. el tope se puede pasar en una respuesta.
// - `reached` se llama una sola vez, con el hilo y el turno que hay que interrumpir.

import type { RunTokenUsage } from '../../vendor/runner-protocol/index.js';
import { quotaTokens } from '../token-usage.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

/** el turno que llegó a su tope. */
export interface CodexTurnRef {
  threadId: string | null;
  turnId: string | null;
}

/** el contador de tokens de un segmento (ver cabecera); `budget` null = sin tope. */
export class CodexTokenMeter {
  /** lo gastado en el segmento; undefined = codex no lo dijo. */
  tokens: RunTokenUsage | undefined;
  /** ¿llegó al tope? */
  exhausted = false;
  // el total del hilo antes del turno que habla.
  private before: Required<RunTokenUsage> | null = null;
  private turn: string | null = null;

  constructor(
    private readonly budget: number | null,
    private readonly reached: (turn: CodexTurnRef) => void,
  ) {}

  /** los params de un thread/tokenUsage/updated; lo que no se entiende no cuenta. */
  note(params: unknown): void {
    if (!isObj(params) || !isObj(params.tokenUsage)) return;
    const [total, last] = [breakdownOf(params.tokenUsage.total), breakdownOf(params.tokenUsage.last)];
    if (total === null || last === null) return;
    const turnId = str(params.turnId);
    // uno de un turno anterior (al reanudar) no cuenta: la base es la del turno que habla, que puede hacerlo antes de que
    // llegue la respuesta de turn/start.
    if (this.before === null || turnId !== this.turn) this.before = minus(total, last);
    this.turn = turnId;
    this.tokens = minus(total, this.before);
    if (this.budget === null || this.exhausted || quotaTokens(this.tokens) < this.budget) return;
    this.exhausted = true;
    this.reached({ threadId: str(params.threadId), turnId });
  }
}

// un TokenUsageBreakdown de codex; null si no se entiende.
function breakdownOf(v: unknown): Required<RunTokenUsage> | null {
  if (!isObj(v)) return null;
  const [inputTokens, outputTokens] = [count(v.inputTokens), count(v.outputTokens)];
  return inputTokens !== null && outputTokens !== null ? { inputTokens, cachedInputTokens: count(v.cachedInputTokens) ?? 0, outputTokens } : null;
}

const minus = (a: Required<RunTokenUsage>, b: Required<RunTokenUsage>): Required<RunTokenUsage> => ({
  inputTokens: Math.max(0, a.inputTokens - b.inputTokens),
  cachedInputTokens: Math.max(0, a.cachedInputTokens - b.cachedInputTokens),
  outputTokens: Math.max(0, a.outputTokens - b.outputTokens),
});
