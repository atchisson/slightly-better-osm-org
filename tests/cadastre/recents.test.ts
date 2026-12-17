import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { urlBatimentRecent, lireBatimentRecent, createRecents } from '../../src/cadastre/recents';
import type { ImageAlpha } from '../../src/cadastre/hydro';
import type { LonLat } from '../../src/geometry/types';

// Réponse réelle de GetFeatureInfo relevée le 2026-12-16 à Chauzon (07061), parcelle 266 :
// un bâtiment ajouté au cadastre le 2026-09-30, absent de l'export Etalab du 2026-09-01.
const POS_CHAUZON =
  '44.49109952,4.36011481 44.49108849,4.36008853 44.49099586,4.36016494 44.49100645,4.36018959 ' +
  '44.49092843,4.36025566 44.49097419,4.36037216 44.49110487,4.36026872 44.49122256,4.36036906 ' +
  '44.49129164,4.36020872 44.49118506,4.36011946 44.49117666,4.36013674 44.49112642,4.36009306 ' +
  '44.49109952,4.36011481';

const membre = (id: string, date: string, exterieur: string, interieurs: string[] = []): string =>
  `<wfs:member><bu-core2d:Building gml:id="FR.DGFIP.CADASTRE.BATIMENT.${id}">` +
  `<bu-base:beginLifespanVersion>${date}</bu-base:beginLifespanVersion>` +
  '<bu-base:conditionOfConstruction xsi:nil="true"/><bu-base:inspireId><base:Identifier>' +
  `<base:localId>${id}</base:localId><base:namespace>FR.DGFIP.CADASTRE.BATIMENT</base:namespace>` +
  '</base:Identifier></bu-base:inspireId><bu-core2d:geometry2D><bu-base:BuildingGeometry2D>' +
  '<bu-base:geometry><gml:Polygon srsDimension="" srsName="http://www.opengis.net/gml/srs/epsg.xml#4326">' +
  `<gml:exterior><gml:LinearRing><gml:posList>${exterieur}</gml:posList></gml:LinearRing></gml:exterior>` +
  interieurs.map(i => `<gml:interior><gml:LinearRing><gml:posList>${i}</gml:posList></gml:LinearRing></gml:interior>`).join('') +
  '</gml:Polygon></bu-base:geometry></bu-base:BuildingGeometry2D></bu-core2d:geometry2D>' +
  '</bu-core2d:Building></wfs:member>';

const reponse = (...membres: string[]): string =>
  '<?xml version="1.0" encoding="UTF-8"?><wfs:FeatureCollection xmlns:wfs="http://www.opengis.net/wfs/2.0">' +
  membres.join('') + '</wfs:FeatureCollection>';

const PT: LonLat = [4.36020, 44.49110];
const ID = '07061061180818199414435971';
const GML = reponse(membre(ID, '2026-09-30T00:00:00', POS_CHAUZON));

/** Carré en posList (lat lon), coin sud-ouest (lon, lat), côté d degrés. */
const carrePos = (lon: number, lat: number, d: number): string =>
  [[lat, lon], [lat, lon + d], [lat + d, lon + d], [lat + d, lon], [lat, lon]].map(p => p.join(',')).join(' ');

describe('urlBatimentRecent', () => {
  it('interroge le bâtiment au pixel central d’une emprise qui contient le point', () => {
    const url = new URL(urlBatimentRecent('07061', PT));
    expect(url.href.startsWith('https://www.cadastre.gouv.fr/scpc/07061.wms?')).toBe(true);
    const q = url.searchParams;
    expect(q.get('REQUEST')).toBe('GetFeatureInfo');
    expect(q.get('QUERY_LAYERS')).toBe('BU.Building');
    expect(q.get('INFO_FORMAT')).toBe('application/vnd.ogc.gml');
    expect(url.search).toContain('INFO_FORMAT=application%2Fvnd.ogc.gml');
    const [lat0, lon0, lat1, lon1] = q.get('BBOX')!.split(',').map(Number);
    expect(lat0).toBeLessThan(PT[1]); expect(lat1).toBeGreaterThan(PT[1]);
    expect(lon0).toBeLessThan(PT[0]); expect(lon1).toBeGreaterThan(PT[0]);
    expect(Number(q.get('I'))).toBe((Number(q.get('WIDTH')) - 1) / 2);
    expect(Number(q.get('J'))).toBe((Number(q.get('HEIGHT')) - 1) / 2);
  });
});

