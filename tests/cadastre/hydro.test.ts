import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { lirePiscine, empriseHydro, urlImageHydro, type Emprise, type ImageAlpha } from '../../src/cadastre/hydro';
import { pointInRing, ringArea } from '../../src/geometry/union';
import { METRES_PAR_DEGRE_LAT, segmentLength } from '../../src/geometry/edges';

// Couche HYDRO de la DGFiP rendue seule (PNG transparent, 800 px), Charpey (26079) :
// une piscine récente hachurée en bleu. Canal alpha seul, compressé.
const fixture = JSON.parse(readFileSync(new URL('./fixtures/hydro-charpey.json', import.meta.url), 'utf8')) as {
  largeur: number; hauteur: number; emprise: Emprise; alpha: string;
};
const charpey: ImageAlpha = {
  largeur: fixture.largeur,
  hauteur: fixture.hauteur,
  alpha: inflateSync(Buffer.from(fixture.alpha, 'base64')),
};
const CENTRE_PISCINE: [number, number] = [5.0995346, 44.9473083];

const surfaceM2 = (ring: [number, number][]): number =>
  Math.abs(ringArea(ring)) * METRES_PAR_DEGRE_LAT ** 2 * Math.cos((ring[0]![1] * Math.PI) / 180);

/** Image synthétique : `opaque(x, y)` dit quels pixels sont dessinés. */
function image(largeur: number, hauteur: number, opaque: (x: number, y: number) => boolean): ImageAlpha {
  const alpha = new Uint8Array(largeur * hauteur);
  for (let y = 0; y < hauteur; y++) for (let x = 0; x < largeur; x++) if (opaque(x, y)) alpha[y * largeur + x] = 255;
  return { largeur, hauteur, alpha };
}
/** Emprise de ~11 m × ~8 m autour de 45° N, 100 px : ~11 cm × ~8 cm le pixel. */
const PETITE: Emprise = [5, 45, 5.0001, 45.0001];
/** Contour (trait de 1 px) d'un rectangle, intérieur hachuré une ligne sur quatre. */
const rectangleHachure = (x0: number, y0: number, x1: number, y1: number) => (x: number, y: number): boolean => {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  if (x === x0 || x === x1 || y === y0 || y === y1) return true;
  return (x + y) % 4 === 0;
};
/** Point lon/lat du centre du pixel (x, y) dans `e` pour une image de `n` px. */
const auPixel = (e: Emprise, n: number, x: number, y: number): [number, number] =>
  [e[0] + ((x + 0.5) / n) * (e[2] - e[0]), e[3] - ((y + 0.5) / n) * (e[3] - e[1])];

describe('urlImageHydro / empriseHydro', () => {
  it('demande la seule couche HYDRO, transparente, en lat,lon (WMS 1.3, EPSG:4326)', () => {
    const e = empriseHydro([5.1, 44.9]);
    expect(e[0]).toBeCloseTo(5.0998, 7);
    expect(e[3]).toBeCloseTo(44.9002, 7);
    const url = new URL(urlImageHydro('26079', e));
    expect(url.origin + url.pathname).toBe('https://www.cadastre.gouv.fr/scpc/26079.wms');
    const q = url.searchParams;
    expect(q.get('REQUEST')).toBe('GetMap');
    expect(q.get('LAYERS')).toBe('HYDRO');
    expect(q.get('TRANSPARENT')).toBe('true');
    expect(q.get('FORMAT')).toBe('image/png');
    expect(q.get('BBOX')).toBe([e[1], e[0], e[3], e[2]].join(','));
    expect(q.get('WIDTH')).toBe('800');
  });
});

describe('lirePiscine — image réelle de Charpey', () => {
  it('trace le contour de la piscine sous le curseur', () => {
    const ring = lirePiscine(charpey, fixture.emprise, CENTRE_PISCINE);
    expect(ring).not.toBeNull();
    const r = ring!;
    expect(r[0]).toEqual(r[r.length - 1]);
    expect(pointInRing(CENTRE_PISCINE, r)).toBe(true);
    // Environ 8 m sur 4 m, bouts arrondis.
    expect(surfaceM2(r)).toBeGreaterThan(20);
    expect(surfaceM2(r)).toBeLessThan(45);
    // Les sommets du polygone source, pas l'escalier des pixels.
    expect(r.length - 1).toBeGreaterThanOrEqual(6);
    expect(r.length - 1).toBeLessThanOrEqual(24);
    // Aucun cran d'escalier : pas deux sommets voisins à moins de trois pixels (~15 cm).
    for (let i = 0; i < r.length - 1; i++) expect(segmentLength(r[i]!, r[i + 1]!)).toBeGreaterThan(0.15);
  });

  it('rend null hors de toute forme', () => {
    expect(lirePiscine(charpey, fixture.emprise, auPixel(fixture.emprise, 800, 100, 100))).toBeNull();
  });
});

