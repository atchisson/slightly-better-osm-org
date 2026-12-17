import { dropCollinear, isDegenerate } from '../geometry/clean';
import { pointInRing } from '../geometry/union';
import type { LonLat, Ring } from '../geometry/types';
import { decoderPng, empriseHydro, lirePiscine, urlImageHydro, type ImageAlpha } from './hydro';

/**
 * Objets ajoutés au cadastre depuis le dernier export Etalab — bâtiments, et piscines
 * (cadastre/hydro.ts) —, lus en direct sur le
 * serveur de plan de la DGFiP. Voir docs/superpowers/specs/2026-12-16-batiments-recents-design.md.
 *
 * Le fond « Cadastre » d'iD redirige vers ce même serveur : il montre le cadastre du jour,
 * bâtiments récents hachurés en rouge, quand le greffon ne connaît que l'export
 * trimestriel. Le serveur ne s'interroge qu'un point à la fois (GetFeatureInfo) ; sa
 * réponse GML porte le contour exact, un identifiant et une date, sans distinction
 * dur / léger. Il répond `Access-Control-Allow-Origin: *` à un GET simple ; toute requête
 * qui déclencherait une pré-vérification (en-tête ajouté) reçoit un 403 de son filtre
 * anti-robots.
 */
export interface BatimentRecent {
  /** `base:localId` de la DGFiP. */
  id: string;
  /** Extérieur, `[lon, lat]`, fermé. */
  ring: Ring;
  /** Cours intérieures. */
  holes: Ring[];
  /**
   * Millésime de l'attribution : année de `beginLifespanVersion` pour un bâtiment ; pour
   * une piscine, lue sur l'image sans date, l'année où le cadastre du jour la montre.
   */
  annee: string;
  /** Bâtiment (GML de BU.Building) ou piscine (image de la couche HYDRO, cadastre/hydro.ts). */
  nature: 'batiment' | 'piscine';
}

/** Demi-côté de l'emprise interrogée, en degrés (une trentaine de mètres). */
const DEMI_EMPRISE = 0.0003;
/** Taille en pixels de l'image fictive : impaire, pour qu'un pixel tombe au centre. */
const PIXELS = 101;

export function urlBatimentRecent(insee: string, pt: LonLat): string {
  const [lon, lat] = pt;
  const q = new URLSearchParams({
    SERVICE: 'WMS',
    VERSION: '1.3',
    REQUEST: 'GetFeatureInfo',
    CRS: 'EPSG:4326',
    // WMS 1.3 en EPSG:4326 : axes dans l'ordre lat, lon.
    BBOX: [lat - DEMI_EMPRISE, lon - DEMI_EMPRISE, lat + DEMI_EMPRISE, lon + DEMI_EMPRISE].join(','),
    WIDTH: String(PIXELS),
    HEIGHT: String(PIXELS),
    LAYERS: 'BU.Building',
    QUERY_LAYERS: 'BU.Building',
    STYLES: '',
    FORMAT: 'image/png',
    INFO_FORMAT: 'application/vnd.ogc.gml',
    FEATURE_COUNT: '5',
    I: String((PIXELS - 1) / 2),
    J: String((PIXELS - 1) / 2),
  });
  return `https://www.cadastre.gouv.fr/scpc/${encodeURIComponent(insee)}.wms?${q}`;
}

/** `gml:posList` (« lat,lon lat,lon … ») → anneau `[lon, lat]`, ou null s'il est illisible. */
function anneauDe(posList: string): Ring | null {
  const ring: Ring = [];
  for (const paire of posList.trim().split(/\s+/)) {
    const [lat, lon] = paire.split(',').map(Number);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    ring.push([lon!, lat!]);
  }
  if (ring.length < 4) return null;
  const [a, z] = [ring[0]!, ring[ring.length - 1]!];
  if (a[0] !== z[0] || a[1] !== z[1]) ring.push([a[0], a[1]]);
  return ring;
}

const posListsDe = (xml: string, balise: 'exterior' | 'interior'): string[] =>
  [...xml.matchAll(new RegExp(`<gml:${balise}>[\\s\\S]*?<gml:posList[^>]*>([^<]*)</gml:posList>`, 'g'))]
    .map(m => m[1]!);

/**
 * Le bâtiment de la réponse GML qui contient `pt`, ou null. Lecture par expressions
 * régulières, sans DOMParser : le module tourne aussi dans le monde isolé de Firefox et
 * sous node. Une réponse inattendue (page d'erreur, filtre anti-robots) rend null.
 */