describe('lireBatimentRecent', () => {
  it('lit le contour, l’identifiant et l’année, en ordre lon lat', () => {
    const b = lireBatimentRecent(GML, PT)!;
    expect(b.id).toBe(ID);
    expect(b.annee).toBe('2026');
    expect(b.ring[0]).toEqual([4.36011481, 44.49109952]);
    expect(b.ring[b.ring.length - 1]).toEqual(b.ring[0]);
    expect(b.holes).toEqual([]);
  });

  it('ne retient que le bâtiment qui contient le point, pas son voisin', () => {
    const voisin = membre('voisin', '2017-03-08T00:00:00', carrePos(4.3597, 44.4910, 0.0001));
    expect(lireBatimentRecent(reponse(voisin, membre(ID, '2026-09-30T00:00:00', POS_CHAUZON)), PT)!.id).toBe(ID);
  });

  it('reprend les intérieurs comme cours', () => {
    const avecCour = membre('cour', '2026-10-01T00:00:00', carrePos(4.3600, 44.4908, 0.0006), [carrePos(4.3604, 44.4912, 0.0001)]);
    expect(lireBatimentRecent(reponse(avecCour), PT)!.holes).toHaveLength(1);
  });

  it('écarte une cour située hors du contour retenu (bâtiment en plusieurs parties)', () => {
    const multi = membre('multi', '2026-10-01T00:00:00', carrePos(4.3600, 44.4908, 0.0006), [carrePos(4.3620, 44.4920, 0.0001)]);
    expect(lireBatimentRecent(reponse(multi), PT)!.holes).toEqual([]);
  });

  it('rend null hors de tout bâtiment, sur une page d’erreur ou une réponse vide', () => {
    expect(lireBatimentRecent(GML, [4.3590, 44.4900])).toBeNull();
    expect(lireBatimentRecent('<!doctype html><html><body><h1>État HTTP 400 – Bad Request</h1></body></html>', PT)).toBeNull();
    expect(lireBatimentRecent('', PT)).toBeNull();
  });

  it('rend null pour un contour dégénéré', () => {
    const plat = membre('plat', '2026-10-01T00:00:00', '44.4911,4.3601 44.4911,4.3602 44.4911,4.3603 44.4911,4.3601');
    expect(lireBatimentRecent(reponse(plat), [4.3602, 44.4911])).toBeNull();
  });
});

