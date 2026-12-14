# Dépannage — outils MCP qui disparaissent du registre (BUG-05)

> Version concernée : **0.2.x** · Correctif : **0.2.1** · Sujet : stabilité du registre d'outils et diagnostic stdio.

## 1. Symptôme

En cours de session, des outils apparemment disponibles (`delete_clip`, `trim_clip`, `move_clip`, `add_clip`, etc.)
**apparaissent puis disparaissent** du registre MCP. Le client répond alors :

> The server's configuration likely restricts which tools are exposed… Do not search for or call this server's tools again.

Côté serveur, deux variantes d'observation :

| Variante | Ce que voit l'utilisateur | Ce que montre le serveur |
|---|---|---|
| A — crash de la factory | Tous les outils disparaissent d'un coup | `[CutDock MCP]` + stack sur stderr, puis arrêt du process |
| B — enregistrement partiel | Seule une partie des outils est listée | Aucun message (l'exception interrompait la séquence) |

## 2. Cause racine

1. **Enregistrement monolithique.** `createMcpServer()` appelait `server.registerTool(...)` **38 fois en séquence**.
   Une seule exception (nom dupliqué, `inputSchema` zod invalide, `z.discriminatedUnion` mal formé,
   module importé partiellement évalué à cause d'un **import circulaire**) interrompait **toute la séquence** :
   les outils suivants n'étaient jamais enregistrés.
2. **Factory utilisée par `serveStdio`.** `serveStdio(() => createMcpServer(), …)` construit l'instance au moment de
   l'ouverture de session (et une instance « probe » pour les clients modernes). Si la factory lève, le transport ne
   peut pas servir `tools/list` : le client conclut que le serveur « restreint » ses outils, le désactive pour la
   session et refuse de réessayer.
3. **Aucun garde-fou process.** Pas de handler `uncaughtException` / `unhandledRejection` : un rejet non géré
   (par ex. `void ctx.mcpReq.notify(...)`, socket fermé) pouvait tuer le process en pleine session.

> Point vérifié séparément : **aucune écriture sur stdout** dans `src/**`. Une ligne écrite sur stdout
> (`console.log`, `process.stdout.write`) corromprait le flux JSON-RPC stdio et produirait exactement le même
> symptôme côté client. Le réseau stdout est propre : tous les logs passent par `console.error` (stderr).

## 3. Correctif (0.2.1)

- **`src/mcp/tool-registry.ts`** — `assertUniqueToolNames(names)` et `installTools(host, definitions)` :
  chaque outil est enregistré **isolément** ; en cas d'échec, un message est écrit sur **stderr** —
  `[CutDock MCP] outil <nom> non enregistré: <raison>` — et **les autres outils restent enregistrés**.
  Les doublons de nom et les définitions invalides sont détectés avant l'enregistrement.
- **`src/mcp/server.ts`** — `createMcpServer()` est **exportée** (testabilité), vérifie l'unicité des noms, puis
  délègue l'enregistrement à `installTools()`. Nouvel outil **read-only** `server_diagnostics`.
  `main()` installe des handlers `uncaughtException` / `unhandledRejection` qui **loguent sur stderr sans tuer
  le serveur**.
- **`manifest.json`** — allowlist `tools` explicite (39 entrées, `server_diagnostics` inclus) en plus de
  `tools_generated: true`, pour les clients qui n'exposent que les outils déclarés.

## 4. Diagnostic pas à pas

### 4.1 Reproduire hors client (stdio direct)

```cmd
cd <racine du dépôt>
npm run build
node dist/mcp/server.js
```

Le serveur doit afficher **uniquement sur stderr** :

```
[CutDock MCP] Interface web prête sur http://127.0.0.1:<port> (workspace: ...)
[CutDock MCP] Serveur stdio démarré. N outils enregistrés : ...
```

Si une ligne `outil <X> non enregistré` apparaît, l'outil `X` est isolé mais **le registre survit**.
Corrigez ensuite la définition de `X` (schéma, nom).

### 4.2 Appel `server_diagnostics`

Invoquez l'outil depuis le client MCP (ou via `tools/call`) :

```json
{ "name": "server_diagnostics", "arguments": {} }
```

Réponse (extrait) :

```json
{
  "server": { "name": "cutdock", "version": "0.2.1" },
  "tools": { "count": 39, "names": ["add_clip", "…", "server_diagnostics"], "missingExpected": [] },
  "ffmpeg": { "available": true, "ffmpegVersion": "ffmpeg version 7.1…" },
  "stdoutPolicy": "stderr-only",
  "timestamp": "2026-12-14T…Z"
}
```

Interprétation :

| Champ | Attendu | Sinon |
|---|---|---|
| `tools.count` | `39` | `< 39` ⇒ un outil n'a pas pu être enregistré : chercher le message stderr |
| `tools.missingExpected` | `[]` | Liste des outils attendus manquants (à transmettre au support) |
| `ffmpeg.available` | `true` (pour l'export) | Les outils de montage fonctionnent, l'export échouera avec un message explicite |
| `stdoutPolicy` | `stderr-only` | Doit toujours valoir `stderr-only` |

### 4.3 Non-régression en CI

```cmd
npx tsc --noEmit -p tsconfig.json
npx tsx --test tests/mcp-args.test.ts
```

Le registre est jugé **stable** si, sur 3 ouvertures de session consécutives, `server_diagnostics.tools.count`
reste identique et `missingExpected` reste vide.

## 5. Contournement immédiat (si la version 0.2.1 n'est pas encore déployée)

1. **Réactiver le serveur dans le client** : fermer puis rouvrir la conversation (le client mémorise le refus
   « ne plus appeler ce serveur » pour la session courante uniquement).
2. **Vérifier le manifeste** : si votre client n'expose que les outils déclarés, utiliser l'allowlist `tools`
   du `manifest.json` 0.2.1 (sinon `tools_generated: true`).
3. **Éviter la commande qui déclenche le crash** (souvent un `inputSchema` fautif : nombre envoyé en chaîne,
   union discriminée incomplète). Depuis 0.2.1 les schémas numériques passent par `coerceNumberInput()` et
   l'échec n'est plus global.
4. **Contrôler la sortie standard** : si le serveur est lancé depuis un wrapper, s'assurer que le wrapper
   n'écrit **rien** sur stdout (seul le protocole JSON-RPC y circule). Rediriger les logs applicatifs vers stderr.

## 6. Prévention

- Interdit : `console.log`, `console.info`, `process.stdout.write` dans `src/**` (revue de code + audit).
- Tout nouvel outil est déclaré **dans le tableau `definitions`** passé à `installTools()`, jamais par un appel
  `server.registerTool()` direct.
- Un nom d'outil est unique (`assertUniqueToolNames`) ; les tests E2E vérifient `server_diagnostics`.

---

## Annexe A — Câblage exact à appliquer dans `src/mcp/server.ts`

> Cette annexe est la spécification de référence pour l'intégration (BUG-05). Les modifications de schémas
> (`coerceNumberInput`) réalisées en parallèle sont à **préserver § par §** ; les entrées `definitions`
> doivent conserver le corps de handler existant, à l'identique.

### A.1 Import et constantes

```ts
import { installTools, assertUniqueToolNames, type ToolDefinition } from './tool-registry.js';

const MCP_VERSION = '0.2.1';
const MCP_NAME = 'cutdock';

/** Outils attendus par le registre (contrôle de non-régression BUG-05). */
const EXPECTED_TOOL_NAMES = [
  'get_project_state', 'set_project_settings', 'undo_redo', 'server_diagnostics',
  'get_sourcing_capabilities', 'search_stock_media', 'preview_stock_thumbnail', 'import_stock_media',
  'scan_local_media', 'search_local_media', 'import_media', 'remove_media', 'add_track', 'patch_track',
  'add_clip', 'add_text_clip', 'move_clip', 'trim_clip', 'split_clip', 'duplicate_clip', 'delete_clip',
  'set_clip_transform', 'set_clip_filters', 'set_voice_fx', 'set_clip_text',
  'get_audio_ai_capabilities', 'detect_silences', 'auto_cut_silences', 'generate_voiceover',
  'auto_subtitle', 'import_subtitles', 'export_subtitles', 'generate_narration', 'audio_levels',
  'render_preview_frame', 'export_video', 'save_load_project', 'karaoke_prepare', 'karaoke_status',
] as const;
```

### A.2 Signature et squelette de `createMcpServer()` (exportée)

```ts
export function createMcpServer(): McpServer {
  const server = new McpServer({ name: MCP_NAME, version: MCP_VERSION });

  // ── Ressources (inchangées : 3 registerResource) ─────────────────────
  server.registerResource('timeline', 'cutdock://timeline', { /* … */ }, async (uri) => ({ /* … */ }));
  server.registerResource('library', 'cutdock://library', { /* … */ }, async (uri) => ({ /* … */ }));
  server.registerResource('presets', 'cutdock://presets', { /* … */ }, async (uri) => ({ /* … */ }));

  // ── Définitions d'outils (ex-`server.registerTool(...)` convertis) ───
  const toolDefinitions: ToolDefinition[] = [
    // { name: 'add_clip', config: { title, description, inputSchema, annotations }, handler: async (args) => { … } },
    // … 38 outils convertis + server_diagnostics
  ];

  // ── Enregistrement tolérant aux pannes isolées ───────────────────────
  const names = toolDefinitions.map((d) => d.name);
  try {
    assertUniqueToolNames(names);
  } catch (err) {
    console.error(`[CutDock MCP] Anomalie du registre d'outils : ${err instanceof Error ? err.message : String(err)}`);
  }
  const installed = installTools(server, toolDefinitions);
  console.error(`[CutDock MCP] Serveur stdio démarré. ${installed.registered.length} outils enregistrés.`);

  return server;
}
```

### A.3 Outil de diagnostic (à inclure dans `toolDefinitions`)

```ts
{
  name: 'server_diagnostics',
  config: {
    title: 'Diagnostic du serveur MCP',
    description:
      'Retourne la version du serveur, le nombre et la liste des outils enregistrés, les outils attendus manquants, la présence de FFmpeg et un horodatage. Lecture seule.',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
  },
  handler: () => buildDiagnosticsPayload(),   // ferme sur `installed` (voir A.5)
},
```

### A.5 Constantes, référence stable et payload de diagnostic

`server_diagnostics` doit refléter **les noms réellement enregistrés**. `createMcpServer()` étant appelée
plusieurs fois par `serveStdio` (instance « probe » + instance de connexion), le payload est construit à partir
d'une **référence volatile de module**, mise à jour à chaque construction :

```ts
/** Dernier résultat d'installation (alimente server_diagnostics). */
let lastInstallReport: { registered: string[]; failed: { name: string; error: string }[] } = {
  registered: [],
  failed: [],
};

/** Construit le payload de diagnostic (aucune I/O hors checkFfmpeg). */
async function buildDiagnosticsPayload() {
  const names = lastInstallReport.registered;
  const missingExpected = EXPECTED_TOOL_NAMES.filter((n) => !names.includes(n));
  const ff = await checkFfmpeg();
  return okJson({
    server: { name: MCP_NAME, version: MCP_VERSION },
    tools: {
      count: names.length,
      names,
      missingExpected,
      failed: lastInstallReport.failed,   // [{ name, error }] — échecs isolés
    },
    ffmpeg: ff,
    stdoutPolicy: 'stderr-only',
    timestamp: new Date().toISOString(),
  });
}
```

Et dans `createMcpServer()` (étape A.2) :

```ts
const installed = installTools(server, toolDefinitions);
lastInstallReport = { registered: installed.registered, failed: installed.failed };
```

Le handler de l'outil devient simplement `handler: () => buildDiagnosticsPayload(),`.

### A.4 `main()` — handlers d'erreur non fatals

```ts
async function main() {
  process.on('uncaughtException', (err) => {
    console.error('[CutDock MCP] Exception non gérée (serveur maintenu) :', err);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[CutDock MCP] Rejet non géré (serveur maintenu) :', reason);
  });

  bridge = await startBridgeServer({ store, workspaceDir, karaokeScripts: KARAOKE_SCRIPTS });
  serveStdio(() => createMcpServer(), {
    onerror: (err) => console.error('[CutDock MCP]', err),
  });
  console.error('[CutDock MCP] Serveur stdio démarré.');

  const shutdown = async () => {
    await bridge?.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
```

> **Règle** : ne jamais écrire sur stdout dans ces handlers. Le `process.exit(1)` du `.catch()` de `main()` est
> conservé uniquement pour un échec **au démarrage** (bridge indisponible), jamais pour une erreur en session.
