import * as THREE from 'three';

/**
 * Ultra-muted, neutral winter-gallery tones.
 * Designed to harmonize effortlessly with ANY set of family photos (bright outdoor,
 * warm indoor, snowy holiday) without ever competing or looking synthetic.
 */
export const CHAPTER_PALETTES = {
  winter: {
    edge: new THREE.Color('#090c11'),
    center: new THREE.Color('#131922'),
    fog: new THREE.Color('#0c1017'),
    snow: new THREE.Color('#dce6f2'),
  },
  spring: {
    edge: new THREE.Color('#0b0c11'),
    center: new THREE.Color('#161820'),
    fog: new THREE.Color('#0e1016'),
    snow: new THREE.Color('#e2e4ec'),
  },
  summer: {
    edge: new THREE.Color('#0c0c0f'),
    center: new THREE.Color('#191719'),
    fog: new THREE.Color('#101013'),
    snow: new THREE.Color('#ebe6df'),
  },
  autumn: {
    edge: new THREE.Color('#0c0b10'),
    center: new THREE.Color('#18151d'),
    fog: new THREE.Color('#100e15'),
    snow: new THREE.Color('#e6e1ea'),
  },
  finale: {
    edge: new THREE.Color('#090d10'),
    center: new THREE.Color('#131b1f'),
    fog: new THREE.Color('#0c1216'),
    snow: new THREE.Color('#ece9df'),
  },
};

export function createAtmosphereState() {
  const base = CHAPTER_PALETTES.winter;
  return {
    edge: base.edge.clone(),
    center: base.center.clone(),
    fog: base.fog.clone(),
    snow: base.snow.clone(),
    finaleIntensity: 0,
  };
}

export function sampleAtmosphere(sceneFloat, scenes, out) {
  if (!scenes.length) return out;
  const clamped = Math.max(0, Math.min(scenes.length - 1, sceneFloat));
  const i0 = Math.floor(clamped);
  const i1 = Math.min(scenes.length - 1, i0 + 1);
  const frac = clamped - i0;
  const t = frac * frac * (3 - 2 * frac);

  const p0 = CHAPTER_PALETTES[scenes[i0].chapterId] || CHAPTER_PALETTES.winter;
  const p1 = CHAPTER_PALETTES[scenes[i1].chapterId] || CHAPTER_PALETTES.winter;

  out.edge.copy(p0.edge).lerp(p1.edge, t);
  out.center.copy(p0.center).lerp(p1.center, t);
  out.fog.copy(p0.fog).lerp(p1.fog, t);
  out.snow.copy(p0.snow).lerp(p1.snow, t);

  const f0 = scenes[i0].isFinale ? 1 : 0;
  const f1 = scenes[i1].isFinale ? 1 : 0;
  out.finaleIntensity = f0 + (f1 - f0) * t;
  return out;
}
