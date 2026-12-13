import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  cuesFromTextClips,
  formatTimestamp,
  parseSrt,
  parseVtt,
  splitCue,
  toSrt,
  toVtt,
  wrapText,
} from '../src/engine/subtitles.js';
import { renderSubtitleToFfmpegOptions } from '../src/graphics/subtitle-style.js';

describe('parseSrt', () => {
  it('parse un SRT nominal (BOM, CRLF, index)', () => {
    const srt = '\uFEFF1\r\n00:00:01,000 --> 00:00:03,500\r\nBonjour\r\n\r\n2\r\n00:00:04,250 --> 00:00:06,000\r\nDeuxième\r\nligne\r\n';
    const cues = parseSrt(srt);
    assert.equal(cues.length, 2);
    assert.deepEqual(cues[0], { index: 1, start: 1, end: 3.5, text: 'Bonjour' });
    assert.equal(cues[1].text, 'Deuxième ligne');
    assert.equal(cues[1].start, 4.25);
  });

  it('accepte l’index optionnel, les points et les balises', () => {
    const srt = '00:00:00.500 --> 00:00:01.250\n<i>Salut</i> <b>toi</b> &amp; <font color="#fff">eux</font>\n';
    const cues = parseSrt(srt);
    assert.equal(cues.length, 1);
    assert.equal(cues[0].index, undefined);
    assert.equal(cues[0].text, 'Salut toi & eux');
    assert.equal(cues[0].end, 1.25);
  });

  it('ignore les blocs invalides et trie chronologiquement', () => {
    const srt = 'garbage\n\n1\n00:00:05,000 --> 00:00:06,000\nB\n\n2\n00:00:01,000 --> 00:00:02,000\nA\n';
    const cues = parseSrt(srt);
    assert.deepEqual(cues.map((c) => c.text), ['A', 'B']);
  });

  it('renvoie [] sur une entrée vide ou blanche', () => {
    assert.deepEqual(parseSrt(''), []);
    assert.deepEqual(parseSrt('   \r\n\r\n '), []);
  });
});

describe('parseVtt', () => {
  it('ignore le header WEBVTT et les NOTE, gère mm:ss.mmm', () => {
    const vtt = 'WEBVTT\n\nNOTE ceci est un commentaire\nligne 2\n\n01:02.500 --> 01:04.000 align:start\nHé &lt;toi&gt;\n\nid-x\n00:00:00.000 --> 00:00:01.000\nSuite\n';
    const cues = parseVtt(vtt);
    assert.equal(cues.length, 2);
    const first = cues.find((c) => c.text === 'Hé <toi>');
    assert.ok(first);
    assert.equal(first.start, 62.5);
    assert.equal(first.end, 64);
    assert.equal(first.text, 'Hé <toi>');
    assert.equal(cues[0].text, 'Suite');
  });
});

describe('format / toSrt / toVtt', () => {
  it('formate les millisecondes sur 3 chiffres', () => {
    assert.equal(formatTimestamp(0, ','), '00:00:00,000');
    assert.equal(formatTimestamp(3661.04, '.'), '01:01:01.040');
    assert.equal(formatTimestamp(-1, ','), '00:00:00,000');
  });

  it('round-trip SRT', () => {
    const cues = [
      { start: 1, end: 3.5, text: 'Un' },
      { start: 4.25, end: 6, text: 'Deux\nlignes' },
    ];
    const srt = toSrt(cues);
    assert.ok(srt.startsWith('1\n00:00:01,000 --> 00:00:03,500\nUn'));
    const back = parseSrt(srt);
    assert.deepEqual(back.map((c) => c.text), ['Un', 'Deux lignes']);
    assert.equal(back[1].start, 4.25);
  });

  it('round-trip VTT avec header', () => {
    const vtt = toVtt([{ start: 0.5, end: 1.25, text: 'Hi' }]);
    assert.ok(vtt.startsWith('WEBVTT\n\n00:00:00.500 --> 00:00:01.250\nHi'));
    assert.deepEqual(parseVtt(vtt).map((c) => c.text), ['Hi']);
    assert.equal(toVtt([]), 'WEBVTT\n');
  });
});

