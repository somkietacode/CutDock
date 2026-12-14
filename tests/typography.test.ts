import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { applyTextCase, drawtextOptionsFor, wrapTextLines } from '../src/graphics/typography.js';
import { DEFAULT_TEXT } from '../src/schema/timeline.js';

describe('typographie — applyTextCase', () => {
  it('respecte none / upper / lower et les accents', () => {
    assert.equal(applyTextCase('Déjà Vu', 'none'), 'Déjà Vu');
    assert.equal(applyTextCase('bientôt', 'upper'), 'BIENTÔT');
    assert.equal(applyTextCase('BIENTÔT', 'lower'), 'bientôt');
  });

  it('met une majuscule par mot en title case (petits mots en minuscules)', () => {
    assert.equal(applyTextCase('le retour à la ligne de l’été', 'title'), 'Le Retour à la Ligne de l’Été');
    assert.equal(applyTextCase('école primaire', 'title'), 'École Primaire');
  });
});

describe('typographie — wrapTextLines', () => {
  it('ne dépasse jamais la largeur maximale et ne casse pas les mots', () => {
    const lines = wrapTextLines('le retour à la ligne automatique', { fontSizePx: 40, maxWidthPx: 400, letterSpacing: 0 });
    assert.ok(lines.length > 1);
    for (const line of lines) {
      assert.ok(line.length > 0, 'ligne vide inattendue');
      assert.ok([...line].length * 0.55 * 40 <= 400 + 0.001, `ligne trop large : "${line}"`);
    }
    assert.deepEqual(lines.join(' ').split(/\s+/), ['le', 'retour', 'à', 'la', 'ligne', 'automatique']);
  });

  it('coupe un mot isolé plus large que la zone', () => {
    const lines = wrapTextLines('abcdefghij', { fontSizePx: 40, maxWidthPx: 100 });
    assert.ok(lines.length > 1);
    assert.equal(lines.join(''), 'abcdefghij');
  });
});

describe('typographie — drawtextOptionsFor', () => {
  it('est rétro-compatible avec un TextConfig historique', () => {
    const legacy = { content: 'Test', size: 40, color: '#ff0000', pos: 'center' as const, bg: 'transparent' };
    const out = drawtextOptionsFor({ ...DEFAULT_TEXT, ...legacy }, { canvasW: 640, canvasH: 360 });
    assert.equal(out.text, 'Test');
    assert.equal(out.fontcolor, '#ff0000');
    assert.equal(out.borderw, 0);
    assert.equal(out.shadowy, 0);
    assert.equal(out.text_align, 'center');
    assert.ok(Number.isFinite(out.line_spacing));
  });

  it('reste fini (aucun NaN) sur un config partiel sans lignes construites par Zod', () => {
    const partial = { content: 'X', size: 40, color: '#fff', pos: 'top' as const, bg: 'transparent' } as never;
    const out = drawtextOptionsFor(partial, { canvasW: 640, canvasH: 360 });
    for (const value of [out.fontsize, out.borderw, out.shadowy, out.line_spacing]) {
      assert.ok(Number.isFinite(value), 'les options numériques doivent être finies');
    }
    assert.equal(out.text_align, 'center');
  });

  it('applique casse, contour, interligne et dégradé (teinte moyenne)', () => {
    const out = drawtextOptionsFor(
      {
        ...DEFAULT_TEXT,
        content: 'impact',
        size: 80,
        color: '#0000ff',
        textCase: 'upper',
        strokeWidth: 6,
        strokeColor: '#000000',
        lineHeight: 1.5,
        gradient: { from: '#ff0000', to: '#00ffff', angle: 90 },
      },
      { canvasW: 1280, canvasH: 720 },
    );
    assert.equal(out.text, 'IMPACT');
    assert.equal(out.fontsize, 80);
    assert.equal(out.borderw, 6);
    assert.equal(out.line_spacing, 40);
    assert.equal(out.fontcolor, '#808080');
  });
});
