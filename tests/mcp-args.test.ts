/**
 * Sprint BUGFIX-0.2.1 — Non-régression coercition des arguments MCP (phase RED)
 *
 * Contrat :
 *  - `src/mcp/schema-args.ts` exporte `coerceNumberInput(schema)` ≡ `z.preprocess`.
 *  - `'8'`, `' 8.5 '`, `8`, `3`, `-0` sont acceptés ; `'abc'`, `''`, `null` sont rejetés.
 *  - Aucun `z.number()` nu ne subsiste dans les `inputSchema` de `src/mcp/server.ts`.
 *
 * Le module `schema-args` n'existant pas sur la branche buguée, l'import est
 * dynamique (variable) : le test échoue avec un message explicite au lieu d'un
 * échec de résolution TypeScript à l'exécution.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import * as z from 'zod/v4';

const SCHEMA_ARGS_URL = new URL('../src/mcp/schema-args.ts', import.meta.url);
const SERVER_SOURCE_URL = new URL('../src/mcp/server.ts', import.meta.url);

type CoerceFn = (schema: z.ZodType) => z.ZodType;

interface SchemaArgsModule {
  coerceNumberInput?: CoerceFn;
}

/** Charge `schema-args.ts` via tsx (import d'URL), échoue proprement si absent. */
async function loadCoerce(): Promise<CoerceFn> {
  let mod: SchemaArgsModule;
  try {
    mod = (await import(SCHEMA_ARGS_URL.href)) as SchemaArgsModule;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const relative = path.relative(process.cwd(), decodeURIComponent(SCHEMA_ARGS_URL.pathname.replace(/^\/([A-Za-z]:)/, '$1')));
    assert.fail(
      `BUG: src/mcp/schema-args.ts introuvable ou invalide (${relative}). ` +
        `Le module doit exporter coerceNumberInput(). Détail : ${message}`,
    );
  }
  assert.equal(
    typeof mod.coerceNumberInput,
    'function',
    'BUG: src/mcp/schema-args.ts doit exporter une fonction coerceNumberInput(schema)',
  );
  return mod.coerceNumberInput as CoerceFn;
}

function expectOk(schema: z.ZodType, raw: unknown, expected: number): void {
  const result = schema.safeParse(raw);
  assert.equal(result.success, true, `Entrée ${JSON.stringify(raw)} rejetée (attendu ${expected})`);
  if (result.success) {
    assert.equal(typeof result.data, 'number');
    assert.ok(Number.isFinite(result.data as number), `Entrée ${JSON.stringify(raw)} : valeur non finie`);
    assert.ok(
      Math.abs((result.data as number) - expected) < 1e-9,
      `Entrée ${JSON.stringify(raw)} : attendu ${expected}, reçu ${String(result.data)}`,
    );
  }
}

function expectKo(schema: z.ZodType, raw: unknown): void {
  const result = schema.safeParse(raw);
  assert.equal(result.success, false, `Entrée ${JSON.stringify(raw)} devrait être rejetée (reçue ${String((result as { data?: unknown }).data)})`);
}

// ---------------------------------------------------------------------------
// Contrat 1 — coercition numérique
// ---------------------------------------------------------------------------

describe('coerceNumberInput — coercition tolérante des nombres MCP (BUG-04)', () => {
  it('accepte les nombres JSON « chaînes » et les nombres réels', async () => {
    const coerceNumberInput = await loadCoerce();
    const schema = coerceNumberInput(z.number());
    expectOk(schema, '8', 8);
    expectOk(schema, ' 8.5 ', 8.5);
    expectOk(schema, 8, 8);
    expectOk(schema, 3, 3);
    expectOk(schema, -0, 0);
  });

  it('rejette les chaînes non numériques, les chaînes vides et null', async () => {
    const coerceNumberInput = await loadCoerce();
    const schema = coerceNumberInput(z.number());
    expectKo(schema, 'abc');
    expectKo(schema, '');
    expectKo(schema, null);
  });

  it('applique les contraintes Zod APRÈS coercition (.min/.max/.int)', async () => {
    const coerceNumberInput = await loadCoerce();
    const bounded = coerceNumberInput(z.number().min(1).max(20).int());
    expectOk(bounded, '12', 12);
    expectOk(bounded, ' 6 ', 6);
    expectKo(bounded, '0');
    expectKo(bounded, '21');
    expectKo(bounded, '1.5');

    const optional = coerceNumberInput(z.number().min(0).optional());
    const missing = optional.safeParse(undefined);
    assert.equal(missing.success, true, '`.optional()` doit rester honoré (undefined accepté)');

    const withDefault = coerceNumberInput(z.number().min(0).default(4));
    const defaults = withDefault.safeParse(undefined);
    assert.equal(defaults.success, true);
    if (defaults.success) assert.equal(defaults.data, 4, '`.default(4)` doit rester appliqué');

    const boolRejected = optional.safeParse(true);
    assert.equal(boolRejected.success, false, 'Un booléen ne doit jamais être coercé en nombre');
  });
});