describe('createRecents', () => {
  const repondant = (corps: string, ok = true) =>
    vi.fn(async () => ({ ok, text: async () => corps }) as unknown as Response);

  it('garde le bâtiment obtenu : le même point ne relance pas de requête', async () => {
    const f = repondant(GML);
    const r = createRecents(f as unknown as typeof fetch);
    const b = await r.chercher('07061', PT);
    expect(b!.id).toBe(ID);
    expect(r.enMemoire('07061', [4.36025, 44.49100])).toBe(b);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('ne sert pas les bâtiments d’une autre commune', async () => {
    const r = createRecents(repondant(GML) as unknown as typeof fetch);
    await r.chercher('07061', PT);
    expect(r.enMemoire('07062', PT)).toBeNull();
  });

  it('signale en console une réponse 200 qui n’est pas du GML (page anti-robots)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = createRecents(repondant('<!doctype html><html><body>Mire</body></html>') as unknown as typeof fetch);
    expect(await r.chercher('07061', PT)).toBeNull();
    expect(warn).toHaveBeenCalledWith('[sb-osm] objets récents du cadastre indisponibles :', 'réponse illisible');
    warn.mockRestore();
  });

  it('ne signale rien quand la réponse GML est simplement vide', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const f = vi.fn(async (url: string) => (url.includes('GetMap')
      ? { ok: true, headers: { get: () => 'image/png' }, blob: async () => new Blob() }
      : { ok: true, text: async () => reponse() }) as unknown as Response);
    const vide = async () => ({ largeur: 10, hauteur: 10, alpha: new Uint8Array(100) });
    const r = createRecents(f as unknown as typeof fetch, vide);
    expect(await r.chercher('07061', PT)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('rend null sur une panne, un refus ou une requête annulée, sans lever', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rejet = vi.fn(async () => { throw new TypeError('NetworkError'); });
    expect(await createRecents(rejet as unknown as typeof fetch).chercher('07061', PT)).toBeNull();
    expect(await createRecents(repondant('Mire', false) as unknown as typeof fetch).chercher('07061', PT)).toBeNull();
    const ctrl = new AbortController();
    ctrl.abort();
    const annulable = vi.fn(async (_u: string, init?: RequestInit) => {
      if (init?.signal?.aborted) throw new DOMException('annulé', 'AbortError');
      return { ok: true, text: async () => GML } as unknown as Response;
    });
    expect(await createRecents(annulable as unknown as typeof fetch).chercher('07061', PT, ctrl.signal)).toBeNull();
  });
});

// Piscines récentes : absentes de la réponse GML (couche HYDRO non interrogeable), lues
// sur l'image de la couche HYDRO. Image réelle de Charpey (26079), voir hydro.test.ts.
describe('createRecents — piscines récentes lues sur l’image HYDRO', () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/hydro-charpey.json', import.meta.url), 'utf8')) as {
    largeur: number; hauteur: number; alpha: string;
  };
  const charpey = async (): Promise<ImageAlpha> => ({
    largeur: fixture.largeur, hauteur: fixture.hauteur, alpha: inflateSync(Buffer.from(fixture.alpha, 'base64')),
  });
  const PISCINE: LonLat = [5.0995346, 44.9473083];
  const image = { ok: true, headers: { get: () => 'image/png' }, blob: async () => new Blob() };
  /** GML vide (aucun bâtiment), image HYDRO en PNG. */
  const serveur = (gml = reponse(), img: unknown = image) =>
    vi.fn(async (url: string) => (url.includes('GetMap') ? img : { ok: true, text: async () => gml }) as Response);

  it('rend la piscine sous le curseur, avec l’année courante, quand aucun bâtiment n’y est', async () => {
    const f = serveur();
    const p = await createRecents(f as unknown as typeof fetch, charpey, () => '2026').chercher('26079', PISCINE);
    expect(p).not.toBeNull();
    expect(p!.nature).toBe('piscine');
    expect(p!.annee).toBe('2026');
    expect(p!.holes).toEqual([]);
    expect(f).toHaveBeenCalledTimes(2);
    expect(new URL(f.mock.calls[1]![0]).searchParams.get('LAYERS')).toBe('HYDRO');
  });

  it('garde la piscine obtenue : le même point ne relance pas de requête', async () => {
    const f = serveur();
    const r = createRecents(f as unknown as typeof fetch, charpey, () => '2026');
    const p = await r.chercher('26079', PISCINE);
    expect(r.enMemoire('26079', PISCINE)).toBe(p);
    expect(await r.chercher('26079', PISCINE)).toBe(p);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('ne demande pas l’image quand un bâtiment récent est sous le curseur', async () => {
    const f = serveur(GML);
    const b = await createRecents(f as unknown as typeof fetch, charpey).chercher('07061', PT);
    expect(b!.nature).toBe('batiment');
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('ne demande pas l’image quand la DGFiP a déjà refusé la requête GML', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const f = serveur('<!doctype html><html><body>Mire</body></html>');
    expect(await createRecents(f as unknown as typeof fetch, charpey).chercher('26079', PISCINE)).toBeNull();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('signale une image refusée (page d’erreur à la place du PNG)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const erreur = { ok: true, headers: { get: () => 'text/html' }, blob: async () => new Blob() };
    const decoder = vi.fn(charpey);
    const f = serveur(reponse(), erreur);
    expect(await createRecents(f as unknown as typeof fetch, decoder).chercher('26079', PISCINE)).toBeNull();
    expect(decoder).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('[sb-osm] objets récents du cadastre indisponibles :', 'image illisible');
    warn.mockRestore();
  });
});
