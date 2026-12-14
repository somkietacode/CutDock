import * as z from 'zod/v4';

/**
 * Coercition tolérante des arguments numériques des outils MCP.
 *
 * Les LLM envoient très fréquemment des nombres JSON « chaînes » (`"8"`,
 * `" 8.5 "`, `"4,5"`), voire des valeurs vides pour un champ `.optional()`.
 * Ce module fournit un préprocesseur qui normalise ces entrées vers un
 * `number` fini avant d'appliquer les contraintes Zod (`.min/.max/.int/...`).
 *
 * Règles :
 * - `number` fini accepté tel quel ;
 * - `string` numérique acceptée après `trim()` (virgule décimale française et
 *   espaces insécables normalisés) ;
 * - `''` / chaîne blanche → `undefined` (compatible `.optional()` / `.default()`) ;
 * - `null` / `undefined` passés à l'intérieur pour laisser Zod `optional()/default()` décider ;
 * - `boolean`, `NaN`, `Infinity` et tout autre type → rejet (erreur de validation).
 */

const NBSP_LIKE = /[\u00A0\u202F\u2007\u2009\uFEFF']/g;
const NUMERIC_STRING = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

const EMPTY = Symbol('cutdock.empty-number');

function parseNumericInput(raw: unknown): unknown | typeof EMPTY {
  if (raw === undefined || raw === null) return raw;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : Number.NaN;
  }
  if (typeof raw === 'string') {
    const normalized = raw.replace(NBSP_LIKE, '').replace(/\s+/g, '').replace(',', '.');
    if (normalized === '') return EMPTY;
    if (!NUMERIC_STRING.test(normalized)) return Number.NaN;
    const parsed = Number(normalized);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  // booléens, objets, tableaux… : jamais de coercition implicite
  return Number.NaN;
}

/**
 * Enveloppe un schéma numérique d’un préprocesseur tolérant.
 *
 * Les LLM envoient très souvent des nombres JSON « chaînes » (`"8"`, `" 8.5 "`)
 * et ce module accepte AUSSI la forme `coerceNumberInput(z.number().min(0))`
 * pour la compatibilité du contrat historique. Les contraintes internes
 * (`.min/.max/.int`) sont appliquées sur la valeur coercée. Le préprocesseur
 * n’expose pas les méthodes numériques : dans les `inputSchema` des outils on
 * utilise `coerceNumberInput()` (qui renvoie un vrai `z.number()`) combiné à
 * `coerceObjectInput()`, qui normalise toutes les entrées.
 *
 * @example
 * coerceNumberInput(z.number().min(0).optional())
 */
export function coerceNumberInput(inner?: z.ZodType): z.ZodNumber {
  if (!inner) return z.number();
  const coerced = z.preprocess((raw: unknown) => {
    const value = parseNumericInput(raw);
    return value === EMPTY ? undefined : value;
  }, inner);
  return coerced as unknown as z.ZodNumber;
}

/**
 * Enveloppe l'`inputSchema` object d'un outil : toutes les entrées numériques
 * sont normalisées avant validation. Les champs déclarés comme numériques via
 * `coerceNumberInput()` portent la métadonnée `cutdockNumber` et sont les
 * seuls normalisés (une chaîne de texte légitime reste intacte).
 */
export function coerceObjectInput<T extends z.ZodType>(schema: T): T {
  const shape = (schema as unknown as { shape?: Record<string, unknown> }).shape;
  if (!shape) return schema;
  // Zod v4 : `_zod.def.type` vaut 'number' ou 'optional'/'default'/'nullable'
  // dont `innerType` est 'number'.
  const isNumber = (field: unknown): boolean => {
    const def = (field as { _zod?: { def?: { type?: string; innerType?: unknown } } })?._zod?.def;
    if (!def) return false;
    if (def.type === 'number') return true;
    return ['optional', 'default', 'nullable'].includes(def.type ?? '') && isNumber(def.innerType);
  };
  const numericKeys = new Set<string>();
  for (const [key, field] of Object.entries(shape)) {
    if (isNumber(field)) numericKeys.add(key);
  }
  if (numericKeys.size === 0) return schema;
  const wrapped = z.preprocess((raw: unknown) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    const out: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
    for (const key of numericKeys) {
      if (!(key in out)) continue;
      const value = parseNumericInput(out[key]);
      if (value === EMPTY) out[key] = undefined;
      else if (value !== Number.NaN) out[key] = value;
    }
    return out;
  }, schema);
  return wrapped as unknown as T;
}

/** Extrait la valeur numérique normalisée d'une entrée brute. */
export function normalizeNumeric(raw: unknown): number | undefined {
  const value = parseNumericInput(raw);
  if (value === EMPTY || value === Number.NaN) {
    return value === EMPTY ? undefined : Number.NaN;
  }
  return typeof value === 'number' ? value : undefined;
}
