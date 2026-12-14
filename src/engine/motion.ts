import { MotionConfig, MotionKind, clamp } from '../schema/timeline.js';

/**
 * Effets de mouvement (zoom, Ken Burns, pan, secousse, pulsation, rotation,
 * glissement) rendus par FFmpeg.
 *
 * Contraintes de génération :
 * - Toutes les expressions sont évaluées PAR IMAGE, donc `t` y est déjà la
 *   position temporelle locale (0 = 1re image de l'entrée).
 * - `zoompan` n'expose NI `t` NI `on` : sa progression est portée par `in`
 *   (index d'image d'entrée). `rotate` n'expose que `t`.
 * - Aucune virgule non échappée sinon la virgule est lue comme séparateur de
 *   filtres (`if(...)`, `min(...)` doivent s'écrire `if(a\,b\,c)`).
 * - Un `setpts=PTS-STARTPTS` ferme TOUTE chaîne qui rééchantillonne ou décale
 *   le temps (`zoompan` répète des images, `fps` recrée des timestamps) : sans
 *   lui, un PTS négatif ou dupliqué remonte jusqu'à l'`overlay`.
 */

export interface MotionContext {
  /** Largeur du cadre de sortie (pair). */
  W: number;
  /** Hauteur du cadre de sortie (pair). */
  H: number;
  fps: number;
  /** Durée utile du plan (s), base de la progression temporelle. */
  durationSec: number;
}

/**
 * Filtres de mouvement pour un clip visuel (vidéo/image), à chaîner APRÈS
 * `fps`+`scale` et AVANT les couleurs/`format=rgba`.
 *
 * Clips texte : non pris en charge (le mouvement d'un `drawtext` exigerait un
 * rendu intermédiaire) — `motion` y est ignoré, seul `add_text_clip` fixe sa
 * position. `none` renvoie `[]` (chaîne identique à l'historique).
 */
export function motionFilterChain(motion: MotionConfig | undefined, ctx: MotionContext): string[] {
  if (!motion || motion.kind === 'none') return [];
  const W = Math.max(2, Math.round(ctx.W / 2) * 2);
  const H = Math.max(2, Math.round(ctx.H / 2) * 2);
  const fps = Math.max(1, Math.round(ctx.fps));
  const dur = Math.max(0.05, ctx.durationSec);
  const k = motion.kind;
  const intensity = clamp(Number.isFinite(motion.intensity) ? motion.intensity : 1, 0.2, 3);

  // Bornes de zoom : zoom-in démarre à 1 et grossit, zoom-out l'inverse.
  const maxZoom = k === 'pan-left' || k === 'pan-right' ? 1.08 : clamp(1 + 0.25 * intensity, 1.05, 1.9);
  /** Nombre d'images du plan : base de progression de `zoompan` (qui n'expose pas `t`). */
  const frames = Math.max(1, Math.round(dur * fps));
  /** Progression temporelle basée sur `t` (`crop`, `pad`, `rotate`). */
  const p = `min(max(t/${dur.toFixed(3)}\\,0)\\,1)`;
  /** Idem via le compteur d'images : `zoompan` n'expose ni `t` ni `on`, mais `in`. */
  const zoomP = `min(max(in/${frames}\\,0)\\,1)`;

  const zoompan = (z: string, x: string, y: string): string =>
    `zoompan=z='${z}':x='${x}':y='${y}':d=1:s=${W}x${H}:fps=${fps}`;

  switch (k) {
    case 'zoom-in': {
      const z = `1+(${(maxZoom - 1).toFixed(3)})*${eased(zoomP, motion.ease)}`;
      return [zoompan(z, 'iw/2-(iw/zoom/2)', 'ih/2-(ih/zoom/2)'), 'setpts=PTS-STARTPTS'];
    }
    case 'zoom-out': {
      const z = `${maxZoom.toFixed(3)}-(${(maxZoom - 1).toFixed(3)})*${eased(zoomP, motion.ease)}`;
      return [zoompan(z, 'iw/2-(iw/zoom/2)', 'ih/2-(ih/zoom/2)'), 'setpts=PTS-STARTPTS'];
    }
    case 'ken-burns': {
      // Zoom avant + panoramique diagonal (haut-gauche → bas-droite).
      const z = `1+(${(maxZoom - 1).toFixed(3)})*${eased(zoomP, motion.ease)}`;
      return [
        zoompan(
          z,
          `(iw-iw/zoom)*${eased(zoomP, motion.ease)}`,
          `(ih-ih/zoom)*${eased(zoomP, motion.ease)}`,
        ),
        'setpts=PTS-STARTPTS',
      ];
    }
    case 'ken-burns-reverse': {
      // Zoom arrière + panoramique diagonal inversé (bas-droite → haut-gauche).
      const z = `${maxZoom.toFixed(3)}-(${(maxZoom - 1).toFixed(3)})*${eased(zoomP, motion.ease)}`;
      return [
        zoompan(
          z,
          `(iw-iw/zoom)*(1-${eased(zoomP, motion.ease)})`,
          `(ih-ih/zoom)*(1-${eased(zoomP, motion.ease)})`,
        ),
        'setpts=PTS-STARTPTS',
      ];
    }
    case 'pan-left':
    case 'pan-right': {
      // Zoom fixe 1.08 (marge de recadrage) + déplacement horizontal.
      const shift = eased(zoomP, motion.ease);
      const xExpr = k === 'pan-right'
        ? `(iw-iw/zoom)*${shift}`
        : `(iw-iw/zoom)*(1-${shift})`;
      return [zoompan('1.08', xExpr, 'ih/2-(ih/zoom/2)'), 'setpts=PTS-STARTPTS'];
    }
    case 'shake': {
      // Amplitude en pixels du cadre final, forcément paire (yuv420p).
      const ampPx = Math.max(2, Math.round((H * 0.014 * intensity) / 2) * 2);
      const x = `max(0\\,min(iw-${W}\\,(iw-${W})/2+${ampPx}*sin(t*37)))`;
      const y = `max(0\\,min(ih-${H}\\,(ih-${H})/2+${ampPx}*sin(t*53)))`;
      // Source légèrement agrandie pour que le recadrage dynamique ne sorte jamais du cadre.
      return [
        `scale=${Math.round((W * 1.06) / 2) * 2}:${Math.round((H * 1.06) / 2) * 2}`,
        `crop=w=${W}:h=${H}:x='${x}':y='${y}'`,
      ];
    }
    case 'pulse': {
      // `zoompan` normalise l'échelle selon `zoom` (1.2 ≈ +20 %).
      const amp = (0.18 * intensity).toFixed(3);
      const z = `1+${amp}*(1-cos(2*PI*${zoomP}))/2`;
      return [zoompan(z, 'iw/2-(iw/zoom/2)', 'ih/2-(ih/zoom/2)'), 'setpts=PTS-STARTPTS'];
    }
    case 'rotate': {
      const deg = (6 * intensity).toFixed(2);
      // Cadre conservé (pas de `ow=rotw()` → aucun changement de taille/PTS) ;
      // les coins non couverts restent transparents grâce à `black@0`.
      return [`rotate='${deg}*${eased(p, motion.ease)}*PI/180':fillcolor=black@0`];
    }
    case 'slide-up': {
      const pct = (8 * intensity).toFixed(1);
      // `H` n'existe pas pour `crop` : on l'exprime via `ih` (hauteur du cadre).
      const shift = `(ih*${pct}/100)*(1-${eased(p, motion.ease)})`;
      return [`crop=w=${W}:h=${H}:x=0:y='${shift}'`, `pad=w=${W}:h=${H}:x=0:y=0:color=black@0`];
    }
    default:
      return [];
  }
}

