import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  KARAOKE_DRIFT_THRESHOLD,
  applyRecordedSegment,
  buildKaraokeScript,
  markSegmentRecording,
  splitSentences,
  summary,
  type KaraokeScript,
} from '../src/audio/karaoke.js';
import type { EnergySegment } from '../src/audio/levels.js';

/** Segments de parole simulés (pas de dépendance FFmpeg). */
const FAKE_SPEECH: EnergySegment[] = [
  { start: 0, end: 2, duration: 2, rmsDb: -20 },
  { start: 3, end: 5.5, duration: 2.5, rmsDb: -22 },
];

const segmenter = async (): Promise<EnergySegment[]> => FAKE_SPEECH;

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

async function buildTextScript(text: string, duration = 12): Promise<KaraokeScript> {
  return buildKaraokeScript({ source: { kind: 'text', text, targetDurationSec: duration } });
}

describe('splitSentences', () => {
  it('découpe sur ponctuation forte et normalise les espaces', () => {
    const phrases = splitSentences('  Bonjour   le monde.  Il fait  beau !  On commence?  ');
    assert.deepEqual(phrases, ['Bonjour le monde.', 'Il fait beau !', 'On commence?']);
  });
});

describe('buildKaraokeScript — source text', () => {
  it('découpe un texte multi-phrases en segments ordonnés', async () => {
    const script = await buildTextScript('Première phrase. Deuxième phrase ! Troisième phrase ?', 12);
    assert.equal(script.segments.length, 3);
    assert.deepEqual(
      script.segments.map((s) => s.text),
      ['Première phrase.', 'Deuxième phrase !', 'Troisième phrase ?'],
    );
    assert.deepEqual(script.segments.map((s) => s.order), [0, 1, 2]);
    assert.equal(script.segments.length === new Set(script.segments.map((s) => s.text)).size, true);
  });

  it('génère des ids uniques et stables', async () => {
    const script = await buildTextScript('Un. Deux. Trois. Quatre.', 10);
    const ids = script.segments.map((s) => s.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual(ids, ['seg-1', 'seg-2', 'seg-3', 'seg-4']);
    assert.ok(script.id.startsWith('ks-'));
  });

  it('répartit la durée au prorata des caractères, continuité sans trou', async () => {
    // 3 phrases de tailles très différentes.
    const text = 'Aa. ' + 'B'.repeat(60) + '. C.';
    const script = await buildTextScript(text, 30);
    assert.equal(script.segments.length, 3);

    let expectedCursor = 0;
    for (const seg of script.segments) {
      assert.equal(round(seg.start), round(expectedCursor));
      assert.equal(round(seg.duration), round(seg.end - seg.start));
      assert.ok(seg.duration > 0);
      expectedCursor = seg.end;
    }
    // Dernière fin = durée cible ; la plus longue phrase doit dominer.
    assert.equal(round(script.totalDurationSec), 30);
    assert.equal(round(script.segments[2].end), 30);
    assert.ok(script.segments[1].duration > script.segments[0].duration);
    assert.ok(script.segments[1].duration > script.segments[2].duration);
  });

  it('respecte l’ordre stable et un statut initial pending', async () => {
    const script = await buildTextScript('Alpha bêta. Gamma delta. Epsilon zêta.', 9);
    assert.equal(script.segments.every((s) => s.status === 'pending'), true);
    for (let i = 1; i < script.segments.length; i += 1) {
      assert.ok(script.segments[i].start >= script.segments[i - 1].end - 0.001);
    }
  });

  it('rejette une entrée invalide (durée, texte vide)', async () => {
    await assert.rejects(
      buildKaraokeScript({ source: { kind: 'text', text: 'Salut.', targetDurationSec: 0 } }),
      /targetDurationSec/,
    );
    await assert.rejects(
      buildKaraokeScript({ source: { kind: 'text', text: 'Salut.', targetDurationSec: Number.NaN } }),
      /targetDurationSec/,
    );
    await assert.rejects(
      buildKaraokeScript({ source: { kind: 'text', text: '   ', targetDurationSec: 5 } }),
      /texte source est vide/,
    );
    await assert.rejects(
      buildKaraokeScript({ source: { kind: 'nope' } as never }),
      /non supportée/,
    );
  });
});

describe('buildKaraokeScript — source reference', () => {
  it('découpe la référence par énergie et produit des libellés Phrase N sans texte', async () => {
    const script = await buildKaraokeScript({
      source: { kind: 'reference', clipId: 'clip-voice' },
      segmenter,
    });
    assert.equal(script.segments.length, 2);
    assert.deepEqual(script.segments.map((s) => s.text), ['Phrase 1', 'Phrase 2']);
    assert.deepEqual(
      script.segments.map((s) => [s.start, s.end, s.duration]),
      [
        [0, 2, 2],
        [3, 5.5, 2.5],
      ],
    );
    assert.equal(script.totalDurationSec, 5.5);
    assert.equal(script.segments.every((s) => s.status === 'pending'), true);
    assert.equal(script.id.length > 0, true);
  });

  it('répartit le texte fourni sur la parole détectée et remplit subtitle', async () => {
    const text = 'Voici un texte de référence assez long pour être découpé en morceaux utiles.';
    const script = await buildKaraokeScript({
      source: { kind: 'reference', clipId: 'clip-voice', text },
      segmenter,
      maxCharsPerLine: 24,
      maxLinesPerSegment: 1,
    });
    assert.ok(script.segments.length >= 2);
    assert.equal(script.segments[0].start, 0);
    assert.equal(script.segments[script.segments.length - 1].end, 5.5);
    assert.equal(script.segments.every((s) => s.subtitle !== undefined), true);
    const joined = script.segments.map((s) => s.text).join(' ');
    for (const word of ['Voici', 'texte', 'référence']) {
      assert.ok(joined.includes(word));
    }
  });

  it('échoue proprement si aucune parole n’est détectée', async () => {
    await assert.rejects(
      buildKaraokeScript({
        source: { kind: 'reference', clipId: 'clip-silent' },
        segmenter: async () => [],
      }),
      /Aucun segment de parole/,
    );
  });
});

describe('applyRecordedSegment & summary', () => {
  it('marque le segment enregistré et calcule la dérive sans réordonner', async () => {
    const script = await buildTextScript('Un. Deux. Trois.', 9);
    const target = script.segments[1];
    const next = applyRecordedSegment(script, target.id, round(target.duration * 1.05));

    assert.deepEqual(next.segments.map((s) => s.id), ['seg-1', 'seg-2', 'seg-3']);
    assert.equal(next.segments[1].status, 'recorded');
    assert.equal(next.segments[1].recordedDurationSec, round(target.duration * 1.05));
    assert.equal(next.segments[1].driftFlagged, false);
    assert.equal(next.segments[0].status, 'pending');
    // Immuabilité : le script d'origine reste intact.
    assert.equal(script.segments[1].status, 'pending');
  });

  it('signale une dérive > 25 % et ignore les écarts mesurés sous le seuil', async () => {
    const script = await buildTextScript('Alpha. Bravo. Charlie.', 9);
    const target = script.segments[0];
    const drifting = applyRecordedSegment(script, target.id, round(target.duration * 2));
    assert.equal(drifting.segments[0].driftFlagged, true);
    assert.ok(drifting.segments[0].driftSec! > target.duration * KARAOKE_DRIFT_THRESHOLD - 0.01);

    const tiny = applyRecordedSegment(script, target.id, round(target.duration * 1.2));
    assert.equal(tiny.segments[0].driftFlagged, false);

    // Prise plus courte que prévu : dérive négative signalée.
    const short = applyRecordedSegment(script, target.id, round(target.duration * 0.5));
    assert.equal(short.segments[0].driftFlagged, true);
    assert.ok(short.segments[0].driftSec! < 0);
  });

  it('calcule un résumé cohérent (vide puis partiel)', async () => {
    const script = await buildTextScript('Un. Deux. Trois. Quatre.', 8);
    assert.deepEqual(summary(script), { total: 4, recorded: 0, remaining: 4, driftMs: 0, progressPct: 0 });

    const after = applyRecordedSegment(
      applyRecordedSegment(script, 'seg-1', script.segments[0].duration),
      'seg-2',
      script.segments[1].duration + 0.5,
    );
    const s = summary(after);
    assert.equal(s.total, 4);
    assert.equal(s.recorded, 2);
    assert.equal(s.remaining, 2);
    assert.equal(s.progressPct, 50);
    assert.equal(s.driftMs, 500);
  });

  it('résumé d’un script vide et erreurs de segment', async () => {
    const empty: KaraokeScript = {
      id: 'ks-empty',
      source: { kind: 'text', text: 'x', targetDurationSec: 1 },
      segments: [],
      totalDurationSec: 0,
    };
    assert.deepEqual(summary(empty), { total: 0, recorded: 0, remaining: 0, driftMs: 0, progressPct: 0 });

    assert.throws(() => applyRecordedSegment(empty, 'seg-1', 1), /Segment introuvable/);
    const script = await buildTextScript('Un.', 3);
    assert.throws(() => applyRecordedSegment(script, 'seg-1', 0), /recordedDurationSec/);
    assert.throws(() => applyRecordedSegment(script, '', 1), /segmentId/);
  });

  it('marque un segment en cours sans écraser un segment déjà enregistré', async () => {
    const script = await buildTextScript('Un. Deux.', 6);
    const recorded = applyRecordedSegment(script, 'seg-1', script.segments[0].duration);
    const resumed = markSegmentRecording(recorded, 'seg-1');
    assert.equal(resumed.segments[0].status, 'recorded');

    const next = markSegmentRecording(script, 'seg-2');
    assert.equal(next.segments[1].status, 'recording');
    assert.equal(summary(next).recorded, 0);
  });
});
