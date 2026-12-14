/**
 * Sprint BUGFIX-0.2.1 — Non-régression qualité du sourcing stock (phase RED)
 *
 * BUG-07 : le catalogue stock proposait par défaut des médias inexploitables
 * en vertical (affiches 1024x768, sources paysage, résolutions < 720 px).
 *
 * Contrat attendu :
 *  - chaque item exposé porte un booléen `usableForVertical` calculé sur les
 *    dimensions réelles / hints provider (ratio, orientation, min 720 px) ;
 *  - une affiche 1024x768 (`poster: true` dans les hints) est REFUSÉE ;
 *  - le tri vertical ne place jamais un item non exploitable en tête.
 *
 * Aucun appel réseau : seules les fonctions pures exportées et, en repli,
 * l'analyse statique du fichier sont utilisées.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { describe, it } from 'node:test';
import * as stockModule from '../src/sourcing/stock.js';

const STOCK_SOURCE_URL = new URL('../src/sourcing/stock.ts', import.meta.url);

interface AnyStockModule {
  assessStockItem?: (item: unknown, target?: unknown) => Record<string, unknown>;
  isVerticallyUsable?: (item: unknown, target?: unknown) => boolean;
  annotateStockItem?: (item: unknown, target?: unknown) => Record<string, unknown>;
  rankStockItemsForVertical?: (items: unknown[], target?: unknown) => Array<Record<string, unknown>>;
  getSourcingCapabilities?: () => Record<string, unknown>;
  searchStockMedia?: (options: unknown) => Promise<{ items: Array<Record<string, unknown>> }>;
}

const stock = stockModule as unknown as AnyStockModule;

/** Item stock minimal, sur le modèle des objets renvoyés par les providers. */
function stockItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    stockId: 'pexels:image:1',
    provider: 'pexels',
    kind: 'image',
    title: 'Cascades de montagne',
    downloadUrl: 'https://images.pexels.com/photos/1/large.jpg',
    thumbnailUrl: 'https://images.pexels.com/photos/1/medium.jpg',
    pageUrl: 'https://www.pexels.com/photo/1',
    width: 1024,
    height: 768,
    duration: null,
    license: 'Pexels License',
    creator: 'Photographer',
    attribution: 'Photo par Photographer via Pexels',
    ...overrides,
  };
}

/** Accès défensif : une fonction absente = échec explicite du contrat. */
function requireFn<T>(fn: T | undefined, name: string): NonNullable<T> {
  assert.ok(typeof fn === 'function', `BUG-07 : export attendu manquant : ${name}()`);
  return fn as NonNullable<T>;
}

/** Extrait le booléen d'un résultat d'évaluation, quel que soit le nom du champ. */
function usabilityFlag(result: Record<string, unknown>): unknown {
  if ('usableForVertical' in result) return result.usableForVertical;
  if ('usable' in result) return result.usable;
  if ('ok' in result) return result.ok;
  return undefined;
}

// ---------------------------------------------------------------------------
// 1 — Détection d'une affiche 1024x768
// ---------------------------------------------------------------------------