describe('cuesFromTextClips', () => {
  const clip = (id: string, start: number, inT: number, out: number, content: string) => ({
    id,
    kind: 'text' as const,
    start,
    in: inT,
    out,
    text: { content, size: 52, color: '#ffffff', pos: 'bottom' as const, bg: 'transparent' },
  });

  it('extrait start / durOf / content des pistes text', () => {
    const tracks = [
      { type: 'text' as const, hidden: false, clips: [clip('b', 5, 0, 2, 'Deux'), clip('a', 1, 0, 1.5, ' Un ')] },
      { type: 'video' as const, hidden: false, clips: [] },
    ];
    const cues = cuesFromTextClips(tracks);
    assert.deepEqual(cues, [
      { start: 1, end: 2.5, text: 'Un' },
      { start: 5, end: 7, text: 'Deux' },
    ]);
  });

  it('ignore les pistes masquées et les textes vides', () => {
    const tracks = [
      { type: 'text' as const, hidden: true, clips: [clip('a', 0, 0, 1, 'Masqué')] },
      { type: 'text' as const, hidden: false, clips: [clip('b', 0, 0, 1, '   ')] },
    ];
    assert.deepEqual(cuesFromTextClips(tracks), []);
  });
});

describe('splitCue / wrapText', () => {
  it('privilégie la ponctuation puis l’espace', () => {
    assert.deepEqual(wrapText('Bonjour, comment allez-vous ?', 12), ['Bonjour,', 'comment', 'allez-vous ?']);
    assert.deepEqual(wrapText('aaaaaaaaaaaaaaa b', 5), ['aaaaa', 'aaaaa', 'aaaaa', 'b']);
  });

  it('découpe en cues séquentielles contiguës', () => {
    const long = 'Première phrase assez longue, deuxième phrase tout aussi longue, troisième phrase.';
    const parts = splitCue({ index: 7, start: 10, end: 16, text: long }, 24, 1);
    assert.ok(parts.length >= 2);
    assert.equal(parts[0].start, 10);
    assert.equal(parts.at(-1)?.end, 16);
    for (let i = 1; i < parts.length; i += 1) assert.equal(parts[i].start, parts[i - 1].end);
    assert.deepEqual(parts.map((p) => p.index), parts.map((_, i) => 7 + i));
    assert.equal(parts.map((p) => p.text).join(' '), long);
  });

  it('ne modifie pas une cue courte et renvoie [] si vide', () => {
    assert.deepEqual(splitCue({ start: 0, end: 1, text: 'Court' }, 20, 2), [
      { start: 0, end: 1, text: 'Court' },
    ]);
    assert.deepEqual(splitCue({ start: 0, end: 1, text: '  ' }, 20, 2), []);
  });
});

describe('renderSubtitleToFfmpegOptions', () => {
  it('produit les clés attendues sans box si bg transparent', () => {
    const opts = renderSubtitleToFfmpegOptions({ pos: 'bottom' });
    assert.deepEqual(Object.keys(opts), [
      'fontcolor',
      'borderw',
      'bordercolor',
      'box',
      'boxcolor',
      'boxborderw',
      'shadowx',
      'shadowy',
    ]);
    assert.equal(opts.fontcolor, '#ffffff');
    assert.equal(opts.box, 0);
    assert.equal(opts.boxborderw, 0);
    assert.ok(opts.shadowy >= 1);
  });

  it('active la box avec rgba et expose fontfile', () => {
    const opts = renderSubtitleToFfmpegOptions(
      { color: '#ffcc00', outlinePx: 3, outlineColor: '#000000', bg: '#101010', radiusPx: 8, fontSizePx: 40 },
      'C:/fonts/Inter.ttf',
    );
    assert.equal(opts.fontfile, 'C:/fonts/Inter.ttf');
    assert.equal(opts.fontcolor, '#ffcc00');
    assert.equal(opts.borderw, 3);
    assert.equal(opts.box, 1);
    assert.equal(opts.boxcolor, 'rgba(16,16,16,0.55)');
    assert.equal(opts.boxborderw, 16);
  });
});
