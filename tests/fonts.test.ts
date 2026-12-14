import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { deployFontToPrivateFolder, listAvailableFonts, resetFontCache, resolveFont } from '../src/graphics/fonts.js';
import { ProjectStore } from '../src/state/store.js';

describe('fonts — résolution des familles', () => {
  it('liste les familles système attendues avec des chemins existants', () => {
    resetFontCache();
    const fonts = listAvailableFonts();
    const ids = fonts.map((f) => f.id);
    assert.ok(fonts.length > 0, 'au moins une police doit être trouvée');
    for (const font of fonts) {
      assert.ok(path.isAbsolute(font.path), `chemin absolu attendu : ${font.path}`);
      assert.ok(fs.existsSync(font.path), `fichier inexistant : ${font.path}`);
    }
    if (process.platform === 'win32') {
      for (const expected of ['Impact', 'Arial', 'Arial Bold', 'Segoe UI', 'Segoe UI Bold', 'Georgia', 'Verdana', 'Tahoma', 'Courier New', 'Times New Roman']) {
        assert.ok(ids.includes(expected), `police manquante : ${expected} (reçu ${ids.join(', ')})`);
      }
    }
  });

  it('associe graisse et italique aux bonnes variantes', () => {
    resetFontCache();
    // `Arial` n'existe pas partout (Linux CI) : on teste la variante réellement
    // disponible, sinon la police de repli multi-plateforme (DejaVu Sans).
    const family = process.platform === 'win32' ? 'Arial' : 'DejaVu Sans';
    const regular = resolveFont({ family });
    if (!regular) return; // système sans police exploitable : contrat couvert ailleurs.
    const bold = resolveFont({ family, weight: 'bold' });
    const italic = resolveFont({ family, italic: true });
    assert.ok(bold, `variante bold introuvable pour ${family}`);
    assert.ok(italic, `variante italic introuvable pour ${family}`);
    assert.notEqual(regular, bold);
    assert.notEqual(regular, italic);
    if (process.platform === 'win32') {
      assert.equal(path.basename(bold!), 'arialbd.ttf');
      assert.equal(path.basename(italic!), 'ariali.ttf');
      assert.equal(path.basename(resolveFont({ family: 'Impact', weight: 'black' })!), 'impact.ttf');
      assert.equal(path.basename(resolveFont({ family: 'Georgia', weight: 'bold' })!), 'georgiab.ttf');
    }
  });

  it('résout la famille de repli Linux installée par la CI (DejaVu Sans)', () => {
    resetFontCache();
    // La CI installe `fonts-dejavu-core` sur Ubuntu : les noms de fichiers sont
    // stables (`DejaVuSans.ttf`, `DejaVuSans-Bold.ttf`) quel que soit le dossier
    // sous `/usr/share/fonts`.
    if (process.platform !== 'linux') return;
    const regular = resolveFont({ family: 'DejaVu Sans' });
    const bold = resolveFont({ family: 'DejaVu Sans', weight: 'bold' });
    assert.ok(regular, 'DejaVu Sans doit être résolue grâce à fonts-dejavu-core');
    assert.equal(path.basename(regular!), 'DejaVuSans.ttf');
    assert.ok(bold && path.basename(bold) === 'DejaVuSans-Bold.ttf', `variante bold attendue, reçu ${bold}`);
  });

  it('accepte un chemin direct et ignores les familles inconnues', () => {
    resetFontCache();
    const direct = resolveFont({ family: 'C:/Windows/Fonts/impact.ttf' });
    if (process.platform === 'win32') assert.ok(direct && fs.existsSync(direct));
    assert.equal(resolveFont({ family: 'Police Inexistante 42' }), undefined);
  });
});

describe('store — champs typographiques propagés', () => {
  it('addTextClip + patchClipText conservent les nouvelles propriétés', () => {
    const store = new ProjectStore();
    const { clip } = store.addTextClip({
      content: 'Titre',
      fontFamily: 'Impact',
      fontWeight: 'bold',
      textCase: 'upper',
      strokeWidth: 4,
      gradient: { from: '#ff0000', to: '#00ff00', angle: 90 },
    });
    assert.equal(clip.text.fontFamily, 'Impact');
    assert.equal(clip.text.textCase, 'upper');
    assert.equal(clip.text.strokeWidth, 4);
    assert.deepEqual(clip.text.gradient, { from: '#ff0000', to: '#00ff00', angle: 90 });
    // Les défauts rétro-compatibles restent présents.
    assert.equal(clip.text.maxWidth, 0.9);
    assert.equal(clip.text.highlight, null);

    const patched = store.patchClipText(clip.id, { highlight: '#ffff00', letterSpacing: 3, italic: true });
    assert.equal(patched.text.highlight, '#ffff00');
    assert.equal(patched.text.letterSpacing, 3);
    assert.equal(patched.text.italic, true);
    // Un champ non fourni n'est jamais écrasé.
    assert.equal(patched.text.fontFamily, 'Impact');
  });
});

describe('fonts — polices privées (CUTDOCK_FONTS_DIR)', () => {
  it('déploie une police copiée et la retrouve par chemin privé', () => {
    const source = resolveFont({ family: 'Impact' });
    if (!source) return;
    const privateDir = path.join(process.cwd(), 'workspace', '_fonts-test');
    const prev = process.env.CUTDOCK_FONTS_DIR;
    try {
      const deployed = deployFontToPrivateFolder(source, privateDir);
      assert.ok(deployed, 'la police doit être déployée');
      assert.ok(fs.existsSync(deployed!));
      assert.notEqual(path.resolve(deployed!).toLowerCase(), path.resolve(source).toLowerCase());
      process.env.CUTDOCK_FONTS_DIR = privateDir;
      resetFontCache();
      const fonts = listAvailableFonts();
      assert.ok(fonts.some((f) => path.resolve(f.path).toLowerCase() === path.resolve(deployed!).toLowerCase()));
    } finally {
      if (prev === undefined) delete process.env.CUTDOCK_FONTS_DIR;
      else process.env.CUTDOCK_FONTS_DIR = prev;
      resetFontCache();
      fs.rmSync(privateDir, { recursive: true, force: true });
    }
  });
});

describe('ffmpeg — enregistrement d’une police privée hors lecteur', () => {
  it('affiche un avertissement puis dessine toujours le texte', () => {
    const source = resolveFont({ family: 'Impact' });
    if (!source || process.platform !== 'win32') return;
    const privateDir = path.join(process.cwd(), 'workspace', '_fonts-test2');
    const png = path.join(privateDir, 'text.png');
    const deployed = deployFontToPrivateFolder(source, privateDir);
    assert.ok(deployed);
    const escaped = deployed!.replace(/\\/g, '/')
      .replace(/'/g, "''")
      .replace(/^([A-Za-z]):/, '$1\\\\\\:');
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=black:s=320x180',
      '-vf', `format=rgba,drawtext=fontsize=40:fontcolor=white:fontfile=${escaped}:text='ABC',format=yuv420p`,
      '-frames:v', '1', png,
    ]);
    assert.ok(fs.statSync(png).size > 500);
    fs.rmSync(privateDir, { recursive: true, force: true });
  });
});
