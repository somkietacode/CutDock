/**
 * Registre d'outils MCP résilient (BUG-05).
 *
 * Constat : une exception levée pendant l'enregistrement d'un outil (nom
 * dupliqué, schéma zod invalide, import circulaire partiellement évalué)
 * interrompt toute la séquence d'enregistrement dans `createMcpServer()`.
 * Le serveur démarre alors sans outil (ou sans les outils suivants) ; côté
 * client, certains environnements réagissent à la perte du registre en
 * désactivant définitivement le serveur (« The server's configuration likely
 * restricts which tools are exposed »).
 *
 * Ce module isole chaque enregistrement : un outil défectueux est signalé sur
 * stderr, les autres sont conservés. Aucune écriture sur stdout n'est
 * effectuée ici (le stdio MCP y transporte le protocole JSON-RPC).
 */

/** Message préfixé, écrit uniquement sur stderr. */
export function logStderr(message: string): void {
  console.error(`[CutDock MCP] ${message}`);
}

/** Description d'un outil à installer : nom, options et handler. */
export interface ToolDefinition {
  name: string;
  /** Options transmises telles quelles à `server.registerTool` (title, description, inputSchema, annotations...). */
  config: ToolConfig;
  /** Handler d'exécution de l'outil. */
  handler: ToolHandler;
}

/**
 * Options d'enregistrement acceptées par `McpServer.registerTool`. Typées en
 * `Record` volontairement large : le helper reste découplé des génériques du
 * SDK et se contente de relayer la valeur.
 */
export type ToolConfig = Record<string, unknown>;

/** Handler d'outil : signature laissée au SDK (args typés côté appelant). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ToolHandler = (...args: any[]) => any;

/** Sous-ensemble de `McpServer` utilisé par le registre. */
export interface ToolHost {
  // Signature volontairement permissive : le SDK expose des génériques de
  // callback plus stricts, le registre ne fait que relayer.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registerTool: (...args: any[]) => unknown;
}

/** Résultat d'une installation d'outils. */
export interface InstallToolsResult {
  registered: string[];
  failed: { name: string; error: string }[];
}

/** Convertit une valeur inconnue en message lisible. */
function toMessage(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

/**
 * Vérifie l'unicité d'une liste de noms d'outils.
 * @throws Error listant les doublons détectés (liste vide ⇒ aucun throw).
 */
export function assertUniqueToolNames(names: readonly string[]): void {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) duplicates.add(name);
    else seen.add(name);
  }
  if (duplicates.size > 0) {
    throw new Error(`Noms d'outil MCP dupliqués : ${[...duplicates].sort().join(', ')}`);
  }
}

/**
 * Installe une liste d'outils sans jamais faire échouer l'ensemble :
 * - un nom dupliqué ou un enregistrement en erreur est journalisé sur stderr
 *   (`[CutDock MCP] outil X non enregistré: ...`) et ignoré ;
 * - les autres outils sont toujours enregistrés ;
 * - le nom est ajouté au journal des outils effectivement enregistrés
 *   uniquement en cas de succès (pas de doublon possible).
 */
export function installTools(host: ToolHost, definitions: readonly ToolDefinition[]): InstallToolsResult {
  const registered: string[] = [];
  const failed: { name: string; error: string }[] = [];
  const occupied = new Set<string>();

  for (const def of definitions) {
    const name = def?.name;
    if (typeof name !== 'string' || name.trim() === '') {
      const error = 'nom d’outil absent ou invalide';
      logStderr(`outil <inconnu> non enregistré: ${error}`);
      failed.push({ name: String(name), error });
      continue;
    }
    if (occupied.has(name)) {
      const error = 'nom d’outil déjà enregistré (doublon)';
      logStderr(`outil ${name} non enregistré: ${error}`);
      failed.push({ name, error });
      continue;
    }
    try {
      host.registerTool(name, def.config, def.handler);
      occupied.add(name);
      registered.push(name);
    } catch (err) {
      const error = toMessage(err);
      logStderr(`outil ${name} non enregistré: ${error}`);
      failed.push({ name, error });
    }
  }

  return { registered, failed };
}