describe('lirePiscine — formes synthétiques', () => {
  it('suit le bord extérieur du trait d’un rectangle hachuré', () => {
    const img = image(100, 100, rectangleHachure(20, 30, 60, 70));
    const ring = lirePiscine(img, PETITE, auPixel(PETITE, 100, 40, 50))!;
    expect(ring.length - 1).toBe(4);
    const lons = ring.map(p => p[0]), lats = ring.map(p => p[1]);
    const pas = 0.0001 / 100;
    expect(Math.min(...lons)).toBeCloseTo(5 + 20 * pas, 9);
    expect(Math.max(...lons)).toBeCloseTo(5 + 61 * pas, 9);
    expect(Math.max(...lats)).toBeCloseTo(45.0001 - 30 * pas, 9);
    expect(Math.min(...lats)).toBeCloseTo(45.0001 - 71 * pas, 9);
  });

  it('accepte un curseur posé sur une ligne de hachure', () => {
    const img = image(100, 100, rectangleHachure(20, 30, 60, 70));
    expect(lirePiscine(img, PETITE, auPixel(PETITE, 100, 40, 48))).not.toBeNull(); // (40+48) % 4 === 0
  });

  it('rend null pour une forme coupée par le bord de l’image (incomplète)', () => {
    const img = image(100, 100, rectangleHachure(-5, 30, 60, 70));
    expect(lirePiscine(img, PETITE, auPixel(PETITE, 100, 30, 50))).toBeNull();
  });

  it('rend null pour un contour ouvert et vide (le dehors y entre)', () => {
    const cadre = (x: number, y: number): boolean =>
      x >= 20 && x <= 60 && y >= 30 && y <= 70 && (x === 20 || x === 60 || y === 30 || y === 70);
    const img = image(100, 100, (x, y) => cadre(x, y) && !(x === 20 && y >= 40 && y <= 60));
    expect(lirePiscine(img, PETITE, auPixel(PETITE, 100, 40, 51))).toBeNull();
  });

  it('referme une petite brèche du trait d’un contour hachuré', () => {
    const plein = rectangleHachure(20, 30, 60, 70);
    const img = image(100, 100, (x, y) => plein(x, y) && !(x === 20 && y >= 49 && y <= 50));
    expect(lirePiscine(img, PETITE, auPixel(PETITE, 100, 40, 51))!.length - 1).toBe(4);
  });

  it('lit un contour fermé sans hachurage', () => {
    const cadre = (x: number, y: number): boolean =>
      x >= 20 && x <= 60 && y >= 30 && y <= 70 && (x === 20 || x === 60 || y === 30 || y === 70);
    expect(lirePiscine(image(100, 100, cadre), PETITE, auPixel(PETITE, 100, 40, 51))!.length - 1).toBe(4);
  });

  it('rend null au-delà de 300 m² (mare, bassin, cours d’eau)', () => {
    // 1 px ≈ 1,1 m × 0,79 m : 30 × 30 px ≈ 790 m².
    const GRANDE: Emprise = [5, 45, 5.001, 45.001];
    const img = image(100, 100, rectangleHachure(30, 30, 60, 60));
    expect(lirePiscine(img, GRANDE, auPixel(GRANDE, 100, 45, 45))).toBeNull();
  });

  it('ne retient que la forme sous le curseur quand deux se côtoient', () => {
    const a = rectangleHachure(10, 10, 40, 40), b = rectangleHachure(50, 10, 80, 40);
    const img = image(100, 100, (x, y) => a(x, y) || b(x, y));
    const ring = lirePiscine(img, PETITE, auPixel(PETITE, 100, 65, 25))!;
    const pas = 0.0001 / 100;
    expect(Math.min(...ring.map(p => p[0]))).toBeCloseTo(5 + 50 * pas, 9);
  });
});