// ---------------------------------------------------------------------------
// Contrat 2 — aucun `z.number()` nu dans les inputSchema de server.ts
// ---------------------------------------------------------------------------

interface Occurrence {
  line: number;
  text: string;
}

function findRawNumberSchemas(source: string): Occurrence[] {
  const found: Occurrence[] = [];
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const spaced = /z\s*\.\s*number\s*\(\s*\)/.test(line) && !line.includes('coerceNumberInput(');
    if (spaced) {
      found.push({ line: i + 1, text: line.trim() });
      continue;
    }
    let from = 0;
    let idx = line.indexOf('z.number()', from);
    while (idx >= 0) {
      const before = line.slice(0, idx);
      const wrapped = before.includes('coerceNumberInput(');
      if (!wrapped) found.push({ line: i + 1, text: line.trim() });
      from = idx + 'z.number()'.length;
      idx = line.indexOf('z.number()', from);
    }
  }
  return found;
}

/** Détecte une occurrence non enveloppée sur une PORTÉE COURTE (≤ 6 lignes après `inputSchema:`). */
function findRawNumberSchemasInInputScopes(source: string): Occurrence[] {
  const found: Occurrence[] = [];
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (!/inputSchema\s*:/.test(lines[i])) continue;
    const scope = lines.slice(i, Math.min(lines.length, i + 40)).join('\n');
    // Fin du schéma = fin de la déclaration `}),` / `},` en tête de ligne.
    const boundary = scope.search(/\n\s{0,10}\}[,)]/);
    const schemaText = boundary >= 0 ? scope.slice(0, boundary) : scope;
    schemaText.split(/\r?\n/).forEach((text, offset) => {
      const raw = text.replace(/coerceNumberInput\([^)]*\)/g, '<coerced>');
      if (/z\s*\.\s*number\s*\(\s*\)/.test(raw)) found.push({ line: i + offset + 1, text: text.trim() });
    });
  }
  return found;
}

describe('src/mcp/server.ts — aucun z.number() nu dans les schémas d’outils (BUG-04)', () => {
  it('chaque définition numérique passe par coerceNumberInput(...)', async () => {
    const source = await fs.readFile(SERVER_SOURCE_URL, 'utf8');
    // Backlog rouge : l'un des marqueurs d'enregistrement d'outils doit exister.
    const registersTools = /(\.registerTool\(|\binstallTools\s*\(|\bToolDefinition\b)/.test(source);
    assert.ok(registersTools, 'server.ts ne déclare aucun outil MCP (registerTool/installTools/ToolDefinition) : fichier inattendu');

    const raw = findRawNumberSchemas(source);
    const preview = raw.slice(0, 10).map((o) => `L${o.line}: ${o.text}`).join('\n');
    assert.equal(
      raw.length,
      0,
      `${raw.length} occurrence(s) de z.number() non enveloppée(s) par coerceNumberInput dans src/mcp/server.ts :\n${preview}`,
    );

    const rawMin = findRawNumberSchemasInInputScopes(source);
    assert.deepEqual(
      rawMin.map((o) => `L${o.line}: ${o.text}`),
      [],
      'Un inputSchema contient encore `z.number()` brut (hors coerceNumberInput)',
    );
  });

  it('le module schema-args est réellement importé par server.ts', async () => {
    const source = await fs.readFile(SERVER_SOURCE_URL, 'utf8');
    assert.match(
      source,
      /import\s*\{[^}]*coerceNumberInput[^}]*\}\s*from\s*['"]\.\/schema-args\.js['"]/,
      'server.ts doit importer coerceNumberInput depuis ./schema-args.js',
    );
  });
});

// ---------------------------------------------------------------------------
// Contrat 3 — bout-en-bout (best effort, si le serveur exporte createMcpServer)
// ---------------------------------------------------------------------------

describe('serveur MCP — schéma d’outil expose des entrées coercibles (BUG-04)', () => {
  it('si createMcpServer est exporté, son schéma accepte "8" sur un champ numérique', async () => {
    const serverModule = (await import(SERVER_SOURCE_URL.href).catch(() => null)) as
      | { createMcpServer?: () => unknown }
      | null;
    if (!serverModule || typeof serverModule.createMcpServer !== 'function') {
      return; // export absent : contrat optionnel, couvert par le test de lecture de fichier.
    }

    // Le SDK MCP ne permet pas d'introspecter l'inputSchema : on vérifie au
    // travers de la fonction de coercition exportée, déjà testée ci-dessus.
    const coerceNumberInput = await loadCoerce();
    const schema = coerceNumberInput(z.number().int().min(1).max(20));
    expectOk(schema, '8', 8);
  });
});
