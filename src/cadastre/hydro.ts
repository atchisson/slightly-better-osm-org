import { isDegenerate, simplify } from '../geometry/clean';
import { pointInRing, ringArea } from '../geometry/union';
import { METRES_PAR_DEGRE_LAT } from '../geometry/edges';
import type { LonLat, Ring } from '../geometry/types';

/**
 * Piscines ajoutées au cadastre depuis le dernier export Etalab, lues sur l'IMAGE du
 * serveur de plan de la DGFiP.
 *
 * Le fond « Cadastre » d'iD les montre hachurées en bleu : elles vivent dans la couche
 * HYDRO, que le serveur refuse d'interroger point par point (GetFeatureInfo : 400) et ne
 * rend qu'en PNG, GIF ou JPEG. Rendue seule et transparente, cette couche est nette : un
 * trait fermé, un hachurage intérieur, rien d'autre. Le contour se lit donc dans l'image :
 * tout ce qu'on ne peut pas atteindre depuis le bord sans traverser un trait est une
 * forme ; on garde celle sous le curseur et on suit son bord.
 *
 * HYDRO porte aussi les mares et les cours d'eau : une forme coupée par le bord de
 * l'image ou de plus de SURFACE_MAX_PISCINE_M2 n'est pas retenue.
 */

/** Canal alpha d'une image, ligne par ligne. */
export interface ImageAlpha { largeur: number; hauteur: number; alpha: ArrayLike<number> }
/** `[lonMin, latMin, lonMax, latMax]`. */
export type Emprise = [number, number, number, number];

/** Demi-côté de l'image en degrés : ~22 m × ~16 m de part et d'autre, de quoi contenir 300 m². */
const DEMI_EMPRISE = 0.0002;
/** Côté de l'image en pixels : ~5,6 cm × ~3,9 cm le pixel à 45° N. */
const PIXELS = 800;
/** Au-delà, ce n'est plus une piscine privée : mare, bassin, cours d'eau. */
export const SURFACE_MAX_PISCINE_M2 = 300;
/** En deçà, un artefact de dessin (symbole, étiquette) plutôt qu'un bassin. */
const SURFACE_MIN_PISCINE_M2 = 2;
/** Opacité à partir de laquelle un pixel est un trait : écarte le halo de l'anticrénelage. */
const SEUIL_ALPHA = 64;
/** Tolérance de simplification, en pixels : l'escalier des pixels fait ±0,5 px. */
const TOLERANCE_PX = 1.5;

export function empriseHydro(pt: LonLat): Emprise {
  const [lon, lat] = pt;
  return [lon - DEMI_EMPRISE, lat - DEMI_EMPRISE, lon + DEMI_EMPRISE, lat + DEMI_EMPRISE];
}

export function urlImageHydro(insee: string, e: Emprise): string {
  const q = new URLSearchParams({
    SERVICE: 'WMS',
    VERSION: '1.3',
    REQUEST: 'GetMap',
    CRS: 'EPSG:4326',
    // WMS 1.3 en EPSG:4326 : axes dans l'ordre lat, lon.
    BBOX: [e[1], e[0], e[3], e[2]].join(','),
    WIDTH: String(PIXELS),
    HEIGHT: String(PIXELS),
    LAYERS: 'HYDRO',
    STYLES: '',
    FORMAT: 'image/png',
    TRANSPARENT: 'true',
  });
  return `https://www.cadastre.gouv.fr/scpc/${encodeURIComponent(insee)}.wms?${q}`;
}

/**
 * Rayon de la fermeture morphologique, en pixels. Le hachurage (lignes espacées de ~4 px
 * quelle que soit l'échelle, le serveur dessinant en pixels) découpe sinon l'intérieur en
 * bandes que le remplissage prendrait chacune pour une forme. Refermé, il devient un aplat ;
 * un bord droit ou convexe n'en bouge pas.
 */
const RAYON_FERMETURE = 3;

