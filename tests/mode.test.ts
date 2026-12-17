// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMode } from '../src/mode';
import type { IdBridge } from '../src/bridge/types';
import { buildDataset, type Dataset } from '../src/cadastre/dataset';
import { composeAt } from '../src/compose';
import { segmentLength } from '../src/geometry/edges';
import { DEFAULT_SNAP_TOLERANCE_M, type ExistingNode } from '../src/conflation/snap';
import type { LonLat, Ring } from '../src/geometry/types';
import type { BatimentRecent, Recents } from '../src/cadastre/recents';

const feature = (type: string, ring: number[][]) => ({
  type: 'Feature',
  geometry: { type: 'MultiPolygon', coordinates: [[ring]] },
  properties: { type, commune: '49007' },
});
const carre = (x0: number, y0: number, d = 0.001) =>
  [[x0, y0], [x0 + d, y0], [x0 + d, y0 + d], [x0, y0 + d], [x0, y0]];

/**
 * Fait de bridge.onMapMove un vrai registre à plusieurs abonnés (un Set), comme le
 * fait déjà tests/ui/overlay.test.ts pour ses propres tests (fauxBridgeAvecDeplacements)
 * — et comme src/bridge/capture.ts le fait réellement depuis la revue de la tâche 16.
 *
 * Revue : la version précédente de ce fichier utilisait un slot unique
 * (`let onMove; bridge.onMapMove = cb => { onMove = cb; ... }`), qui reproduisait
 * silencieusement exactement le bug que cette revue a trouvé dans le bridge réel
 * (« deux abonnements sur le même bridge s'écrasent ») — sauf que dans le mode, il n'y a
 * QU'UN SEUL abonné (scheduleReload), donc le bug du bridge ne se voyait pas ici. Un
 * Set est correct dans les deux cas : un seul abonné ou plusieurs.
 */
function bridgeAvecDeplacements(bridge: IdBridge): { declencherDeplacement: () => void } {
  const listeners = new Set<() => void>();
  bridge.onMapMove = (cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; };
  return { declencherDeplacement: () => { for (const cb of listeners) cb(); } };
}

/** Une promesse que le test résout à la main, pour contrôler précisément l'ordre de résolution. */
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