export function lireBatimentRecent(gml: string, pt: LonLat): BatimentRecent | null {
  for (const membre of gml.split('<wfs:member>').slice(1)) {
    const id = /<base:localId>([^<]+)<\/base:localId>/.exec(membre)?.[1];
    const annee = /<bu-base:beginLifespanVersion>(\d{4})/.exec(membre)?.[1];
    const exterieur = posListsDe(membre, 'exterior')[0];
    if (!id || !annee || exterieur === undefined) continue;
    const brut = anneauDe(exterieur);
    if (!brut) continue;
    const ring = dropCollinear(brut);
    if (isDegenerate(ring) || !pointInRing(pt, ring)) continue;
    const holes = posListsDe(membre, 'interior')
      .map(anneauDe)
      .filter((h): h is Ring => h !== null)
      .map(h => dropCollinear(h))
      // Un membre en plusieurs parties porte les cours de toutes ses parties : seule une
      // cour contenue dans le contour retenu lui appartient. Une autre donnerait un
      // multipolygone invalide (anneau intérieur hors de l'extérieur).
      .filter(h => !isDegenerate(h) && h.every(p => pointInRing(p, ring)));
    if (holes.some(h => pointInRing(pt, h))) continue; // le point est dans une cour
    return { id, ring, holes, annee, nature: 'batiment' };
  }
  return null;
}

export interface Recents {
  /** Objet déjà obtenu dans cette commune qui contient `pt`, sans requête. */
  enMemoire(insee: string, pt: LonLat): BatimentRecent | null;
  /**
   * Interroge la DGFiP au point : un bâtiment d'abord, une piscine sinon. Ne lève jamais :
   * panne, refus ou annulation rendent null.
   */
  chercher(insee: string, pt: LonLat, signal?: AbortSignal): Promise<BatimentRecent | null>;
}

export function createRecents(
  fetchFn: typeof fetch = (...a) => fetch(...a),
  decoder: (blob: Blob) => Promise<ImageAlpha> = decoderPng,
  anneeCourante: () => string = () => String(new Date().getFullYear()),
): Recents {
  const memoire = new Map<string, BatimentRecent[]>();
  const signales = new Set<string>();

  const enMemoire = (insee: string, pt: LonLat): BatimentRecent | null =>
    memoire.get(insee)?.find(b => pointInRing(pt, b.ring) && !b.holes.some(h => pointInRing(pt, h))) ?? null;

  const signaler = (raison: string): void => {
    if (signales.has(raison)) return;
    signales.add(raison);
    console.warn('[sb-osm] objets récents du cadastre indisponibles :', raison);
  };

  const retenir = (insee: string, b: BatimentRecent): BatimentRecent => {
    const liste = memoire.get(insee) ?? [];
    const connu = liste.find(x => x.id === b.id);
    if (connu) return connu;
    liste.push(b);
    memoire.set(insee, liste);
    return b;
  };

  /** Piscine sous `pt`, lue sur l'image de la couche HYDRO. */
  const chercherPiscine = async (insee: string, pt: LonLat, signal?: AbortSignal): Promise<BatimentRecent | null> => {
    const emprise = empriseHydro(pt);
    const rep = await fetchFn(urlImageHydro(insee, emprise), { signal });
    if (!rep.ok) { signaler(`HTTP ${rep.status}`); return null; }
    // Une erreur du serveur arrive en HTML, parfois avec un 200.
    if (!(rep.headers.get('content-type') ?? '').startsWith('image/png')) { signaler('image illisible'); return null; }
    const img = await decoder(await rep.blob());
    if (signal?.aborted) return null;
    const ring = lirePiscine(img, emprise, pt);
    if (!ring) return null;
    // Pas d'identifiant sur une image : la position du premier sommet en tient lieu.
    const id = `piscine:${ring[0]![0].toFixed(7)},${ring[0]![1].toFixed(7)}`;
    return { id, ring, holes: [], annee: anneeCourante(), nature: 'piscine' };
  };

  return {
    enMemoire,
    async chercher(insee, pt, signal) {
      const deja = enMemoire(insee, pt);
      if (deja) return deja;
      try {
        const rep = await fetchFn(urlBatimentRecent(insee, pt), { signal });
        if (!rep.ok) { signaler(`HTTP ${rep.status}`); return null; }
        const corps = await rep.text();
        // Une page HTML servie en 200 (filtre anti-robots, erreur) n'est pas « aucun
        // bâtiment ici » : sans ce signal, un blocage serait indiscernable d'un terrain vide.
        // Inutile alors de demander l'image : elle subirait le même refus.
        if (!corps.includes('FeatureCollection')) { signaler('réponse illisible'); return null; }
        const b = lireBatimentRecent(corps, pt) ?? await chercherPiscine(insee, pt, signal);
        return b ? retenir(insee, b) : null;
      } catch (err) {
        if ((err as { name?: unknown })?.name !== 'AbortError') signaler(String((err as Error)?.message ?? err));
        return null;
      }
    },
  };
}