/** Maximum (ou minimum) glissant de rayon `r`, en ligne puis en colonne. */
function filtrer(m: Uint8Array, l: number, h: number, r: number, max: boolean): Uint8Array {
  const passe = (src: Uint8Array, n: number, pas: number, lignes: number, saut: number): Uint8Array => {
    const out = new Uint8Array(src.length);
    for (let k = 0; k < lignes; k++) {
      const base = k * saut;
      for (let i = 0; i < n; i++) {
        let v = max ? 0 : 1;
        for (let j = Math.max(0, i - r); j <= Math.min(n - 1, i + r); j++) {
          const s = src[base + j * pas]!;
          if (max ? s : !s) { v = max ? 1 : 0; break; }
        }
        out[base + i * pas] = v;
      }
    }
    return out;
  };
  return passe(passe(m, l, 1, h, l), h, l, l, 1);
}

/** Remplissage 4-connexe depuis `departs` sur les pixels où `passe` est vrai. */
function remplir(l: number, h: number, departs: number[], passe: (i: number) => boolean): Uint8Array {
  const vu = new Uint8Array(l * h);
  const pile: number[] = [];
  for (const d of departs) if (!vu[d] && passe(d)) { vu[d] = 1; pile.push(d); }
  while (pile.length) {
    const i = pile.pop()!;
    const x = i % l;
    const voisins = [x > 0 ? i - 1 : -1, x < l - 1 ? i + 1 : -1, i - l, i + l];
    for (const v of voisins) {
      if (v < 0 || v >= l * h || vu[v] || !passe(v)) continue;
      vu[v] = 1;
      pile.push(v);
    }
  }
  return vu;
}

/**
 * Bord extérieur de la région `r` (4-connexe, sans contact avec le bord de l'image), en
 * coins de pixels, sens horaire à l'écran. Chaque côté de pixel qui sépare la région du
 * dehors est une arête ; on les enchaîne en tournant à droite d'abord, ce qui garde la
 * région serrée à un pincement (deux pixels qui ne se touchent que par un coin).
 */
function bord(r: Uint8Array, l: number, h: number): [number, number][] {
  const dans = (x: number, y: number): boolean => x >= 0 && y >= 0 && x < l && y < h && r[y * l + x] === 1;
  const debut = r.indexOf(1);
  const x0 = debut % l, y0 = Math.floor(debut / l);
  // Arête sortant du coin (x, y) dans la direction (dx, dy), région à droite.
  const existe = (x: number, y: number, dx: number, dy: number): boolean => {
    if (dx === 1) return dans(x, y) && !dans(x, y - 1);     // haut du pixel (x, y)
    if (dy === 1) return dans(x - 1, y) && !dans(x, y);     // droite du pixel (x-1, y)
    if (dx === -1) return dans(x - 1, y - 1) && !dans(x - 1, y); // bas du pixel (x-1, y-1)
    return dans(x, y - 1) && !dans(x - 1, y - 1);            // gauche du pixel (x, y-1)
  };
  const coins: [number, number][] = [];
  let x = x0, y = y0, dx = 1, dy = 0;
  const max = 4 * l * h;
  for (let pas = 0; pas < max; pas++) {
    x += dx; y += dy;
    if (x === x0 && y === y0) break;
    // À droite, tout droit, à gauche (repère écran, y vers le bas).
    const choix: [number, number][] = [[-dy, dx], [dx, dy], [dy, -dx]];
    const suivant = choix.find(([cx, cy]) => existe(x, y, cx, cy));
    if (!suivant) return [];
    if (suivant[0] !== dx || suivant[1] !== dy) coins.push([x, y]);
    [dx, dy] = suivant;
  }
  coins.unshift([x0, y0]);
  return coins;
}

/**
 * Contour, en `[lon, lat]`, de la forme HYDRO sous `pt` dans `img` (emprise `e`), ou null :
 * curseur hors de toute forme fermée, forme coupée par le bord de l'image, surface hors de
 * [SURFACE_MIN_PISCINE_M2, SURFACE_MAX_PISCINE_M2]. Ne lève jamais.
 */