describe('mode cadastre', () => {
  let container: HTMLElement;
  let bridge: IdBridge;
  let created: { ring: unknown; tags: Record<string, string>; holes?: unknown }[];

  beforeEach(() => {
    // Les tests qui n'injectent pas `recents` ne doivent jamais atteindre la DGFiP : un
    // clic hors bâtiment interroge les bâtiments récents. Réponse vide = aucun bâtiment.
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, text: async () => '' })));
    container = document.createElement('div');
    document.body.appendChild(container);
    created = [];
    bridge = {
      mapExtent: () => [[0, 0], [0.01, 0.01]],
      project: p => [p[0] * 1000, p[1] * 1000],
      invert: p => [p[0] / 1000, p[1] / 1000],
      onMapMove: () => () => {},
      buildingsNear: () => [],
      nodesIn: () => [],
      createBuilding: (ring, tags, _r, _i, holes) => { created.push({ ring, tags, holes }); },
      prefillChangeset: vi.fn(),
      containerNode: () => container,
      whenSurfaceReady: () => Promise.resolve(true),
      surfaceNode: () => container,
      cadastreVisible: () => true,
      selectedBuildings: () => [],
      selectedWays: () => [],
      moveNode: () => {},
      insertNodeOnEdge: () => {},
      nodeIsShared: () => null,
      mergeBuildings: () => {},
      onEditMenu: () => () => {},
    };
  });

  const deps = () => ({
    loadDataset: async () => buildDataset('49007', '2026',
      [feature('01', carre(0, 0)), feature('02', carre(0.001, 0))]),
    communeName: async () => 'Angers',
    notify: vi.fn(),
  });

  it('démarre désactivé', () => {
    expect(createMode(bridge, deps()).isEnabled()).toBe(false);
  });

  it('crée le bâtiment fusionné au clic, avec ses tags', async () => {
    const d = deps();
    const mode = createMode(bridge, d);
    mode.enable();
    await mode.whenReady();
    await mode.clickAt([0.0005, 0.0005]);

    expect(created).toHaveLength(1);
    expect(created[0]!.tags.building).toBe('yes');
    expect(created[0]!.tags.source).toContain('Mise à jour : 2026');
    expect(created[0]!.tags.wall).toBeUndefined();
  });

  it('refuse et notifie quand un bâtiment OSM existe déjà', async () => {
    bridge.buildingsNear = () => [{ id: 'w1', ring: carre(0, 0) as any }];
    const d = deps();
    const mode = createMode(bridge, d);
    mode.enable();
    await mode.whenReady();
    await mode.clickAt([0.0005, 0.0005]);

    expect(created).toHaveLength(0);
    expect(d.notify).toHaveBeenCalledWith(expect.stringMatching(/couvre déjà/i));
  });

  it('préremplit le commentaire de changeset avec la commune', async () => {
    const d = deps();
    const mode = createMode(bridge, d);
    mode.enable();
    await mode.whenReady();
    await mode.clickAt([0.0005, 0.0005]);
    expect(bridge.prefillChangeset).toHaveBeenCalledWith(
      expect.stringContaining('Angers'),
      // La source aussi, pas seulement le commentaire : le README l'annonce comme
      // preuve de conformité au code de conduite des éditions automatisées.
      expect.stringContaining('Mise à jour : 2026'),
    );
  });

  it('pose wall=no sur une construction légère isolée', async () => {
    const d = {
      ...deps(),
      loadDataset: async () => buildDataset('49007', '2026', [feature('02', carre(0, 0))]),
    };
    const mode = createMode(bridge, d);
    mode.enable();
    await mode.whenReady();
    await mode.clickAt([0.0005, 0.0005]);
    expect(created[0]!.tags.wall).toBe('no');
  });

  const surface = (sym: string, ring: number[][]) => ({
    properties: { SYM: sym }, geometry: { type: 'Polygon', coordinates: [ring] },
  });

  it('crée une surface générique avec area=yes et la source, sans autre tag', async () => {
    const mode = createMode(bridge, {
      loadDataset: async () => buildDataset('49007', '2026', [], [surface('34', carre(0, 0))]),
      communeName: async () => 'Angers', notify: vi.fn(),
    });
    mode.enable();
    await mode.whenReady();
    await mode.clickAt([0.0005, 0.0005]);
    expect(created).toHaveLength(1);
    expect(Object.keys(created[0]!.tags).sort()).toEqual(['area', 'source']);
  });

  it('crée un bâtiment à cour avec son trou', async () => {
    const mode = createMode(bridge, {
      loadDataset: async () => buildDataset('49007', '2026', [
        { ...feature('01', carre(0, 0, 0.01)),
          geometry: { type: 'MultiPolygon', coordinates: [[carre(0, 0, 0.01), carre(0.004, 0.004, 0.002)]] } },
      ]),
      communeName: async () => 'Angers', notify: vi.fn(),
    });
    mode.enable();
    await mode.whenReady();
    await mode.clickAt([0.001, 0.001]);
    expect(created).toHaveLength(1);
    expect(created[0]!.holes).toHaveLength(1);
    expect(created[0]!.tags['building']).toBe('yes');
  });

  it('un bâtiment OSM déjà dans la cour n’empêche pas la création', async () => {
    // La cour occupe 64 % de l'anneau extérieur et le bâtiment OSM la remplit presque
    // entièrement : si le trou était ignoré du contrôle de doublon, il couvrirait ~49 %
    // de l'emprise et serait signalé. Il ne l'est que parce que `r.holes` est transmis.
    bridge.buildingsNear = () => [{ id: 'w1', kind: 'batiment',
      ring: carre(0.0015, 0.0015, 0.007) as any }];
    const notify = vi.fn();
    const mode = createMode(bridge, {
      loadDataset: async () => buildDataset('49007', '2026', [
        { ...feature('01', carre(0, 0, 0.01)),
          geometry: { type: 'MultiPolygon', coordinates: [[carre(0, 0, 0.01), carre(0.001, 0.001, 0.008)]] } },
      ]),
      communeName: async () => 'Angers', notify,
    });
    mode.enable();
    await mode.whenReady();
    await mode.clickAt([0.0005, 0.0005]);
    expect(created).toHaveLength(1);
    expect(notify).not.toHaveBeenCalled();
  });

  it('le survol et le clic donnent le même verdict de doublon', async () => {
    // Une piscine OSM voisine ne couvre pas une maison : ni le clic ni le survol ne
    // doivent la traiter comme un doublon.
    bridge.buildingsNear = () => [{ id: 'p', kind: 'piscine', ring: carre(0, 0) as any }];
    const notify = vi.fn();
    const mode = createMode(bridge, {
      loadDataset: async () => buildDataset('49007', '2026', [feature('01', carre(0, 0))]),
      communeName: async () => 'Angers', notify,
    });
    mode.enable();
    await mode.whenReady();
    mode.hoverAt([0.0005, 0.0005]);
    expect(container.querySelector('path.sb-osm-preview')!.getAttribute('class')).toContain('sb-osm-ok');
    await mode.clickAt([0.0005, 0.0005]);
    expect(created).toHaveLength(1);
    expect(notify).not.toHaveBeenCalledWith(expect.stringMatching(/couvre déjà/i));
  });

  it('désactivé, ne crée rien', async () => {
    const mode = createMode(bridge, deps());
    await mode.clickAt([0.0005, 0.0005]);
    expect(created).toHaveLength(0);
  });

  // --- Chemins de sortie de l'overlay (tâche 15 : show/hide/destroy, rien d'autre) ---
  //
  // Quatre sorties recensées : mode désactivé, curseur qui quitte la carte, refus en
  // cours de survol (composeAt ok:false — jamais de ring à dessiner), et composition
  // qui ne renvoie rien du tout (jeu de données pas encore chargé). Les quatre sont
  // couvertes ci-dessous en lisant directement le <path> du calque dans le DOM, comme
  // tests/ui/overlay.test.ts le fait pour l'overlay seul.

  it('affiche un aperçu au survol, puis l’efface quand le curseur quitte la carte', async () => {
    const d = deps();
    const mode = createMode(bridge, d);
    mode.enable();
    await mode.whenReady();

    mode.hoverAt([0.0005, 0.0005]);
    expect(container.querySelector('path')!.getAttribute('d')).not.toBe('');

    mode.hoverEnd();
    expect(container.querySelector('path')!.getAttribute('d')).toBe('');
  });

  it('efface l’aperçu quand le survol retombe sur un refus (composeAt ok:false)', async () => {
    const d = deps();
    const mode = createMode(bridge, d);
    mode.enable();
    await mode.whenReady();

    mode.hoverAt([0.0005, 0.0005]); // sur le bâtiment fusionné : aperçu affiché
    expect(container.querySelector('path')!.getAttribute('d')).not.toBe('');

    mode.hoverAt([5, 5]); // hors de tout polygone cadastre : aucun-batiment, ok:false
    expect(container.querySelector('path')!.getAttribute('d')).toBe('');
  });

  it('ne plante pas et n’affiche rien au survol tant que le jeu de données n’est pas encore chargé', () => {
    let resolveDataset!: (d: Dataset) => void;
    const pending = new Promise<Dataset>(resolve => { resolveDataset = resolve; });
    const d = { ...deps(), loadDataset: () => pending };
    const mode = createMode(bridge, d);

    mode.enable(); // déclenche le chargement, mais la promesse n'est pas encore résolue
    expect(() => mode.hoverAt([0.0005, 0.0005])).not.toThrow();
    expect(container.querySelector('path')!.getAttribute('d')).toBe('');

    resolveDataset(buildDataset('49007', '2026', [feature('01', carre(0, 0))]));
  });

  it('désactiver le mode retire complètement le calque du DOM, pas seulement son contenu', async () => {
    const d = deps();
    const mode = createMode(bridge, d);
    mode.enable();
    await mode.whenReady();
    mode.hoverAt([0.0005, 0.0005]);
    expect(container.querySelector('svg')).not.toBeNull();

    mode.disable();
    expect(container.querySelector('svg')).toBeNull();
  });

  it('un hoverAt après disable() ne rallume pas l’aperçu', async () => {
    const d = deps();
    const mode = createMode(bridge, d);
    mode.enable();
    await mode.whenReady();
    mode.disable();

    expect(() => mode.hoverAt([0.0005, 0.0005])).not.toThrow();
    expect(container.querySelector('svg')).toBeNull();
  });

  // --- Le survol et le clic ne doivent jamais diverger SUR LA COMPOSITION ---
  //
  // Revue : ce test s'appelait « composent exactement le même contour » et comparait
  // le ring dessiné au survol au ring transmis à createBuilding. Mais le double de
  // bridge de ce bloc rend toujours [] depuis nodesIn : snapToExistingNodes n'a donc jamais
  // aucun candidat et ne change structurellement rien. Ce test ne pouvait prouver que
  // « compose() est cohérent avec lui-même » (hoverAt et clickAt appellent la même
  // fonction fermée sur le même dataset) — jamais que le recalage aux nœuds existants
  // n'introduit pas de divergence, puisque le recalage était neutralisé par construction
  // dans ce fixture. Renommé pour dire exactement ce qu'il prouve ; le test suivant
  // couvre ce que celui-ci ne pouvait pas couvrir.
  it('le survol et le clic appellent la même composition (compose() cohérent avec lui-même, sans recalage)', async () => {
    const d = deps();
    const mode = createMode(bridge, d);
    mode.enable();
    await mode.whenReady();

    mode.hoverAt([0.0005, 0.0005]);
    const dAvantClic = container.querySelector('path')!.getAttribute('d');

    await mode.clickAt([0.0005, 0.0005]);
    const ringCree = created[0]!.ring as LonLat[];
    const dAttendu = ringCree
      .map((p, i) => {
        const [x, y] = bridge.project(p);
        return `${i === 0 ? 'M' : 'L'} ${x} ${y}`;
      })
      .join(' ') + ' Z';

    expect(dAvantClic).toBe(dAttendu);
  });

  // --- La propriété qui compte vraiment : même composition, recalage borné ---
  //
  // src/ui/overlay.ts est explicite (depuis la correction de cette revue) : l'overlay
  // montre le contour COMPOSÉ, avant recalage aux nœuds — jamais le ring exact que le
  // clic va créer dès que ce recalage fait quelque chose. La garantie de sécurité ne
  // porte donc pas sur « le ring dessiné == le ring créé au bit près », mais sur :
  // 1) même composition (même ancre, mêmes polygones absorbés) — c'est elle qui décide
  //    quel porche rejoint quelle maison, la décision qui compte réellement ;
  // 2) l'écart entre le ring montré et le ring créé est borné par la tolérance de
  //    recalage (0,2 m), jamais plus, et jamais un sommet en trop ou en moins (ce qui
  //    trahirait une composition différente, pas un simple recalage).
  //
  // Oracle indépendant : composeAt() est appelé ici directement sur un dataset construit
  // à l'identique de celui que deps().loadDataset produira pour mode.ts — pas une
  // relecture des internes de mode.ts, juste la même fonction pure appliquée aux mêmes
  // données, ce que hoverAt/clickAt font forcément aussi (établi par le test précédent
  // et par lecture de src/mode.ts : hoverAt et clickAt n'appellent que compose(pt),
  // aucun cache, aucun raccourci propre à l'un ou l'autre).
  it('le survol montre le contour composé ; le clic peut le recaler, sans jamais changer la composition', async () => {
    const datasetRef = buildDataset('49007', '2026',
      [feature('01', carre(0, 0)), feature('02', carre(0.001, 0))]);
    const attendu = composeAt([0.0005, 0.0005], {
      polys: datasetRef.polys,
      absorption: datasetRef.absorption,
      byId: datasetRef.byId,
      lightIndex: datasetRef.lightIndex,
      polyAt: datasetRef.polyAt,
    });
    if (!attendu.ok) throw new Error('précondition du test invalide : composition attendue en échec');
    // La composition attendue elle-même : un dur (id 0) qui absorbe le léger mitoyen
    // (id 1). Si ces valeurs changeaient, ce ne serait plus le même scénario.
    expect(attendu.anchorId).toBe(0);
    expect(attendu.absorbed).toEqual([1]);

    // Un nœud OSM existant à ~11 cm du premier sommet du contour composé : à l'intérieur
    // de la tolérance de recalage (0,2 m). snapToExistingNodes va donc déplacer CE
    // sommet-là au clic, sans toucher à la composition.
    const premierSommet = attendu.ring[0]!;
    bridge.nodesIn = () => [{ id: 'n1', loc: [premierSommet[0] + 0.000001, premierSommet[1]] as LonLat }];

    const d = deps();
    const mode = createMode(bridge, d);
    mode.enable();
    await mode.whenReady();

    mode.hoverAt([0.0005, 0.0005]);
    const dSurvol = container.querySelector('path')!.getAttribute('d');
    const dAttenduSurvol = attendu.ring
      .map((p, i) => {
        const [x, y] = bridge.project(p);
        return `${i === 0 ? 'M' : 'L'} ${x} ${y}`;
      })
      .join(' ') + ' Z';
    // Le survol dessine le contour composé tel quel, jamais recalé.
    expect(dSurvol).toBe(dAttenduSurvol);

    await mode.clickAt([0.0005, 0.0005]);
    const ringCree = created[0]!.ring as LonLat[];

    // Même composition : même nombre de sommets qu'un ring qui aurait subi un recalage
    // (le recalage ne fait jamais que déplacer des sommets existants, jamais n'en ajoute
    // ni n'en retire).
    expect(ringCree).toHaveLength(attendu.ring.length);
    ringCree.forEach((p, i) => {
      expect(segmentLength(p, attendu.ring[i]!)).toBeLessThanOrEqual(DEFAULT_SNAP_TOLERANCE_M);
    });
    // Et au moins un sommet a réellement bougé — sinon ce test ne prouverait rien sur le
    // recalage lui-même, seulement (à nouveau) que compose() est déterministe.
    expect(segmentLength(ringCree[0]!, attendu.ring[0]!)).toBeGreaterThan(0);
  });

  // --- Rechargement au franchissement d'une frontière de commune (spec §3.3) ---
  //
  // ensureDataset() ne charge qu'une fois : `if (dataset) return Promise.resolve();`
  // sans lui. Une fois le jeu de données d'Angers chargé, sortir de la commune (la
  // carte se déplace vers une autre commune) faisait échouer tout survol et tout clic
  // avec « aucun bâtiment » — silencieusement, exactement ce qu'un endroit vraiment vide
  // donne. Les communes françaises sont petites ; en franchir une est un cas ordinaire,
  // pas un cas limite.
  it('recharge le jeu de données quand la carte franchit une frontière de commune (survol utilise le nouveau)', async () => {
    vi.useFakeTimers();
    try {
      const datasetA = buildDataset('49007', '2026', [feature('01', carre(0, 0))]);
      const datasetB = buildDataset('49008', '2026', [feature('01', carre(0.5, 0.5))]);
      const loadDataset = vi.fn(async (pt: LonLat): Promise<Dataset> =>
        (pt[0] < 0.4 ? datasetA : datasetB));

      const { declencherDeplacement } = bridgeAvecDeplacements(bridge);

      let extent: [LonLat, LonLat] = [[0, 0], [0.01, 0.01]]; // centre (0.005, 0.005) : commune A
      bridge.mapExtent = () => extent;

      const mode = createMode(bridge, {
        loadDataset,
        communeCodeAt: async (pt: LonLat) => (pt[0] < 0.4 ? '49007' : '49008'),
        communeName: async () => 'X',
        notify: vi.fn(),
      });
      mode.enable();
      await mode.whenReady(); // charge A

      mode.hoverAt([0.0005, 0.0005]); // dans le bâtiment de A : aperçu visible
      expect(container.querySelector('path')!.getAttribute('d')).not.toBe('');

      // La carte se recentre sur la commune B (franchissement de frontière).
      extent = [[0.495, 0.495], [0.505, 0.505]]; // centre (0.5, 0.5)
      declencherDeplacement();
      await vi.advanceTimersByTimeAsync(1000); // laisse le débounce puis le rechargement se dérouler

      expect(loadDataset).toHaveBeenLastCalledWith([0.5, 0.5], expect.any(Function));

      mode.hoverAt([0.5, 0.5]); // dans le bâtiment de B — absent de A
      expect(container.querySelector('path')!.getAttribute('d')).not.toBe('');

      mode.hoverAt([0.0005, 0.0005]); // l'ancien point : n'existe plus dans B
      expect(container.querySelector('path')!.getAttribute('d')).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  // Tâche MapRoulette suivante transmise à l'onglet principal : iD saute vers une autre
  // commune pendant que Ctrl est RELÂCHÉ, donc sans abonnement au déplacement. Rappuyer
  // Ctrl doit vérifier la commune, sinon le jeu de données reste celui de la commune
  // quittée et rien n'apparaît plus.
  it('réarmé après un déplacement fait mode désarmé, recharge si la commune a changé', async () => {
    const datasetA = buildDataset('49007', '2026', [feature('01', carre(0, 0))]);
    const datasetB = buildDataset('49008', '2026', [feature('01', carre(0.5, 0.5))]);
    const loadDataset = vi.fn(async (pt: LonLat): Promise<Dataset> =>
      (pt[0] < 0.4 ? datasetA : datasetB));
    let extent: [LonLat, LonLat] = [[0, 0], [0.01, 0.01]];
    bridge.mapExtent = () => extent;

    const mode = createMode(bridge, {
      loadDataset,
      communeCodeAt: async (pt: LonLat) => (pt[0] < 0.4 ? '49007' : '49008'),
      communeName: async () => 'X',
      notify: vi.fn(),
    });
    mode.enable();
    await mode.whenReady(); // charge A
    mode.disable();

    extent = [[0.495, 0.495], [0.505, 0.505]]; // saut vers B, Ctrl relâché
    mode.enable();
    await vi.waitFor(() => expect(loadDataset).toHaveBeenCalledTimes(2));
    await mode.whenReady();

    expect(loadDataset).toHaveBeenLastCalledWith([0.5, 0.5], expect.any(Function));
    mode.hoverAt([0.5, 0.5]);
    expect(container.querySelector('path')!.getAttribute('d')).not.toBe('');
  });

  it('réarmé dans la même commune, ne recharge pas', async () => {
    const loadDataset = vi.fn(async (): Promise<Dataset> =>
      buildDataset('49007', '2026', [feature('01', carre(0, 0))]));
    const communeCodeAt = vi.fn(async () => '49007');
    const mode = createMode(bridge, { loadDataset, communeCodeAt, communeName: async () => 'X', notify: vi.fn() });
    mode.enable();
    await mode.whenReady();
    mode.disable();
    mode.enable();
    await vi.waitFor(() => expect(communeCodeAt).toHaveBeenCalled());
    await mode.whenReady();

    expect(loadDataset).toHaveBeenCalledTimes(1);
  });

  // --- Revue finale (mineur 3) : lastFailureReason n'était jamais réinitialisé ---
  //
  // La déduplication des notifications (voir notifyFailure) est nécessaire — sans elle,
  // une panne près d'une frontière rouvrirait un dialogue bloquant toutes les 500 ms.
  // Mais elle ne doit pas survivre à un cycle éteint/rallumé : la personne qui rallume
  // le mode après un échec attend un diagnostic, pas un mode muet qui ne fait rien.
  it('une même panne notifie à nouveau après un cycle désactivation / réactivation', async () => {
    const notify = vi.fn();
    const loadDataset = vi.fn(async (): Promise<Dataset> => { throw new Error('panne réseau'); });
    const mode = createMode(bridge, { loadDataset, communeName: async () => 'X', notify });

    mode.enable();
    await mode.whenReady();
    expect(notify).toHaveBeenCalledTimes(1);

    mode.disable();
    mode.enable();
    await mode.whenReady();

    expect(notify).toHaveBeenCalledTimes(2);
  });

  // Relâcher puis rappuyer Ctrl pendant le chargement masque puis réaffiche le bandeau :
  // c'est le même chargement qui se poursuit, jamais un second téléchargement.
  it('un cycle désactivation / réactivation pendant un chargement ne relance pas loadDataset', async () => {
    let terminer!: (d: Dataset) => void;
    const loadDataset = vi.fn(() => new Promise<Dataset>(r => { terminer = r; }));
    const mode = createMode(bridge, { loadDataset, communeName: async () => 'X', notify: vi.fn() });

    mode.enable();
    mode.disable();
    mode.enable();
    mode.disable();
    mode.enable();
    terminer(buildDataset('49007', '2026', [feature('01', carre(0, 0))]));
    await mode.whenReady();
    await Promise.resolve();

    expect(loadDataset).toHaveBeenCalledTimes(1);
  });

  it('la progression du chargement s’affiche dans le bandeau, et seulement la sienne', async () => {
    const suivis: ((p: unknown) => void)[] = [];
    const fins: ((d: Dataset) => void)[] = [];
    const loadDataset = vi.fn((_pt: LonLat, suivi?: (p: unknown) => void) => {
      suivis.push(suivi!);
      return new Promise<Dataset>(r => { fins.push(r); });
    });
    const mode = createMode(bridge, { loadDataset: loadDataset as never, communeName: async () => 'X', notify: vi.fn() });
    const bandeau = () => container.querySelector('.sb-osm-loading') as HTMLElement;

    mode.enable();
    suivis[0]!({ etape: 'batiments', recu: 1_000_000, total: 4_000_000 });
    expect(bandeau().textContent).toContain('1,0 / 4,0 Mo');
    expect(bandeau().style.display).toBe('block');

    // Ctrl relâché puis rappuyé : le bandeau revient avec la progression où elle en est.
    mode.disable();
    suivis[0]!({ etape: 'batiments', recu: 2_000_000, total: 4_000_000 });
    mode.enable();
    expect(bandeau().textContent).toContain('2,0 / 4,0 Mo');

    fins[0]!(buildDataset('49007', '2026', [feature('01', carre(0, 0))]));
    await mode.whenReady();
    // un suivi tardif d'un chargement terminé n'écrit plus rien
    suivis[0]!({ etape: 'surfaces', recu: 1, total: 2 });
    expect(bandeau().textContent).not.toContain('surfaces');
  });

  // --- Revue finale (I2) : un déplacement ne recharge plus la commune entière ---
  //
  // `scheduleReload` lançait `loadDataset` puis ne comparait l'INSEE qu'APRÈS coup, pour
  // jeter le résultat s'il était identique. Comme il est branché sur `move` (panoramique
  // ET zoom), chaque déplacement payait une résolution réseau, ~20 Mo de
  // désérialisation IndexedDB et `buildDataset` (1 142 ms mesurés sur Angers, bien plus
  // sur Marseille) — pour presque toujours rien. Et pendant tout ce temps
  // `loading !== null`, donc `hoverAt` cachait l'aperçu : chaque déplacement éteignait
  // le survol pendant une à trois secondes.
  it('un déplacement sans changement de commune ne recharge pas le jeu de données', async () => {
    vi.useFakeTimers();
    try {
      const datasetA = buildDataset('49007', '2026', [feature('01', carre(0, 0))]);
      const loadDataset = vi.fn(async (): Promise<Dataset> => datasetA);
      const { declencherDeplacement } = bridgeAvecDeplacements(bridge);
      let extent: [LonLat, LonLat] = [[0, 0], [0.01, 0.01]];
      bridge.mapExtent = () => extent;

      const mode = createMode(bridge, {
        loadDataset,
        communeCodeAt: async () => '49007',   // la carte ne quitte jamais Angers
        communeName: async () => 'Angers',
        notify: vi.fn(),
      });
      mode.enable();
      await mode.whenReady();

      extent = [[0.001, 0.001], [0.011, 0.011]]; // un simple panoramique
      declencherDeplacement();
      await vi.advanceTimersByTimeAsync(600);

      expect(loadDataset).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('un déplacement dans la même commune n’éteint pas le survol', async () => {
    vi.useFakeTimers();
    try {
      const datasetA = buildDataset('49007', '2026', [feature('01', carre(0, 0))]);
      let appels = 0;
      // Le second chargement ne se résout JAMAIS : il tient le rôle du chargement d'une
      // à trois secondes pendant lequel hoverAt cachait l'aperçu.
      const loadDataset = vi.fn((): Promise<Dataset> => {
        appels++;
        return appels === 1 ? Promise.resolve(datasetA) : new Promise<Dataset>(() => {});
      });
      const { declencherDeplacement } = bridgeAvecDeplacements(bridge);
      let extent: [LonLat, LonLat] = [[0, 0], [0.01, 0.01]];
      bridge.mapExtent = () => extent;

      const mode = createMode(bridge, {
        loadDataset,
        communeCodeAt: async () => '49007',
        communeName: async () => 'Angers',
        notify: vi.fn(),
      });
      mode.enable();
      await mode.whenReady();

      extent = [[0.001, 0.001], [0.011, 0.011]];
      declencherDeplacement();
      await vi.advanceTimersByTimeAsync(600);

      mode.hoverAt([0.0005, 0.0005]);
      expect(container.querySelector('path')!.getAttribute('d')).not.toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('un panoramique pendant le chargement de la nouvelle commune ne le relance pas', async () => {
    vi.useFakeTimers();
    try {
      const datasetA = buildDataset('49007', '2026', [feature('01', carre(0, 0))]);
      let appels = 0;
      const loadDataset = vi.fn((): Promise<Dataset> => {
        appels++;
        return appels === 1 ? Promise.resolve(datasetA) : new Promise<Dataset>(() => {});
      });
      const { declencherDeplacement } = bridgeAvecDeplacements(bridge);
      let extent: [LonLat, LonLat] = [[0, 0], [0.01, 0.01]];
      bridge.mapExtent = () => extent;

      const mode = createMode(bridge, {
        loadDataset,
        communeCodeAt: async (pt: LonLat) => (pt[0] < 0.4 ? '49007' : '49008'),
        communeName: async () => 'X',
        notify: vi.fn(),
      });
      mode.enable();
      await mode.whenReady();

      extent = [[0.495, 0.495], [0.505, 0.505]]; // on entre dans 49008 : rechargement
      declencherDeplacement();
      await vi.advanceTimersByTimeAsync(600);
      expect(loadDataset).toHaveBeenCalledTimes(2);

      // Encore un panoramique, toujours dans 49008, pendant que son chargement est en
      // vol : `dataset.insee` vaut encore 49007, donc sans mémoire du chargement en
      // cours on relancerait le même chargement.
      extent = [[0.5, 0.5], [0.51, 0.51]];
      declencherDeplacement();
      await vi.advanceTimersByTimeAsync(600);
      expect(loadDataset).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // --- Revue finale (re-revue) : un rechargement en vol qu'on a quitté doit être
  // supplanté, pas laissé filer ---
  //
  // Trace : carte en A (dataset chargé) → panoramique vers B → le débounce lance
  // startLoad(B), EN VOL une à trois secondes → panoramique de retour en A, DANS cette
  // fenêtre. maybeReload résout alors `code === 'A'`. Comme `dataset.insee` vaut encore
  // 'A' (le chargement vers B n'a pas encore abouti), la garde
  // `code === dataset.insee` de la revue précédente rendait vrai et retournait tôt : AUCUN
  // chargement n'est relancé pour A, et rien ne supplante le chargement vers B en vol.
  // Quand B finit par se résoudre, `apply` compare `d.insee` ('B') à `dataset?.insee`
  // ('A', inchangé) : ils diffèrent, donc `dataset` devient B — alors que la carte est
  // revenue en A. Silencieux jusqu'au prochain déplacement : survol et clic répondent
  // « aucun bâtiment » sur le point A parce qu'ils composent contre B.
  it('un panoramique de retour dans l’ancienne commune, pendant qu’un rechargement vers une autre est en vol, ne laisse pas ce rechargement dépassé s’appliquer', async () => {
    vi.useFakeTimers();
    try {
      const datasetA = buildDataset('49007', '2026', [feature('01', carre(0, 0))]);
      const datasetB = buildDataset('49008', '2026', [feature('01', carre(0.5, 0.5))]);
      const { promise: chargementB, resolve: resoudreChargementB } = deferred<Dataset>();

      let appels = 0;
      const loadDataset = vi.fn((): Promise<Dataset> => {
        appels++;
        if (appels === 1) return Promise.resolve(datasetA); // chargement initial
        if (appels === 2) return chargementB;                // vers B : reste en vol
        return Promise.resolve(datasetA);                    // retour vers A, une fois supplanté
      });

      const { declencherDeplacement } = bridgeAvecDeplacements(bridge);
      let extent: [LonLat, LonLat] = [[0, 0], [0.01, 0.01]]; // centre (0.005, 0.005) : commune A
      bridge.mapExtent = () => extent;

      const mode = createMode(bridge, {
        loadDataset,
        communeCodeAt: async (pt: LonLat) => (pt[0] < 0.4 ? '49007' : '49008'),
        communeName: async () => 'X',
        notify: vi.fn(),
      });
      mode.enable();
      await mode.whenReady(); // charge A

      // Vers B : le rechargement démarre et reste EN VOL (chargementB non résolue).
      extent = [[0.495, 0.495], [0.505, 0.505]];
      declencherDeplacement();
      await vi.advanceTimersByTimeAsync(600);

      // Retour vers A, DANS la fenêtre où le rechargement vers B est encore en vol.
      extent = [[0, 0], [0.01, 0.01]];
      declencherDeplacement();
      await vi.advanceTimersByTimeAsync(600);

      // Le rechargement dépassé vers B se résout enfin.
      resoudreChargementB(datasetB);
      await mode.whenReady();

      // La carte est en A : le survol doit montrer le bâtiment de A, pas rien (ce que
      // donnerait un dataset devenu B par erreur).
      mode.hoverAt([0.0005, 0.0005]);
      expect(container.querySelector('path')!.getAttribute('d')).not.toBe('');

      // Et surtout pas celui de B, qui n'a jamais dû s'installer.
      mode.hoverAt([0.5, 0.5]);
      expect(container.querySelector('path')!.getAttribute('d')).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  // --- Clic différé : un clic pendant un chargement est mémorisé puis rejoué ---
  //
  // Contrat PRÉCÉDENT (revue finale, I3), remplacé : le clic était refusé avec un message
  // tant qu'un chargement était en vol, au nom de « jamais de création à l'aveugle ». Le
  // clic est désormais mémorisé (un seul) et rejoué à la fin du chargement, sans message :
  // le bandeau de chargement signale l'attente, et la création se fait contre des données
  // à jour. Voir le commentaire de clickAt.
  it('un clic pendant un rechargement de commune est différé puis rejoué contre la nouvelle commune', async () => {
    vi.useFakeTimers();
    try {
      const datasetA = buildDataset('49007', '2026', [feature('01', carre(0, 0))]);
      const datasetB = buildDataset('49008', '2026', [feature('01', carre(0.5, 0.5))]);
      const { promise: chargementB, resolve: resoudreChargementB } = deferred<Dataset>();

      let appels = 0;
      const loadDataset = vi.fn(async (): Promise<Dataset> => {
        appels++;
        return appels === 1 ? datasetA : chargementB; // 1er appel : A, immédiat ; 2e : B, différé
      });

      const { declencherDeplacement } = bridgeAvecDeplacements(bridge);
      let extent: [LonLat, LonLat] = [[0, 0], [0.01, 0.01]];
      bridge.mapExtent = () => extent;
      const notify = vi.fn();

      const mode = createMode(bridge, {
        loadDataset,
        communeCodeAt: async (pt: LonLat) => (pt[0] < 0.4 ? '49007' : '49008'),
        communeName: async () => 'X',
        notify,
      });
      mode.enable();
      await mode.whenReady(); // charge A

      // Franchissement de frontière : le rechargement démarre mais reste EN VOL.
      extent = [[0.495, 0.495], [0.505, 0.505]];
      declencherDeplacement();
      await vi.advanceTimersByTimeAsync(600);

      await mode.clickAt([0.5, 0.5]);

      // Ni création contre l'ancien dataset (A, où ce point est « aucun bâtiment »),
      // ni message : le clic attend.
      expect(created).toHaveLength(0);
      expect(notify).not.toHaveBeenCalled();

      // Une fois B là, le clic mémorisé est rejoué de lui-même.
      resoudreChargementB(datasetB);
      await mode.whenReady();
      expect(created).toHaveLength(1);
      expect(notify).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('un chargement dépassé par un plus récent pendant qu’un clic attend : rejoué une seule fois, contre le plus récent', async () => {
    vi.useFakeTimers();
    try {
      const datasetA = buildDataset('49007', '2026', [feature('01', carre(0, 0))]);
      const datasetB = buildDataset('49008', '2026', [feature('01', carre(0.5, 0.5))]);
      const datasetC = buildDataset('49009', '2026', [feature('01', carre(0.9, 0.9))]);
      const chargementB = deferred<Dataset>();
      const chargementC = deferred<Dataset>();
      let appels = 0;
      const loadDataset = vi.fn(async (): Promise<Dataset> => {
        appels++;
        return appels === 1 ? datasetA : appels === 2 ? chargementB.promise : chargementC.promise;
      });
      const { declencherDeplacement } = bridgeAvecDeplacements(bridge);
      let extent: [LonLat, LonLat] = [[0, 0], [0.01, 0.01]];
      bridge.mapExtent = () => extent;
      const mode = createMode(bridge, {
        loadDataset,
        communeCodeAt: async (pt: LonLat) => (pt[0] < 0.4 ? '49007' : pt[0] < 0.7 ? '49008' : '49009'),
        communeName: async () => 'X',
        notify: vi.fn(),
      });
      mode.enable();
      await mode.whenReady();

      extent = [[0.495, 0.495], [0.505, 0.505]]; // vers B
      declencherDeplacement();
      await vi.advanceTimersByTimeAsync(600);
      extent = [[0.895, 0.895], [0.905, 0.905]]; // vers C, avant que B ne se résolve
      declencherDeplacement();
      await vi.advanceTimersByTimeAsync(600);
      expect(loadDataset).toHaveBeenCalledTimes(3);

      await mode.clickAt([0.9005, 0.9005]); // attend : deux chargements en vol

      chargementB.resolve(datasetB); // le dépassé se résout d'abord : aucun rejeu
      await vi.advanceTimersByTimeAsync(0);
      expect(created).toHaveLength(0);

      chargementC.resolve(datasetC);
      await mode.whenReady();
      await vi.advanceTimersByTimeAsync(0);
      expect(created).toHaveLength(1);
      expect((created[0]!.ring as number[][])[0]![0]).toBeCloseTo(0.9, 6);
    } finally {
      vi.useRealTimers();
    }
  });

  it('un clic pendant le chargement est différé puis rejoué, sans message', async () => {
    const attente = deferred<Dataset>();
    const notify = vi.fn();
    const mode = createMode(bridge, { loadDataset: () => attente.promise, communeName: async () => 'X', notify });
    mode.enable();

    await mode.clickAt([0.0005, 0.0005]);
    expect(created).toHaveLength(0);
    expect(notify).not.toHaveBeenCalled();

    attente.resolve(buildDataset('49007', '2026', [feature('01', carre(0, 0))]));
    await mode.whenReady();
    expect(created).toHaveLength(1);
    expect(notify).not.toHaveBeenCalled();
  });

  it('un clic après un chargement raté relance un chargement au lieu de rester inerte', async () => {
    let appels = 0;
    const loadDataset = vi.fn(async (): Promise<Dataset> => {
      appels++;
      if (appels === 1) throw new Error('panne réseau');
      return buildDataset('49007', '2026', [feature('01', carre(0, 0))]);
    });
    const notify = vi.fn();
    const mode = createMode(bridge, { loadDataset, communeName: async () => 'X', notify });
    mode.enable();
    await mode.whenReady();          // le premier chargement échoue : dataset reste null

    await mode.clickAt([0.0005, 0.0005]);
    expect(created).toHaveLength(0);
    await mode.whenReady();          // le clic a relancé un chargement, l'a mémorisé, et rejoué
    expect(created).toHaveLength(1);
  });

  it('ne rejoue que le dernier de deux clics en attente', async () => {
    const attente = deferred<Dataset>();
    const mode = createMode(bridge, { loadDataset: () => attente.promise, communeName: async () => 'X', notify: vi.fn() });
    mode.enable();
    await mode.clickAt([0.0005, 0.0005]);
    await mode.clickAt([0.0015, 0.0005]);
    attente.resolve(buildDataset('49007', '2026',
      [feature('01', carre(0, 0)), feature('01', carre(0.001, 0))]));
    await mode.whenReady();
    expect(created).toHaveLength(1);
  });

  it('rejoue le clic même si Ctrl est relâché avant la fin du chargement', async () => {
    const attente = deferred<Dataset>();
    const mode = createMode(bridge, { loadDataset: () => attente.promise, communeName: async () => 'X', notify: vi.fn() });
    mode.enable();
    await mode.clickAt([0.0005, 0.0005]);
    mode.disable();
    attente.resolve(buildDataset('49007', '2026', [feature('01', carre(0, 0))]));
    await mode.whenReady();
    expect(created).toHaveLength(1);
  });

  it('abandonne le clic en attente si le chargement échoue, avec une seule notification', async () => {
    const notify = vi.fn();
    const mode = createMode(bridge, {
      loadDataset: async () => { throw new Error('panne'); }, communeName: async () => 'X', notify });
    mode.enable();
    await mode.clickAt([0.0005, 0.0005]);
    await mode.whenReady();
    expect(created).toHaveLength(0);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  // Le rejeu ne doit créer que si le point ET l'anneau composé sont dans la vue COURANTE :
  // buildingsNear / nodesIn ne voient que la vue, hors vue le doublon passerait inaperçu.
  const rejouerAvecVue = async (vue: [LonLat, LonLat]): Promise<number> => {
    const attente = deferred<Dataset>();
    const mode = createMode(bridge, { loadDataset: () => attente.promise, communeName: async () => 'X', notify: vi.fn() });
    mode.enable();
    await mode.clickAt([0.0005, 0.0005]);
    bridge.mapExtent = () => vue;
    attente.resolve(buildDataset('49007', '2026', [feature('01', carre(0, 0))]));
    await mode.whenReady();
    return created.length;
  };

  it('rejoue le clic quand la vue a peu changé et contient encore l’anneau', async () => {
    expect(await rejouerAvecVue([[-0.001, -0.001], [0.009, 0.009]])).toBe(1);
  });

  it('abandonne le clic en attente si la carte a beaucoup bougé', async () => {
    expect(await rejouerAvecVue([[0.5, 0.5], [0.51, 0.51]])).toBe(0);
  });

  it('abandonne le clic en attente si un zoom avant a sorti le point de la vue', async () => {
    expect(await rejouerAvecVue([[0.004, 0.004], [0.006, 0.006]])).toBe(0);
  });

  it('abandonne le clic donné dans les 30 % gauches si la carte a glissé de 35 %', async () => {
    // Le centre a bougé de moins d'une demi-étendue, mais le point n'est plus dans la vue.
    expect(await rejouerAvecVue([[0.0035, 0], [0.0135, 0.01]])).toBe(0);
  });

  it('abandonne le clic dont l’anneau déborde de la vue, même si le point y est encore', async () => {
    // Le point (0.0005) est dans la vue, le carré composé (de 0 à 0.001) déborde à gauche.
    expect(await rejouerAvecVue([[0.0003, 0], [0.0103, 0.01]])).toBe(0);
  });

  it('abandonne le clic en attente après 60 s', async () => {
    vi.useFakeTimers();
    try {
      const attente = deferred<Dataset>();
      const mode = createMode(bridge, { loadDataset: () => attente.promise, communeName: async () => 'X', notify: vi.fn() });
      mode.enable();
      await mode.clickAt([0.0005, 0.0005]);
      vi.advanceTimersByTime(61_000);
      attente.resolve(buildDataset('49007', '2026', [feature('01', carre(0, 0))]));
      await mode.whenReady();
      expect(created).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('affiche le bandeau pendant le chargement et le retire ensuite', async () => {
    const attente = deferred<Dataset>();
    const mode = createMode(bridge, { loadDataset: () => attente.promise, communeName: async () => 'X', notify: vi.fn() });
    mode.enable();
    const bandeau = () => container.querySelector('.sb-osm-loading') as HTMLElement;
    expect(bandeau().style.display).not.toBe('none');
    attente.resolve(buildDataset('49007', '2026', [feature('01', carre(0, 0))]));
    await mode.whenReady();
    expect(bandeau().style.display).toBe('none');
  });

  // La contrepartie du refus ci-dessus : passé les gardes d'entrée, PLUS AUCUNE attente
  // ne précède createBuilding. C'est ce qui rend inutile de revérifier `enabled` après
  // un await — il n'y a plus d'await où l'état puisse changer. Ici, le nom de commune
  // ne se résout jamais : la création doit avoir eu lieu quand même.
  it('ne fait attendre aucune requête avant de créer', async () => {
    const jamais = deferred<string>();
    const mode = createMode(bridge, {
      loadDataset: async () => buildDataset('49007', '2026', [feature('01', carre(0, 0))]),
      communeName: () => jamais.promise,
      notify: vi.fn(),
    });
    mode.enable();
    await mode.whenReady();

    void mode.clickAt([0.0005, 0.0005]);
    await Promise.resolve();

    expect(created).toHaveLength(1);
    jamais.resolve('Angers');
  });

  // --- Revue (deuxième passe) : un booléen ne peut pas savoir s'il est le plus récent ---
  //
  // L'ancien drapeau `reloading` était remis à faux par CELUI QUI SE TERMINE EN
  // PREMIER, sans se soucier de savoir s'il est encore le rechargement pertinent. Pour
  // que le bug se voie, il faut que le rechargement DÉPASSÉ (le plus ancien,
  // `loading` ne pointe plus vers lui) se résolve AVANT le rechargement COURANT
  // (`loading` pointe encore vers lui) — pas l'inverse : si le courant se résout en
  // premier, remettre `reloading` à faux à ce moment-là est déjà correct, et la
  // résolution tardive du dépassé, ensuite, ne fait plus de dégâts (rien à observer).
  // Ce test place donc volontairement le dépassé (vers B) en premier à se résoudre,
  // PENDANT que le courant (vers C) est encore authentiquement en vol.
  it('un rechargement dépassé qui se résout pendant qu’un plus récent est encore en vol ne rouvre pas l’aperçu par erreur', async () => {
    vi.useFakeTimers();
    try {
      const datasetA = buildDataset('49007', '2026', [feature('01', carre(0, 0))]);
      const datasetB = buildDataset('49008', '2026', [feature('01', carre(0.5, 0.5))]);
      const datasetC = buildDataset('49009', '2026', [feature('01', carre(0.9, 0.9))]);
      const perime = deferred<Dataset>(); // rechargement vers B : dépassé par C avant de se résoudre
      const enVol = deferred<Dataset>();  // rechargement vers C : le plus récent, reste en vol pendant la vérification

      let appels = 0;
      const loadDataset = vi.fn(async (): Promise<Dataset> => {
        appels++;
        if (appels === 1) return datasetA;
        if (appels === 2) return perime.promise;
        return enVol.promise;
      });

      const { declencherDeplacement } = bridgeAvecDeplacements(bridge);
      let extent: [LonLat, LonLat] = [[0, 0], [0.01, 0.01]];
      bridge.mapExtent = () => extent;

      const mode = createMode(bridge, {
        loadDataset,
        communeCodeAt: async (pt: LonLat) =>
          (pt[0] < 0.4 ? '49007' : pt[0] < 0.7 ? '49008' : '49009'),
        communeName: async () => 'X',
        notify: vi.fn(),
      });
      mode.enable();
      await mode.whenReady(); // charge A (appel 1)

      extent = [[0.495, 0.495], [0.505, 0.505]]; // vers B
      declencherDeplacement();
      await vi.advanceTimersByTimeAsync(600); // démarre le rechargement vers B (appel 2), en vol

      extent = [[0.895, 0.895], [0.905, 0.905]]; // vers C, AVANT que B ne se résolve — B devient dépassé
      declencherDeplacement();
      await vi.advanceTimersByTimeAsync(600); // démarre le rechargement vers C (appel 3), en vol

      // Le DÉPASSÉ (B) se résout D'ABORD, alors que le COURANT (C) est toujours en vol.
      // Son application est déjà correctement ignorée (garde `loading === p` de
      // startLoad — la partie que la revue a jugée déjà correcte) : `dataset` reste A.
      perime.resolve(datasetB);
      await vi.advanceTimersByTimeAsync(0); // laisse la chaîne de B se dérouler entièrement

      // À CET INSTANT PRÉCIS, C (le seul rechargement qui compte) est TOUJOURS en vol.
      // Un survol maintenant ne doit RIEN montrer — ni A (périmé par le déplacement vers
      // C), ni B (jamais appliqué), et surtout pas à cause d'un drapeau qui se serait
      // remis à faux par erreur au passage de B.
      mode.hoverAt([0.0005, 0.0005]); // le bâtiment de A
      expect(container.querySelector('path')!.getAttribute('d')).toBe('');

      // Puis C se résout : l'état doit enfin refléter C.
      enVol.resolve(datasetC);
      await mode.whenReady(); // whenReady() lit `loading` ici : encore celui de C

      mode.hoverAt([0.9, 0.9]); // bâtiment de C
      expect(container.querySelector('path')!.getAttribute('d')).not.toBe('');

      mode.hoverAt([0.5, 0.5]); // bâtiment de B : jamais installé
      expect(container.querySelector('path')!.getAttribute('d')).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  // --- Revue (deuxième passe) : ne pas transformer chaque échec en fenêtre modale ---
  //
  // Chaque rechargement raté appelait notify (window.alert en production). Près d'une
  // frontière de commune, ou pendant une panne réseau, le débounce se représente toutes
  // les 500 ms : sans déduplication, un survol prolongé produirait une rafale de
  // dialogues bloquants identiques, rendant le greffon inutilisable.
  it('plusieurs échecs de rechargement consécutifs et identiques ne notifient qu’une seule fois', async () => {
    vi.useFakeTimers();
    try {
      const datasetA = buildDataset('49007', '2026', [feature('01', carre(0, 0))]);
      let appels = 0;
      const loadDataset = vi.fn(async (): Promise<Dataset> => {
        appels++;
        if (appels === 1) return datasetA;
        throw new Error('cadastre.data.gouv.fr a répondu 500'); // panne réseau persistante
      });

      const { declencherDeplacement } = bridgeAvecDeplacements(bridge);
      let extent: [LonLat, LonLat] = [[0, 0], [0.01, 0.01]];
      bridge.mapExtent = () => extent;
      const notify = vi.fn();

      // Chaque déplacement franchit une frontière : sinon, depuis le correctif I2,
      // aucun rechargement ne serait tenté et il n'y aurait rien à notifier.
      const mode = createMode(bridge, {
        loadDataset,
        communeCodeAt: async (pt: LonLat) => `49${Math.round(pt[0] * 100)}`,
        communeName: async () => 'X',
        notify,
      });
      mode.enable();
      await mode.whenReady(); // charge A avec succès

      // Trois déplacements consécutifs, chacun déclenchant une tentative de
      // rechargement qui échoue EXACTEMENT de la même façon.
      for (let i = 0; i < 3; i++) {
        extent = [[0.1 * (i + 1), 0.1 * (i + 1)], [0.1 * (i + 1) + 0.01, 0.1 * (i + 1) + 0.01]];
        declencherDeplacement();
        await vi.advanceTimersByTimeAsync(600);
      }

      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith(expect.stringMatching(/connexion/i));
    } finally {
      vi.useRealTimers();
    }
  });

  it('une notification identique revient après un chargement réussi entre-temps', async () => {
    vi.useFakeTimers();
    try {
      const datasetA = buildDataset('49007', '2026', [feature('01', carre(0, 0))]);
      const datasetB = buildDataset('49008', '2026', [feature('01', carre(0.5, 0.5))]);
      let appels = 0;
      const loadDataset = vi.fn(async (): Promise<Dataset> => {
        appels++;
        if (appels === 1) return datasetA; // chargement initial
        if (appels === 2) throw new Error('panne 1'); // premier échec réseau
        if (appels === 3) return datasetB; // succès entre les deux échecs
        throw new Error('panne 2'); // second échec réseau, identique en raison au premier
      });

      const { declencherDeplacement } = bridgeAvecDeplacements(bridge);
      let extent: [LonLat, LonLat] = [[0, 0], [0.01, 0.01]];
      bridge.mapExtent = () => extent;
      const notify = vi.fn();

      const mode = createMode(bridge, {
        loadDataset,
        communeCodeAt: async (pt: LonLat) => `49${Math.round(pt[0] * 100)}`,
        communeName: async () => 'X',
        notify,
      });
      mode.enable();
      await mode.whenReady();

      extent = [[0.1, 0.1], [0.11, 0.11]];
      declencherDeplacement();
      await vi.advanceTimersByTimeAsync(600); // échec 1 : notifie

      extent = [[0.495, 0.495], [0.505, 0.505]];
      declencherDeplacement();
      await vi.advanceTimersByTimeAsync(600); // succès (B) : réinitialise la déduplication

      extent = [[0.2, 0.2], [0.21, 0.21]];
      declencherDeplacement();
      await vi.advanceTimersByTimeAsync(600); // échec 2, même raison : notifie À NOUVEAU

      expect(notify).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // Bâtiments ajoutés au cadastre depuis le dernier export Etalab : absents du jeu de
  // données, lus au point visé sur le serveur de la DGFiP (src/cadastre/recents.ts).
  describe('bâtiments récents de la DGFiP', () => {
    const RECENT: BatimentRecent = { id: 'r1', ring: carre(0.5, 0.5) as Ring, holes: [], annee: '2026', nature: 'batiment' };
    const DEDANS: LonLat = [0.5005, 0.5005];
    const aperçu = () => container.querySelector('path')?.getAttribute('d') ?? '';

    /** Recents factice : `chercher` rend une promesse que le test résout à la main. */
    const faussesRecentes = () => {
      const enAttente: { insee: string; pt: LonLat; signal?: AbortSignal; d: ReturnType<typeof deferred<BatimentRecent | null>> }[] = [];
      let memoire: BatimentRecent | null = null;
      const recents: Recents = {
        enMemoire: vi.fn((_insee: string, pt: LonLat) =>
          (memoire && pt[0] >= 0.5 && pt[0] <= 0.501 && pt[1] >= 0.5 && pt[1] <= 0.501 ? memoire : null)),
        chercher: vi.fn((insee: string, pt: LonLat, signal?: AbortSignal) => {
          const d = deferred<BatimentRecent | null>();
          enAttente.push({ insee, pt, signal, d });
          return d.promise;
        }),
      };
      return { recents, enAttente, memoriser: (b: BatimentRecent) => { memoire = b; } };
    };

    const modeAvec = (recents: Recents, notify = vi.fn()) => createMode(bridge, {
      loadDataset: async () => buildDataset('49007', '2025', [feature('01', carre(0, 0))]),
      communeName: async () => 'Angers',
      notify,
      recents,
    });

    beforeEach(() => { bridge.mapExtent = () => [[0, 0], [1, 1]]; });

    it('interroge la DGFiP après 250 ms d’immobilité hors bâtiment Etalab, puis montre l’aperçu', async () => {
      vi.useFakeTimers();
      try {
        const f = faussesRecentes();
        const mode = modeAvec(f.recents);
        mode.enable();
        await mode.whenReady();
        mode.hoverAt(DEDANS);
        await vi.advanceTimersByTimeAsync(200);
        expect(f.recents.chercher).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(60);
        expect(f.recents.chercher).toHaveBeenCalledTimes(1);
        expect(f.enAttente[0]!.insee).toBe('49007');
        f.enAttente[0]!.d.resolve(RECENT);
        await vi.advanceTimersByTimeAsync(0);
        expect(aperçu()).not.toBe('');
      } finally {
        vi.useRealTimers();
      }
    });

    it('n’interroge pas la DGFiP sur un bâtiment Etalab', async () => {
      vi.useFakeTimers();
      try {
        const f = faussesRecentes();
        const mode = modeAvec(f.recents);
        mode.enable();
        await mode.whenReady();
        mode.hoverAt([0.0005, 0.0005]);
        await vi.advanceTimersByTimeAsync(500);
        expect(f.recents.chercher).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('le curseur qui repart annule la requête : la réponse tardive n’affiche rien', async () => {
      vi.useFakeTimers();
      try {
        const f = faussesRecentes();
        const mode = modeAvec(f.recents);
        mode.enable();
        await mode.whenReady();
        mode.hoverAt(DEDANS);
        await vi.advanceTimersByTimeAsync(260);
        mode.hoverAt([0.9, 0.9]);
        expect(f.enAttente[0]!.signal!.aborted).toBe(true);
        f.enAttente[0]!.d.resolve(RECENT);
        await vi.advanceTimersByTimeAsync(0);
        expect(aperçu()).toBe('');
      } finally {
        vi.useRealTimers();
      }
    });

    it('Ctrl relâché avant la réponse : rien d’affiché', async () => {
      vi.useFakeTimers();
      try {
        const f = faussesRecentes();
        const mode = modeAvec(f.recents);
        mode.enable();
        await mode.whenReady();
        mode.hoverAt(DEDANS);
        await vi.advanceTimersByTimeAsync(260);
        mode.disable();
        f.enAttente[0]!.d.resolve(RECENT);
        await vi.advanceTimersByTimeAsync(0);
        expect(container.querySelector('path')).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('un bâtiment déjà obtenu s’affiche aussitôt, sans requête', async () => {
      const f = faussesRecentes();
      f.memoriser(RECENT);
      const mode = modeAvec(f.recents);
      mode.enable();
      await mode.whenReady();
      mode.hoverAt(DEDANS);
      expect(aperçu()).not.toBe('');
      expect(f.recents.chercher).not.toHaveBeenCalled();
    });

    it('le clic crée le bâtiment récent, attribué à son année et non au millésime Etalab', async () => {
      const f = faussesRecentes();
      f.memoriser(RECENT);
      const mode = modeAvec(f.recents);
      mode.enable();
      await mode.whenReady();
      await mode.clickAt(DEDANS);
      expect(created).toHaveLength(1);
      expect(created[0]!.ring).toEqual(RECENT.ring);
      expect(created[0]!.tags.building).toBe('yes');
      expect(created[0]!.tags.source).toMatch(/Mise à jour : 2026$/);
    });

    // Piscine récente : lue sur l'image de la couche HYDRO (src/cadastre/hydro.ts).
    it('le clic crée une piscine récente avec les tags de piscine, pas de bâtiment', async () => {
      const f = faussesRecentes();
      f.memoriser({ ...RECENT, id: 'piscine:1', nature: 'piscine' });
      const mode = modeAvec(f.recents);
      mode.enable();
      await mode.whenReady();
      await mode.clickAt(DEDANS);
      expect(created).toHaveLength(1);
      expect(created[0]!.tags.leisure).toBe('swimming_pool');
      expect(created[0]!.tags.building).toBeUndefined();
      expect(created[0]!.tags.source).toMatch(/Mise à jour : 2026$/);
    });

    it('une piscine récente ne fait pas doublon avec le bâtiment OSM qui la recouvre', async () => {
      bridge.buildingsNear = () => [{ id: 'w9', ring: carre(0.5, 0.5) as Ring }];
      const f = faussesRecentes();
      f.memoriser({ ...RECENT, id: 'piscine:1', nature: 'piscine' });
      const mode = modeAvec(f.recents);
      mode.enable();
      await mode.whenReady();
      await mode.clickAt(DEDANS);
      expect(created).toHaveLength(1);
    });

    it('un clic sans aperçu interroge puis crée, si le point est encore dans la vue', async () => {
      const f = faussesRecentes();
      const mode = modeAvec(f.recents);
      mode.enable();
      await mode.whenReady();
      const clic = mode.clickAt(DEDANS);
      await vi.waitFor(() => expect(f.recents.chercher).toHaveBeenCalledTimes(1));
      f.enAttente[0]!.d.resolve(RECENT);
      await clic;
      expect(created).toHaveLength(1);
    });

    it('un clic sans aperçu ne crée rien si la vue a quitté le point entre-temps', async () => {
      const f = faussesRecentes();
      const mode = modeAvec(f.recents);
      mode.enable();
      await mode.whenReady();
      const clic = mode.clickAt(DEDANS);
      await vi.waitFor(() => expect(f.recents.chercher).toHaveBeenCalledTimes(1));
      bridge.mapExtent = () => [[0.8, 0.8], [0.9, 0.9]];
      f.enAttente[0]!.d.resolve(RECENT);
      await clic;
      expect(created).toHaveLength(0);
    });

    it('un clic dont la réponse dépasse 5 s ne crée rien, même si elle finit par arriver', async () => {
      vi.useFakeTimers();
      try {
        const f = faussesRecentes();
        const mode = modeAvec(f.recents);
        mode.enable();
        await mode.whenReady();
        const clic = mode.clickAt(DEDANS);
        await vi.advanceTimersByTimeAsync(0);
        expect(f.recents.chercher).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(5100);
        expect(f.enAttente[0]!.signal!.aborted).toBe(true);
        f.enAttente[0]!.d.resolve(RECENT);
        await clic;
        expect(created).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('un bâtiment OSM qui couvre déjà le récent : aperçu en refus, clic refusé', async () => {
      bridge.buildingsNear = () => [{ id: 'w9', ring: carre(0.5, 0.5) as any }];
      const f = faussesRecentes();
      f.memoriser(RECENT);
      const notify = vi.fn();
      const mode = modeAvec(f.recents, notify);
      mode.enable();
      await mode.whenReady();
      mode.hoverAt(DEDANS);
      expect(container.querySelector('path')!.getAttribute('class') ?? '').toMatch(/refus/);
      await mode.clickAt(DEDANS);
      expect(created).toHaveLength(0);
      expect(notify).toHaveBeenCalledWith(expect.stringMatching(/couvre déjà/i));
    });

    it('aucun bâtiment récent au point : ni message, ni création', async () => {
      const f = faussesRecentes();
      const notify = vi.fn();
      const mode = modeAvec(f.recents, notify);
      mode.enable();
      await mode.whenReady();
      const clic = mode.clickAt(DEDANS);
      await vi.waitFor(() => expect(f.recents.chercher).toHaveBeenCalledTimes(1));
      f.enAttente[0]!.d.resolve(null);
      await clic;
      expect(created).toHaveLength(0);
      expect(notify).not.toHaveBeenCalled();
    });
  });
});

describe('mode cadastre — commune introuvable vs réseau (defaultLoadDataset)', () => {
  // Ces deux tests exercent le chargement par défaut (aucun deps.loadDataset fourni),
  // en substituant globalThis.fetch : c'est le seul point d'entrée de communeAt() et
  // downloadCommune(). Distinction déjà réglée en amont (cadastre/insee.ts) : communeAt
  // renvoyant null veut dire « hors couverture », une réponse HTTP en échec veut dire
  // « le réseau/l'API a échoué » — les deux doivent aboutir à des messages différents,
  // sous peine de dire à quelqu'un à Bordeaux que Bordeaux n'est pas en France.
  let container: HTMLElement;
  let bridge: IdBridge;
  let originalFetch: typeof fetch;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    originalFetch = globalThis.fetch;
    bridge = {
      mapExtent: () => [[0, 0], [0.01, 0.01]],
      project: p => [p[0] * 1000, p[1] * 1000],
      invert: p => [p[0] / 1000, p[1] / 1000],
      onMapMove: () => () => {},
      buildingsNear: () => [],
      nodesIn: () => [],
      createBuilding: () => {},
      prefillChangeset: vi.fn(),
      containerNode: () => container,
      whenSurfaceReady: () => Promise.resolve(true),
      surfaceNode: () => container,
      cadastreVisible: () => true,
      selectedBuildings: () => [],
      selectedWays: () => [],
      moveNode: () => {},
      insertNodeOnEdge: () => {},
      nodeIsShared: () => null,
      mergeBuildings: () => {},
      onEditMenu: () => () => {},
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('notifie « commune introuvable » quand communeAt ne trouve aucune commune (liste vide)', async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify([]), { status: 200 })) as any;
    const notify = vi.fn();
    const mode = createMode(bridge, { notify });
    mode.enable();
    await mode.whenReady();
    globalThis.fetch = originalFetch;

    expect(notify).toHaveBeenCalledWith(expect.stringMatching(/hors couverture|introuvable/i));
    expect(notify).not.toHaveBeenCalledWith(expect.stringMatching(/connexion/i));
  });

  it('notifie une erreur « réseau » quand l’API répond en échec (pas « commune introuvable »)', async () => {
    globalThis.fetch = vi.fn(async () => new Response('erreur', { status: 500 })) as any;
    const notify = vi.fn();
    const mode = createMode(bridge, { notify });
    mode.enable();
    await mode.whenReady();
    globalThis.fetch = originalFetch;

    expect(notify).toHaveBeenCalledWith(expect.stringMatching(/connexion/i));
    expect(notify).not.toHaveBeenCalledWith(expect.stringMatching(/hors couverture/i));
  });
});

// --- C1 : la réutilisation des nœuds ne se déclenchait pratiquement jamais ---
//
// `nodesNear(pt, radiusM)` filtrait les candidats dans une boîte centrée sur le POINT
// CLIQUÉ, et mode.ts l'appelait avec 2 m. À 47,5° N cette boîte vaut ±4,00 m en
// latitude mais ±2,70 m en longitude, alors que les coins d'une maison médiane
// d'Angers (83 m², ~9,1 m de côté) sont à 4,56 m du centre sur chaque axe. Cliquer le
// milieu d'une maison ordinaire ne ramenait donc AUCUN candidat, et
// snapToExistingNodes ne recousait rien — en silence, sur les 70 % de bâti mitoyen que
// la spec §2 donne comme motif de cette décision.
//
// Le double de bridge ci-dessous filtre réellement sur l'étendue demandée : c'est ce
// qui rend ce test capable d'échouer. Un double qui rendrait ses nœuds quoi qu'on lui
// demande (comme tous les autres de ce fichier) ne prouverait rien sur la requête.
describe('mode cadastre — réutilisation des nœuds sur un bâtiment de taille réelle', () => {
  const LAT = 47.5;                                  // Angers
  const COS = Math.cos((LAT * Math.PI) / 180);
  const COTE_M = 9.1;                                // ~83 m², la médiane mesurée d'Angers
  const D_LAT = COTE_M / 111320;
  const D_LON = COTE_M / (111320 * COS);

  const maisonMediane = () => feature('01', [
    [0, LAT], [D_LON, LAT], [D_LON, LAT + D_LAT], [0, LAT + D_LAT], [0, LAT],
  ]);

  it('réutilise un nœud posé sur un coin, alors que le clic vise le milieu', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const cree: { reused: (string | null)[] }[] = [];

    // Un nœud OSM existant exactement sur le coin sud-ouest : le cas du mur mitoyen
    // déjà importé, celui que la spec §5 étape 8 demande de recoudre.
    const noeuds: ExistingNode[] = [{ id: 'n1', loc: [0, LAT] }];

    const bridge: IdBridge = {
      mapExtent: () => [[-1, LAT - 1], [1, LAT + 1]],
      project: p => [p[0] * 1000, p[1] * 1000],
      invert: p => [p[0] / 1000, p[1] / 1000],
      onMapMove: () => () => {},
      buildingsNear: () => [],
      // Double fidèle : ne rend QUE les nœuds réellement dans l'étendue demandée.
      nodesIn: ([[minLon, minLat], [maxLon, maxLat]]) => noeuds.filter(n =>
        n.loc[0] >= minLon && n.loc[0] <= maxLon &&
        n.loc[1] >= minLat && n.loc[1] <= maxLat),
      createBuilding: (_ring, _tags, reused) => { cree.push({ reused }); },
      prefillChangeset: vi.fn(),
      containerNode: () => container,
      whenSurfaceReady: () => Promise.resolve(true),
      surfaceNode: () => container,
      cadastreVisible: () => true,
      selectedBuildings: () => [],
      selectedWays: () => [],
      moveNode: () => {},
      insertNodeOnEdge: () => {},
      nodeIsShared: () => null,
      mergeBuildings: () => {},
      onEditMenu: () => () => {},
    };

    const mode = createMode(bridge, {
      loadDataset: async () => buildDataset('49007', '2026', [maisonMediane()]),
      communeName: async () => 'Angers',
      notify: vi.fn(),
    });

    mode.enable();
    await mode.whenReady();
    await mode.clickAt([D_LON / 2, LAT + D_LAT / 2]);   // le milieu de la maison

    expect(cree).toHaveLength(1);
    expect(cree[0]!.reused).toContain('n1');
  });
});