/**
 * Courbe d'accélération appliquée à une progression `p` ∈ [0,1].
 * `linear` = identité, `in` = p², `out` = 1-(1-p)², `inout` = smoothstep.
 */
export function eased(p: string, ease: MotionConfig['ease']): string {
  switch (ease) {
    case 'in':
      return `(${p})*(${p})`;
    case 'out':
      return `(1-(1-${p})*(1-${p}))`;
    case 'inout':
      return `(3*${p}*${p}-2*${p}*${p}*${p})`;
    case 'linear':
    default:
      return p;
  }
}

const MOTION_LABELS: Record<MotionKind, string> = {
  none: 'aucun mouvement',
  'zoom-in': 'zoom avant',
  'zoom-out': 'zoom arrière',
  'ken-burns': 'Ken Burns (zoom + panoramique diagonal)',
  'ken-burns-reverse': 'Ken Burns inversé',
  'pan-left': 'panoramique vers la gauche',
  'pan-right': 'panoramique vers la droite',
  shake: 'secousse caméra',
  pulse: 'pulsation rythmique',
  rotate: 'rotation progressive',
  'slide-up': 'glissement vers le haut',
};

const EASE_LABELS: Record<MotionConfig['ease'], string> = {
  linear: 'linéaire',
  in: 'accélération',
  out: 'décélération',
  inout: 'accélération/décélération',
};

/** Description lisible (UI/LLM) du mouvement d'un clip. */
export function describeMotion(motion: MotionConfig | undefined): string {
  if (!motion || motion.kind === 'none') return 'Aucun mouvement';
  const intensity = Number.isFinite(motion.intensity) ? motion.intensity : 1;
  const strength = intensity < 0.85 ? 'léger' : intensity > 1.6 ? 'marqué' : 'moyen';
  return `${MOTION_LABELS[motion.kind] ?? motion.kind} — intensité ${intensity.toFixed(2)} (${strength}), ${EASE_LABELS[motion.ease] ?? motion.ease}`;
}