export function lirePiscine(img: ImageAlpha, e: Emprise, pt: LonLat): Ring | null {
  try {
    const { largeur: l, hauteur: h, alpha } = img;
    const [lonMin, latMin, lonMax, latMax] = e;
    const px = Math.floor(((pt[0] - lonMin) / (lonMax - lonMin)) * l);
    const py = Math.floor(((latMax - pt[1]) / (latMax - latMin)) * h);
    if (px < 0 || py < 0 || px >= l || py >= h) return null;
    const encre = new Uint8Array(l * h);
    for (let i = 0; i < encre.length; i++) encre[i] = (alpha[i] ?? 0) >= SEUIL_ALPHA ? 1 : 0;
    const ferme = filtrer(filtrer(encre, l, h, RAYON_FERMETURE, true), l, h, RAYON_FERMETURE, false);
    const trait = (i: number): boolean => ferme[i] === 1;

    // Le dehors : ce qu'on atteint depuis le bord sans traverser de trait.
    const bords: number[] = [];
    for (let x = 0; x < l; x++) bords.push(x, (h - 1) * l + x);
    for (let y = 0; y < h; y++) bords.push(y * l, y * l + l - 1);
    const dehors = remplir(l, h, bords, i => !trait(i));
    const depart = py * l + px;
    if (dehors[depart]) return null;

    const forme = remplir(l, h, [depart], i => !dehors[i]);
    for (const b of bords) if (forme[b]) return null;

    const coins = bord(forme, l, h);
    if (coins.length < 3) return null;
    const versLonLat = ([x, y]: [number, number]): LonLat =>
      [lonMin + (x / l) * (lonMax - lonMin), latMax - (y / h) * (latMax - latMin)];
    const brut: Ring = coins.map(versLonLat);
    brut.push([...brut[0]!] as LonLat);

    const cosLat = Math.cos((pt[1] * Math.PI) / 180);
    const pixelM = Math.max(
      ((latMax - latMin) / h) * METRES_PAR_DEGRE_LAT,
      ((lonMax - lonMin) / l) * METRES_PAR_DEGRE_LAT * cosLat,
    );
    // Deux passes : Douglas-Peucker garde toujours le premier et le dernier sommet de
    // l'anneau, ici deux marches de l'escalier des pixels. La seconde passe, sur l'anneau
    // tourné d'un demi-tour, les rend supprimables.
    const premiere = simplify(brut, TOLERANCE_PX * pixelM).slice(0, -1);
    const moitie = Math.floor(premiere.length / 2);
    const tourne: Ring = [...premiere.slice(moitie), ...premiere.slice(0, moitie)];
    tourne.push([...tourne[0]!] as LonLat);
    const ring = simplify(tourne, TOLERANCE_PX * pixelM);
    if (isDegenerate(ring) || !pointInRing(pt, ring)) return null;
    const surface = Math.abs(ringArea(ring)) * METRES_PAR_DEGRE_LAT ** 2 * cosLat;
    if (surface < SURFACE_MIN_PISCINE_M2 || surface > SURFACE_MAX_PISCINE_M2) return null;
    return ring;
  } catch {
    return null;
  }
}

/** Décode un PNG en canal alpha, avec les API du navigateur. */
export async function decoderPng(blob: Blob): Promise<ImageAlpha> {
  const bmp = await createImageBitmap(blob);
  const { width: l, height: h } = bmp;
  const toile = typeof OffscreenCanvas === 'function'
    ? new OffscreenCanvas(l, h)
    : Object.assign(document.createElement('canvas'), { width: l, height: h });
  const ctx = toile.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) throw new Error('canvas 2d indisponible');
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  const rgba = ctx.getImageData(0, 0, l, h).data;
  const alpha = new Uint8Array(l * h);
  for (let i = 0; i < alpha.length; i++) alpha[i] = rgba[i * 4 + 3]!;
  return { largeur: l, hauteur: h, alpha };
}