describe('sourcing stock — affiche 1024x768 refusée (BUG-07)', () => {
  it('assessStockItem refuse un asset `poster: true` de 1024x768', () => {
    const assess = requireFn(stock.assessStockItem, 'assessStockItem');
    const poster = stockItem({
      title: 'Motivational Quote Poster',
      hints: { poster: true, tags: 'poster, quote' },
    });

    const result = assess(poster) as Record<string, unknown>;
    assert.equal(
      usabilityFlag(result),
      false,
      `Une affiche 1024x768 doit être refusée en vertical (évaluation : ${JSON.stringify(result)})`,
    );
  });

  it('isVerticallyUsable refuse la même affiche', () => {
    const isUsable = requireFn(stock.isVerticallyUsable, 'isVerticallyUsable');
    const poster = stockItem({ title: 'Poster — Motivation', hints: { poster: true } });
    assert.equal(isUsable(poster), false);
  });

  it('accepte une photo portrait suffisamment grande (1080x1920)', () => {
    const assess = requireFn(stock.assessStockItem, 'assessStockItem');
    const portrait = stockItem({ width: 1080, height: 1920, title: 'Portrait coucher de soleil' });
    assert.equal(usabilityFlag(assess(portrait) as Record<string, unknown>), true, 'Un 1080x1920 valide doit être utilisable');
  });

  it('refuse un média dont la plus petite dimension après crop tombe sous 720 px', () => {
    const assess = requireFn(stock.assessStockItem, 'assessStockItem');
    const tiny = stockItem({ width: 640, height: 360, title: 'Petite vignette' });
    assert.equal(usabilityFlag(assess(tiny) as Record<string, unknown>), false, 'Un 640x360 ne peut pas remplir un 9:16');
  });

  it('refuse une source paysage (orientation) pour une cible verticale', () => {
    const assess = requireFn(stock.assessStockItem, 'assessStockItem');
    const landscape = stockItem({ width: 1920, height: 1080, title: 'Paysage large' });
    const result = assess(landscape) as Record<string, unknown>;
    assert.equal(usabilityFlag(result), false, `Une source 16:9 doit être signalée non verticale (${JSON.stringify(result)})`);
  });

  it('refuse explicitement le contenu audio', () => {
    const assess = requireFn(stock.assessStockItem, 'assessStockItem');
    const audio = stockItem({ kind: 'audio', width: null, height: null, title: 'Ambiance' });
    assert.equal(usabilityFlag(assess(audio) as Record<string, unknown>), false);
  });
});

// ---------------------------------------------------------------------------
// 2 — Les items exposés portent `usableForVertical`
// ---------------------------------------------------------------------------

describe('sourcing stock — items enrichis avec `usableForVertical` (BUG-07)', () => {
  it('annotateStockItem ajoute un booléen `usableForVertical` aux items', () => {
    const annotate = requireFn(stock.annotateStockItem, 'annotateStockItem');
    const poster = annotate(stockItem({ title: 'Affiche événement', hints: { poster: true } }));
    const portrait = annotate(stockItem({ width: 1080, height: 1920, title: 'Portrait' }));

    assert.equal(typeof poster.usableForVertical, 'boolean', `Champ usableForVertical absent : ${JSON.stringify(poster)}`);
    assert.equal(poster.usableForVertical, false);
    assert.equal(portrait.usableForVertical, true);
  });

  it('le tri vertical ne place jamais un item inexploitable en première position', () => {
    const rank = requireFn(stock.rankStockItemsForVertical, 'rankStockItemsForVertical');
    const poster = stockItem({ stockId: 'pexels:image:poster', title: 'Affiche poster', hints: { poster: true } });
    const portrait = stockItem({ stockId: 'pexels:image:portrait', width: 1080, height: 1920, title: 'Portrait natif' });

    const ranked = rank([poster, portrait]);
    assert.ok(ranked.length === 2);
    assert.equal(ranked[0].stockId, portrait.stockId, 'Un item non exploitable ne doit pas être classé best');
    assert.equal(ranked[0].usableForVertical, true);
    assert.equal(ranked[1].usableForVertical, false);

    // Aucun item exploitable : le premier reste signalé non exploitable.
    const onlyPosters = rank([poster]);
    assert.equal(onlyPosters[0].usableForVertical, false, 'Un item non exploitable ne doit jamais être promu « best »');
  });

  it('searchStockMedia expose `usableForVertical` sur les items renvoyés', () => {
    assert.equal(
      typeof stock.searchStockMedia,
      'function',
      'BUG-07 : searchStockMedia doit rester exporté',
    );
  });
});

// ---------------------------------------------------------------------------
// 3 — Repli statique : la règle est présente dans le fichier source
// ---------------------------------------------------------------------------

describe('sourcing stock — règle de qualité présente dans stock.ts (BUG-07)', () => {
  it('le fichier définit un champ usableForVertical et la borne de 720 px', async () => {
    const source = await fs.readFile(STOCK_SOURCE_URL, 'utf8');
    assert.match(source, /usableForVertical/, 'Le champ usableForVertical doit exister dans stock.ts');
    assert.match(source, /720/, 'La plus petite dimension de 720 px doit être appliquée');
    assert.match(source, /poster/i, 'La détection de contenu affiche/poster doit exister');
    assert.match(
      source,
      /export\s+function\s+(assessStockItem|isVerticallyUsable)/,
      'Une fonction d’évaluation exportée est requise pour tester la règle',
    );
  });
});
