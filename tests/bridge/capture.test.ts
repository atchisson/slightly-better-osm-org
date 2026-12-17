// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  captureContext, makeBridge, raceCaptureAgainstTimeout, waitForSurface, looksLikeIdDocument,
  injecteApresAmorcage, deposerContexte, contexteDepose, contexteDejaDepose, surveillerIframeId,
  etatPiege, mondeExecution, attendreInitialisation,
} from '../../src/bridge/capture';

describe('captureContext', () => {
  beforeEach(() => {
    delete (globalThis as any).iD;
    delete (globalThis as any)[Symbol.for('sb-osm/piege-iD')];
    vi.resetModules();
  });

  it('capture le contexte quand coreContext est appelé après l’installation du piège', async () => {
    const promise = captureContext();
    const faux = { marker: 'ctx' };
    (globalThis as any).iD = { coreContext: () => faux };
    const produit = (globalThis as any).iD.coreContext();
    expect(produit).toBe(faux);
    await expect(promise).resolves.toBe(faux);
  });

  // Plantage intermittent observé en réel (Firefox + Violentmonkey, ~1 lancement sur
  // 10) : le userscript est parfois injecté APRÈS l'exécution d'iD.js, qui fait
  // `window.iD = index_exports`. Poser alors l'accesseur écrasait le namespace par un
  // getter renvoyant `undefined` ; le bootstrap d'osm.org (au DOMContentLoaded) voyait
  // `typeof iD === "undefined"` et affichait « This editor is supported in Firefox… ».
  it('ne masque jamais un window.iD déjà affecté avant l’installation du piège', async () => {
    const faux = { marker: 'ctx' };
    const ns = { coreContext: () => faux, version: '2.30.0' };
    (globalThis as any).iD = ns;
    const promise = captureContext();
    expect((globalThis as any).iD).toBeDefined();
    expect((globalThis as any).iD.version).toBe('2.30.0');
    // Le bootstrap d'osm.org n'a pas encore tourné : la capture doit rester possible.
    expect((globalThis as any).iD.coreContext()).toBe(faux);
    await expect(promise).resolves.toBe(faux);
  });

  it('laisse le namespace lisible et intact pour la page', async () => {
    captureContext();
    const ns = { coreContext: () => ({}), version: '2.30.0' };
    (globalThis as any).iD = ns;
    expect((globalThis as any).iD.version).toBe('2.30.0');
  });

  // Reproduit précisément la condition qui a cassé l'éditeur au premier passage du
  // spike : coreContext est un accesseur SANS setter (ce que produisent les bundlers).
  // La première sonde faisait `v.coreContext = wrapper`, ce qui lève une TypeError en
  // mode strict — et cette levée remontait depuis le setter de window.iD. Ce test
  // affecte ce namespace exact à window.iD et exige que l'affectation elle-même ne
  // lève jamais.
  it('n’écrit jamais sur coreContext, même quand il est un accesseur sans setter', () => {
    captureContext();
    const ns: any = {};
    Object.defineProperty(ns, 'coreContext', {
      configurable: true,
      enumerable: true,
      get: () => () => ({ ok: true }),
      // pas de `set` : toute écriture directe lève TypeError en mode strict (ESM).
    });
    expect(() => { (globalThis as any).iD = ns; }).not.toThrow();
  });

  // Le Proxy ne doit ni avaler ni amplifier une erreur préexistante ailleurs dans le
  // namespace : l'affectation à window.iD doit rester silencieuse, mais lire ensuite
  // la propriété fautive doit se comporter exactement comme sans piège.
  it('une propriété qui lève à la lecture ne lève jamais à l’affectation de window.iD', () => {
    captureContext();
    const ns = {
      coreContext: () => ({}),
      get piege(): unknown { throw new Error('propriété défaillante'); },
    };
    expect(() => { (globalThis as any).iD = ns; }).not.toThrow();
    expect(() => (globalThis as any).iD.piege).toThrow(/propriété défaillante/);
  });

  // Cas relevé en revue : le Proxy est légal aujourd'hui uniquement parce que
  // coreContext est un ACCESSEUR (get présent). Si un futur build d'iD exposait
  // coreContext comme une propriété de DONNEES non configurable et non inscriptible,
  // renvoyer autre chose que sa valeur exacte violerait l'invariant [[Get]] du spec
  // Proxy (§9.5.8) — le moteur lève lui-même une TypeError, APRES le retour du piège
  // get, donc hors de portée de tout try/catch écrit dans ce fichier. Vérifié en
  // pratique avant d'écrire ce test (pas seulement en théorie) : sans la fonction
  // hasFrozenCoreContext(), ce même scénario lève bel et bien sur V8 :
  // "TypeError: 'get' on proxy: property 'coreContext' is a read-only and
  // non-configurable data property on the proxy target but the proxy did not return
  // its actual value...". La défense ne peut donc pas être un garde ; il faut éviter
  // la situation en amont : ne pas envelopper du tout.
  it('n’installe pas de Proxy si coreContext est une propriété de données figée (non configurable, non inscriptible)', () => {
    const espion = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      captureContext();
      const original = () => ({ ok: true });
      const ns: any = {};
      Object.defineProperty(ns, 'coreContext', { value: original, writable: false, configurable: false, enumerable: true });

      expect(() => { (globalThis as any).iD = ns; }).not.toThrow();

      let lu: unknown;
      expect(() => { lu = (globalThis as any).iD.coreContext; }).not.toThrow();
      // Identité exacte (pas seulement même comportement) : preuve qu'aucun wrapper
      // n'a été installé, pas juste qu'un wrapper équivalent ne lève pas.
      expect(lu).toBe(original);

      expect(espion).toHaveBeenCalledWith(expect.stringContaining('coreContext'));
    } finally {
      espion.mockRestore();
    }
  });
});

describe('makeBridge', () => {
  const ctxComplet = () => {
    const projection: any = (p: unknown) => p;
    projection.invert = (p: [number, number]) => [p[0] / 100, p[1] / 100];
    return {
      map: () => ({ extent: () => ({ rectangle: () => [0, 0, 1, 1] }), on: () => {}, off: () => {} }),
      history: () => ({ intersects: () => [] }),
      graph: () => ({ entity: () => ({ loc: [0, 0] }) }),
      projection,
      perform: () => {},
      enter: () => {},
      storage: () => {},
      container: () => ({ node: () => document.createElement('div') }),
    };
  };

  it('jette si une primitive attendue manque', () => {
    const incomplet: any = ctxComplet();
    delete incomplet.perform;
    expect(() => makeBridge(incomplet)).toThrow(/perform/);
  });

  it('jette si le graphe est absent', () => {
    const incomplet: any = ctxComplet();
    delete incomplet.graph;
    expect(() => makeBridge(incomplet)).toThrow(/graph/);
  });

  it('accepte un contexte complet', () => {
    expect(() => makeBridge(ctxComplet())).not.toThrow();
  });

  it('expose l’inversion écran vers coordonnées', () => {
    expect(makeBridge(ctxComplet()).invert([250, 400])).toEqual([2.5, 4]);
  });
});

describe('buildingsNear', () => {
  const nodes: Record<string, { loc: [number, number] }> = {
    a: { loc: [0, 0] }, b: { loc: [1, 0] }, c: { loc: [1, 1] }, d: { loc: [0, 1] },
    e: { loc: [10, 10] }, f: { loc: [11, 10] }, g: { loc: [11, 11] }, h: { loc: [10, 11] },
  };

  const ctxAvec = (entities: any[]) => ({
    // La vue courante est large ; c'est le paramètre extent de buildingsNear, pas la
    // vue, qui doit restreindre le résultat.
    map: () => ({ extent: () => ({ rectangle: () => [-90, -90, 90, 90] }), on: () => {}, off: () => {} }),
    history: () => ({ intersects: () => entities }),
    graph: () => ({ entity: (id: string) => nodes[id] }),
    projection: Object.assign((p: unknown) => p, { invert: (p: unknown) => p }),
    perform: () => {},
    enter: () => {},
    container: () => ({}),
  });

  it('filtre au rectangle demandé plutôt que de rendre toute la vue', () => {
    const proche = { type: 'way', id: 'w1', tags: { building: 'yes' }, nodes: ['a', 'b', 'c', 'd', 'a'] };
    const loin = { type: 'way', id: 'w2', tags: { building: 'yes' }, nodes: ['e', 'f', 'g', 'h', 'e'] };
    const bridge = makeBridge(ctxAvec([proche, loin]));

    const result = bridge.buildingsNear([[-1, -1], [2, 2]]);

    expect(result.map(b => b.id)).toEqual(['w1']);
  });

  it('ignore une way taguée building=no : ce n’est pas un bâtiment existant', () => {
    const vrai = { type: 'way', id: 'w1', tags: { building: 'yes' }, nodes: ['a', 'b', 'c', 'd', 'a'] };
    const demoli = { type: 'way', id: 'w2', tags: { building: 'no' }, nodes: ['a', 'b', 'c', 'd', 'a'] };
    const bridge = makeBridge(ctxAvec([vrai, demoli]));

    const result = bridge.buildingsNear([[-1, -1], [2, 2]]);

    expect(result.map(b => b.id)).toEqual(['w1']);
  });
});

describe('cache de buildingsNear', () => {
  // Mesuré sur un contexte synthétique dimensionné comme la vue réelle du spike
  // (24 611 entités, ~2 000 bâtiments) : buildingsNear() sans cache atteint
  // ponctuellement ~14 ms sur un budget de 16 ms par frame (rAF depuis hoverAt).
  // Ces tests verrouillent le mécanisme de cache qui évite de reconstruire la liste
  // des bâtiments à chaque appel.
  const nodes: Record<string, { loc: [number, number] }> = {
    a: { loc: [0, 0] }, b: { loc: [1, 0] }, c: { loc: [1, 1] }, d: { loc: [0, 1] },
  };

  // `avecHistoryOn` simule les deux formes de contexte réel possibles : celle où
  // history() est un émetteur d'événements (probable mais jamais vérifié par le spike)
  // et celle où il ne l'est pas (l'hypothèse la plus prudente, et celle que tous les
  // autres tests de ce describe utilisent par défaut).
  const ctxAvecCompteur = (entities: any[], avecHistoryOn = false) => {
    const ecouteursCarte: Record<string, () => void> = {};
    const ecouteursHistory: Record<string, () => void> = {};
    let appelsIntersects = 0;
    const history: any = { intersects: () => { appelsIntersects++; return entities; } };
    if (avecHistoryOn) {
      history.on = (type: string, cb: () => void) => { ecouteursHistory[type] = cb; };
      history.off = (type: string) => { delete ecouteursHistory[type]; };
    }
    const ctx = {
      map: () => ({
        extent: () => ({ rectangle: () => [-90, -90, 90, 90] }),
        on: (type: string, cb: () => void) => { ecouteursCarte[type] = cb; },
        off: (type: string) => { delete ecouteursCarte[type]; },
      }),
      history: () => history,
      graph: () => ({ entity: (id: string) => nodes[id] }),
      projection: Object.assign((p: unknown) => p, { invert: (p: unknown) => p }),
      perform: () => {},
      enter: () => {},
      container: () => ({}),
    };
    return {
      ctx,
      appels: () => appelsIntersects,
      declencherDeplacement: () => { for (const k of Object.keys(ecouteursCarte)) if (k.startsWith('move')) ecouteursCarte[k]!(); },
      declencherChangementGraphe: () => { for (const k of Object.keys(ecouteursHistory)) if (k.startsWith('change')) ecouteursHistory[k]!(); },
    };
  };

  const batiment = { type: 'way', id: 'w1', tags: { building: 'yes' }, nodes: ['a', 'b', 'c', 'd', 'a'] };
  const vueEntiere: [[number, number], [number, number]] = [[-1, -1], [2, 2]];

  it('ne réinterroge pas history().intersects() à chaque appel tant que la vue ne bouge pas', () => {
    const { ctx, appels } = ctxAvecCompteur([batiment]);
    const bridge = makeBridge(ctx);

    bridge.buildingsNear(vueEntiere);
    bridge.buildingsNear(vueEntiere);
    bridge.buildingsNear(vueEntiere);

    expect(appels()).toBe(1);
  });

  it('reconstruit le cache quand la carte se déplace', () => {
    const { ctx, appels, declencherDeplacement } = ctxAvecCompteur([batiment]);
    const bridge = makeBridge(ctx);

    bridge.buildingsNear(vueEntiere);
    declencherDeplacement();
    bridge.buildingsNear(vueEntiere);

    expect(appels()).toBe(2);
  });

  // Les espaces de nom des écouteurs internes (move.*, change.*) sont des littéraux
  // fixes : sous la convention "un seul emplacement par espace de nom" de d3/iD,
  // construire un second bridge sur le MÊME contexte remplacerait silencieusement
  // l'écouteur du premier — un cache qui survit à sa propre garantie de fraîcheur,
  // sans qu'on le voie. Chaque bridge doit donc avoir un suffixe d'espace de nom qui
  // lui est propre.
  it('deux bridges construits sur le même contexte invalident chacun leur propre cache', () => {
    const { ctx, appels, declencherDeplacement } = ctxAvecCompteur([batiment]);
    const bridge1 = makeBridge(ctx);
    const bridge2 = makeBridge(ctx);

    bridge1.buildingsNear(vueEntiere); // peuple le cache du bridge 1
    bridge2.buildingsNear(vueEntiere); // peuple le cache du bridge 2
    expect(appels()).toBe(2);

    declencherDeplacement(); // doit invalider les DEUX caches, pas un seul

    bridge1.buildingsNear(vueEntiere);
    bridge2.buildingsNear(vueEntiere);
    expect(appels()).toBe(4);
  });

  it('reconstruit le cache après createBuilding, pour voir le bâtiment qu’il vient de créer', () => {
    const { ctx, appels } = ctxAvecCompteur([batiment]);
    const bridge = makeBridge(ctx);
    (globalThis as any).iD = {
      osmNode: (props: any) => ({ id: 'n_nouveau', ...props }),
      osmWay: (props: any) => ({ id: 'w_nouveau', ...props }),
      actionAddEntity: (e: any) => e,
      modeSelect: () => ({}),
    };

    try {
      bridge.buildingsNear(vueEntiere);
      bridge.createBuilding(
        [[5, 5], [6, 5], [6, 6], [5, 6], [5, 5]],
        { building: 'yes' },
        [null, null, null, null],
      );
      bridge.buildingsNear(vueEntiere);

      expect(appels()).toBe(2);
    } finally {
      delete (globalThis as any).iD;
    }
  });

  // Le spike a vérifié que history() existe et que history().intersects() fonctionne,
  // jamais ce que l'objet renvoyé expose par ailleurs. Les deux tests suivants couvrent
  // les deux formes de contexte réel possibles.

  it('invalide aussi le cache quand history() expose on() et émet un changement', () => {
    const { ctx, appels, declencherChangementGraphe } = ctxAvecCompteur([batiment], true);
    const bridge = makeBridge(ctx);

    bridge.buildingsNear(vueEntiere);
    declencherChangementGraphe();
    bridge.buildingsNear(vueEntiere);

    expect(appels()).toBe(2);
  });

  it('se limite au déplacement de carte, sans jamais lever, quand history() n’expose pas on()', () => {
    const espion = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { ctx, appels, declencherDeplacement } = ctxAvecCompteur([batiment], false);

      let bridge: ReturnType<typeof makeBridge> | undefined;
      expect(() => { bridge = makeBridge(ctx); }).not.toThrow();

      bridge!.buildingsNear(vueEntiere);
      declencherDeplacement();
      bridge!.buildingsNear(vueEntiere);
      expect(appels()).toBe(2);

      // La limitation est dite une fois en console, pas seulement dans un commentaire.
      expect(espion).toHaveBeenCalledWith(expect.stringContaining('history'));
    } finally {
      espion.mockRestore();
    }
  });

  // Preuve plus dure que la précédente : ici .on() EXISTE (ce n'est pas juste une
  // méthode absente) mais lève à l'appel — la même famille de risque que celle qui a
  // cassé l'éditeur au premier passage du spike (une exception non prévue au démarrage
  // du greffon), mais par une autre porte. La construction du bridge ne doit toujours
  // jamais lever.
  it('ne lève jamais même si history().on() existe mais échoue à l’appel', () => {
    const espion = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const ctx = {
        map: () => ({ extent: () => ({ rectangle: () => [-90, -90, 90, 90] }), on: () => {}, off: () => {} }),
        history: () => ({ intersects: () => [], on: () => { throw new Error('history().on indisponible'); } }),
        graph: () => ({ entity: () => ({ loc: [0, 0] }) }),
        projection: Object.assign((p: unknown) => p, { invert: (p: unknown) => p }),
        perform: () => {},
        enter: () => {},
        container: () => ({}),
      };

      expect(() => makeBridge(ctx)).not.toThrow();
      expect(espion).toHaveBeenCalledWith(expect.stringContaining('history'));
    } finally {
      espion.mockRestore();
    }
  });

  // Le spike a vérifié map().extent().rectangle(), jamais map().on/off — la même
  // incertitude que pour history().on(), et le même risque : c'est cet appel précis,
  // non gardé, qui a cassé l'éditeur au premier passage (une exception remontée
  // pendant l'installation du greffon). Couvre à la fois le cache interne et la
  // méthode publique onMapMove.
  it('ne lève jamais même si map().on() échoue (déplacement de carte)', () => {
    const espion = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const ctx = {
        map: () => ({
          extent: () => ({ rectangle: () => [-90, -90, 90, 90] }),
          on: () => { throw new Error('map().on indisponible'); },
          off: () => { throw new Error('map().off indisponible'); },
        }),
        history: () => ({ intersects: () => [] }),
        graph: () => ({ entity: () => ({ loc: [0, 0] }) }),
        projection: Object.assign((p: unknown) => p, { invert: (p: unknown) => p }),
        perform: () => {},
        enter: () => {},
        container: () => ({}),
      };

      let bridge: ReturnType<typeof makeBridge> | undefined;
      expect(() => { bridge = makeBridge(ctx); }).not.toThrow();
      expect(() => bridge!.buildingsNear([[0, 0], [1, 1]])).not.toThrow();

      let desabonner: (() => void) | undefined;
      expect(() => { desabonner = bridge!.onMapMove(() => {}); }).not.toThrow();
      expect(() => desabonner!()).not.toThrow();

      expect(espion).toHaveBeenCalledWith(expect.stringContaining('map()'));
    } finally {
      espion.mockRestore();
    }
  });
});

describe('prefillChangeset', () => {
  // La valeur exacte que la Licence Ouverte exige de porter : origine + millésime.
  const SOURCE =
    'cadastre-dgi-fr source : Direction Générale des Impôts - Cadastre. Mise à jour : 2026';

  // Contexte minimal : seules les primitives exigées par PRIMITIVES comptent ici, le
  // reste du bridge n'est pas exercé par ces tests.
  const ctxMinimal = () => ({
    map: () => ({ extent: () => ({ rectangle: () => [0, 0, 1, 1] }), on: () => {}, off: () => {} }),
    history: () => ({ intersects: () => [] }),
    graph: () => ({ entity: () => ({ loc: [0, 0] }) }),
    projection: Object.assign((p: unknown) => p, { invert: (p: unknown) => p }),
    perform: () => {},
    enter: () => {},
    container: () => ({}),
  });

  beforeEach(() => {
    localStorage.clear();
    delete (globalThis as any).iD;
  });

  it('écrit comment et commentDate via iD.prefs quand il existe', () => {
    const ecrits: Record<string, string> = {};
    (globalThis as any).iD = { prefs: (k: string, v: string) => { ecrits[k] = v; } };
    const bridge = makeBridge(ctxMinimal());

    bridge.prefillChangeset('Bâtiment ajouté depuis le cadastre', SOURCE);

    expect(ecrits['comment']).toBe('Bâtiment ajouté depuis le cadastre');
    // Le README annonce le préremplissage de la source sous « Règles de contribution
    // françaises », comme preuve de conformité au code de conduite des éditions
    // automatisées. La spec §4 déclarait bien prefillChangeset(comment, source) ; le
    // paramètre avait disparu à l'implémentation, sans arbitrage.
    expect(ecrits['source']).toBe(SOURCE);
    // iD périme un commentaire trop ancien : oublier commentDate le ferait ignorer en
    // silence (spike du 2026-09-23).
    expect(ecrits['commentDate']).toBeDefined();
    expect(Number(ecrits['commentDate'])).not.toBeNaN();
  });

  it('se rabat sur localStorage, sous la clé non préfixée "comment", quand iD.prefs est absent', () => {
    const bridge = makeBridge(ctxMinimal());

    bridge.prefillChangeset('Bâtiment ajouté depuis le cadastre', SOURCE);

    expect(localStorage.getItem('comment')).toBe('Bâtiment ajouté depuis le cadastre');
    expect(localStorage.getItem('source')).toBe(SOURCE);
    expect(localStorage.getItem('commentDate')).not.toBeNull();
    expect(Number(localStorage.getItem('commentDate'))).not.toBeNaN();
  });
});

describe('onMapMove — plusieurs abonnements sur le même bridge', () => {
  // Revue (tâche 16) : l'overlay (task 15) et le rechargement de commune de mode.ts
  // (task 16) s'abonnent tous deux à onMapMove SUR LE MÊME BRIDGE. Avant ce correctif,
  // les deux partageaient le même espace de nom d3 `move.${ns}` (un par bridge, pas un
  // par abonnement) : le second `.on()` remplaçait silencieusement le premier. Ces
  // tests exercent directement le contrat public d'onMapMove — deux abonnements
  // doivent coexister, et se désabonner de l'un ne doit jamais retirer l'autre.
  const ctxAvecEvenements = () => {
    // Un vrai registre keyed par type.namespace complet, comme d3 : deux clés
    // DIFFÉRENTES coexistent et sont TOUTES DEUX appelées quand on simule 'move'.
    const listeners: Record<string, () => void> = {};
    return {
      map: () => ({
        extent: () => ({ rectangle: () => [-90, -90, 90, 90] }),
        on: (typename: string, cb: () => void) => { listeners[typename] = cb; },
        off: (typename: string) => { delete listeners[typename]; },
      }),
      history: () => ({ intersects: () => [] }),
      graph: () => ({ entity: () => ({ loc: [0, 0] }) }),
      projection: Object.assign((p: unknown) => p, { invert: (p: unknown) => p }),
      perform: () => {},
      enter: () => {},
      container: () => ({}),
      __declencherDeplacement: () => {
        for (const k of Object.keys(listeners)) if (k.startsWith('move.')) listeners[k]!();
      },
    };
  };

  it('deux abonnements distincts reçoivent tous les deux un déplacement de carte', () => {
    const ctx = ctxAvecEvenements();
    const bridge = makeBridge(ctx);

    let appelsA = 0, appelsB = 0;
    bridge.onMapMove(() => { appelsA++; });
    bridge.onMapMove(() => { appelsB++; });

    ctx.__declencherDeplacement();

    expect(appelsA).toBe(1);
    expect(appelsB).toBe(1);
  });

  it('désabonner l’un laisse l’autre fonctionner', () => {
    const ctx = ctxAvecEvenements();
    const bridge = makeBridge(ctx);

    let appelsA = 0, appelsB = 0;
    const desabonnerA = bridge.onMapMove(() => { appelsA++; });
    bridge.onMapMove(() => { appelsB++; });

    desabonnerA();
    ctx.__declencherDeplacement();

    expect(appelsA).toBe(0);
    expect(appelsB).toBe(1);
  });
});

describe('nodesIn — éligibilité des nœuds au recalage', () => {
  // Spec §5 étape 8 : « recaler chaque sommet sur un nœud OSM existant ». L'intention
  // est de recoudre un coin de BÂTIMENT voisin. `nodesNear` ne filtrait rien : un nœud
  // taggué (une adresse, un arbre, du mobilier urbain) ou un sommet de voirie pouvait
  // devenir un sommet du bâtiment créé — ce qui change de fait un objet existant, la
  // seule chose que la v1 promet de ne jamais faire.
  const ctx = (entities: any[]) => ({
    map: () => ({ extent: () => ({ rectangle: () => [-90, -90, 90, 90] }), on: () => {}, off: () => {} }),
    history: () => ({ intersects: () => entities }),
    graph: () => ({ entity: (id: string) => entities.find(e => e.id === id) }),
    projection: Object.assign((p: unknown) => p, { invert: (p: unknown) => p }),
    perform: () => {},
    enter: () => {},
    container: () => ({ node: () => document.createElement('div') }),
  });
  const partout: [[number, number], [number, number]] = [[-1, -1], [1, 1]];

  it('écarte un nœud taggué qui n’appartient à aucun bâtiment', () => {
    const banc = { type: 'node', id: 'n_banc', loc: [0, 0], tags: { amenity: 'bench' } };
    const nu = { type: 'node', id: 'n_nu', loc: [0, 0] };
    const bridge = makeBridge(ctx([banc, nu]));

    expect(bridge.nodesIn(partout).map(n => n.id)).toEqual(['n_nu']);
  });

  it('accepte un nœud taggué s’il est sommet d’une way bâtiment', () => {
    const coin = { type: 'node', id: 'n_coin', loc: [0, 0], tags: { 'addr:housenumber': '12' } };
    const way = { type: 'way', id: 'w1', tags: { building: 'yes' }, nodes: ['n_coin'] };
    const bridge = makeBridge(ctx([coin, way]));

    expect(bridge.nodesIn(partout).map(n => n.id)).toEqual(['n_coin']);
  });

  it('accepte un nœud sommet d’une way membre d’une relation bâtiment', () => {
    const coin = { type: 'node', id: 'n_coin', loc: [0, 0], tags: { 'addr:housenumber': '12' } };
    const way = { type: 'way', id: 'w1', nodes: ['n_coin'] };
    const rel = {
      type: 'relation', id: 'r1', tags: { type: 'multipolygon', building: 'yes' },
      members: [{ type: 'way', id: 'w1', role: 'outer' }],
    };
    const bridge = makeBridge(ctx([coin, way, rel]));

    expect(bridge.nodesIn(partout).map(n => n.id)).toEqual(['n_coin']);
  });

  it('écarte un sommet de voirie, même nu : un bâtiment ne se raccroche pas à une route', () => {
    const sommetRoute = { type: 'node', id: 'n_route', loc: [0, 0] };
    const route = { type: 'way', id: 'w_route', tags: { highway: 'residential' }, nodes: ['n_route'] };
    const bridge = makeBridge(ctx([sommetRoute, route]));

    expect(bridge.nodesIn(partout)).toEqual([]);
  });

  it('filtre sur l’étendue demandée', () => {
    const dedans = { type: 'node', id: 'n_dedans', loc: [0, 0] };
    const dehors = { type: 'node', id: 'n_dehors', loc: [10, 10] };
    const bridge = makeBridge(ctx([dedans, dehors]));

    expect(bridge.nodesIn(partout).map(n => n.id)).toEqual(['n_dedans']);
  });
});

// Contexte iD minimal dont seul le nœud conteneur compte : il sert aux deux lectures
// de DOM du bridge, `surfaceNode()` et `toolbarSlot()`.
const ctxAvecConteneur = (node: unknown) => ({
  map: () => ({ extent: () => ({ rectangle: () => [0, 0, 1, 1] }), on: () => {}, off: () => {} }),
  history: () => ({ intersects: () => [] }),
  graph: () => ({ entity: () => ({ loc: [0, 0] }) }),
  projection: Object.assign((p: unknown) => p, { invert: (p: unknown) => p }),
  perform: () => {},
  enter: () => {},
  container: () => ({ node: () => node }),
});

describe('surfaceNode — une seule origine de projection', () => {
  // I1 : `src/main.ts` faisait `container.querySelector('svg.surface') ?? container` —
  // un sélecteur interne d'iD HORS de src/bridge/ (contre le §4 de la spec), avec un
  // repli MUET qui changeait l'origine des coordonnées sans le dire. La connaissance
  // vit maintenant ici, et le repli se dit en console.
  it('rend la surface de carte quand elle existe, pas la racine de l’éditeur', () => {
    const conteneur = document.createElement('div');
    const surface = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    surface.setAttribute('class', 'surface');
    conteneur.appendChild(surface);

    expect(makeBridge(ctxAvecConteneur(conteneur)).surfaceNode()).toBe(surface);
  });

  it('se rabat sur le conteneur EN LE DISANT quand aucune surface n’est trouvée', () => {
    const espion = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const conteneur = document.createElement('div');
      const bridge = makeBridge(ctxAvecConteneur(conteneur));

      expect(bridge.surfaceNode()).toBe(conteneur);
      // Le repli change l'origine des coordonnées : il doit être lisible en console,
      // pas deviné à l'écran.
      expect(espion).toHaveBeenCalledWith(expect.stringContaining('surface'));
    } finally {
      espion.mockRestore();
    }
  });
});

describe('buildingsNear — bâtiments en multipolygone (I5)', () => {
  // Un bâtiment à cour intérieure est cartographié en relation `multipolygon` : ses
  // tags sont sur la RELATION, jamais sur ses ways. Le filtre `e.tags?.building` les
  // manquait donc tous — et ce sont exactement les bâtiments que le greffon refuse côté
  // cadastre (géométrie à trou), donc ceux que quelqu'un a tracés à la main. Créer un
  // doublon par-dessus est la seule chose que la v1 promet de ne jamais faire.
  const sommets: Record<string, { loc: [number, number] }> = {
    a: { loc: [0, 0] }, b: { loc: [1, 0] }, c: { loc: [1, 1] }, d: { loc: [0, 1] },
    e: { loc: [0.2, 0.2] }, f: { loc: [0.8, 0.2] }, g: { loc: [0.8, 0.8] }, h: { loc: [0.2, 0.8] },
  };
  const ctx = (entities: any[]) => ({
    map: () => ({ extent: () => ({ rectangle: () => [-90, -90, 90, 90] }), on: () => {}, off: () => {} }),
    history: () => ({ intersects: () => entities }),
    graph: () => ({ entity: (id: string) => sommets[id] }),
    projection: Object.assign((p: unknown) => p, { invert: (p: unknown) => p }),
    perform: () => {},
    enter: () => {},
    container: () => ({ node: () => document.createElement('div') }),
  });
  const partout: [[number, number], [number, number]] = [[-1, -1], [2, 2]];

  const contour = { type: 'way', id: 'w_outer', nodes: ['a', 'b', 'c', 'd', 'a'] };
  const cour = { type: 'way', id: 'w_inner', nodes: ['e', 'f', 'g', 'h', 'e'] };
  const relation = {
    type: 'relation', id: 'r1', tags: { type: 'multipolygon', building: 'yes' },
    members: [
      { type: 'way', id: 'w_outer', role: 'outer' },
      { type: 'way', id: 'w_inner', role: 'inner' },
    ],
  };

  it('voit le contour extérieur d’un bâtiment dont les tags sont sur la relation', () => {
    const bridge = makeBridge(ctx([contour, cour, relation]));
    expect(bridge.buildingsNear(partout).map(b => b.id)).toContain('w_outer');
  });

  it('ignore les ways de rôle `inner` : une cour n’est pas du bâti', () => {
    // Les inclure ferait refuser un bâtiment légitime construit DANS la cour.
    const bridge = makeBridge(ctx([contour, cour, relation]));
    expect(bridge.buildingsNear(partout).map(b => b.id)).not.toContain('w_inner');
  });

  it('ignore une relation qui n’est pas un bâtiment', () => {
    const site = {
      type: 'relation', id: 'r2', tags: { type: 'multipolygon', landuse: 'meadow' },
      members: [{ type: 'way', id: 'w_outer', role: 'outer' }],
    };
    const bridge = makeBridge(ctx([contour, site]));
    expect(bridge.buildingsNear(partout)).toEqual([]);
  });

  it('rend une voie fermée `area=yes` comme une surface', () => {
    const pelouse = { type: 'way', id: 'w_s', tags: { area: 'yes' }, nodes: ['a', 'b', 'c', 'd', 'a'] };
    const bridge = makeBridge(ctx([pelouse]));
    expect(bridge.buildingsNear(partout).map(b => [b.id, b.kind])).toEqual([['w_s', 'surface']]);
  });

  it('rend le contour d’une relation piscine (et pas sa cour) comme une piscine', () => {
    const piscine = {
      type: 'relation', id: 'r3', tags: { type: 'multipolygon', leisure: 'swimming_pool' },
      members: [
        { type: 'way', id: 'w_outer', role: 'outer' },
        { type: 'way', id: 'w_inner', role: 'inner' },
      ],
    };
    const bridge = makeBridge(ctx([contour, cour, piscine]));
    expect(bridge.buildingsNear(partout).map(b => [b.id, b.kind])).toEqual([['w_outer', 'piscine']]);
  });
});

// Le chien de garde de src/main.ts : si captureContext() ne se résout jamais (iD a
// changé la forme de son namespace, coreContext() n'est plus jamais appelé), le
// premier `await` du script restait bloqué pour toujours, en silence — le mode de
// rupture le plus probable, et jusqu'ici le seul à ne rien dire du tout en console.
// src/main.ts n'est pas restructuré pour être testable (IIFE de haut niveau sur les
// globales du navigateur) ; cette logique de course l'a été, en l'extrayant ici.
describe('raceCaptureAgainstTimeout', () => {
  function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>(r => { resolve = r; });
    return { promise, resolve };
  }

  it('se résout avec le contexte capturé quand la capture aboutit avant le délai', async () => {
    vi.useFakeTimers();
    try {
      const { promise, resolve } = deferred<unknown>();
      const outcome = raceCaptureAgainstTimeout(promise, 8000);
      resolve({ marker: 'ctx' });
      await expect(outcome).resolves.toEqual({ status: 'captured', context: { marker: 'ctx' } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('n’attend pas tout le délai quand la capture aboutit tout de suite', async () => {
    vi.useFakeTimers();
    try {
      const { promise, resolve } = deferred<unknown>();
      resolve({ marker: 'immediat' });
      // Aucun vi.advanceTimersByTimeAsync ici : si la résolution obtenue dépendait du
      // minuteur plutôt que de la capture elle-même, cet await resterait bloqué et le
      // test échouerait par timeout — la preuve recherchée, pas une reformulation de
      // l'implémentation.
      const outcome = await raceCaptureAgainstTimeout(promise, 8000);
      expect(outcome).toEqual({ status: 'captured', context: { marker: 'immediat' } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('se résout en « timed-out » si le délai s’écoule avant que la capture aboutisse', async () => {
    vi.useFakeTimers();
    try {
      const { promise } = deferred<unknown>(); // ne se résout jamais
      const outcomePromise = raceCaptureAgainstTimeout(promise, 8000);
      await vi.advanceTimersByTimeAsync(8000);
      await expect(outcomePromise).resolves.toEqual({ status: 'timed-out' });
    } finally {
      vi.useRealTimers();
    }
  });

  // Garde contre une fausse alerte : une capture qui finit par aboutir APRÈS que le
  // délai a déjà tranché ne doit ni changer le verdict déjà rendu, ni lever quoi que
  // ce soit. C'est exactement la garantie dont src/main.ts a besoin pour ne jamais
  // journaliser « désactivé » puis, juste après, agir comme si la capture avait
  // réussi.
  it('une capture qui aboutit après le délai n’altère plus le verdict déjà rendu', async () => {
    vi.useFakeTimers();
    try {
      const { promise, resolve } = deferred<unknown>();
      const outcomePromise = raceCaptureAgainstTimeout(promise, 8000);
      await vi.advanceTimersByTimeAsync(8000);
      await expect(outcomePromise).resolves.toEqual({ status: 'timed-out' });

      resolve({ marker: 'trop-tard' });
      await vi.advanceTimersByTimeAsync(0);

      await expect(outcomePromise).resolves.toEqual({ status: 'timed-out' });
    } finally {
      vi.useRealTimers();
    }
  });
});

// Troisième lancement réel : le chien de garde de capture s'arme dans TOUT document qui
// matche `@match`, y compris `/edit` — le document parent qui ne fait qu'héberger
// l'iframe `/id` où vit réellement iD (spike du 2026-09-23). Sans distinction, `/edit`
// atteignait l'échéance à CHAQUE chargement de l'éditeur et affichait le message de
// rupture structurelle destiné à un VRAI échec de capture. `looksLikeIdDocument`
// distingue les deux documents par une marque HTML, pas par l'URL (voir le
// raisonnement complet dans src/bridge/capture.ts).
describe('looksLikeIdDocument — distinguer le document qui héberge réellement iD', () => {
  // Construit un document jsdom isolé (pas le `document` global partagé entre tests) à
  // partir d'un corps HTML complet, pour éviter qu'un test qui « ressemble » à
  // l'éditeur ne soit en fait qu'un div isolé sans rien autour — le genre de fixture
  // qui passerait même si l'implémentation cherchait le mauvais élément.
  const documentAvec = (bodyHtml: string): Document => {
    const doc = document.implementation.createHTMLDocument('osm.org');
    doc.body.innerHTML = bodyHtml;
    return doc;
  };

  it('reconnaît le document qui porte la marque de l’éditeur iD, même noyée dans une page complète', () => {
    // Reproduit la forme rapportée par le spike pour `id.html.erb` (barre d'outils,
    // panneau latéral, script du bundle) — pas juste le div isolé dont
    // getElementById aurait trivialement besoin.
    const doc = documentAvec(`
      <header class="site-header"><nav>OpenStreetMap</nav></header>
      <div id="id-container">
        <div class="main-content active">
          <div id="content" class="content">
            <div class="main-map"></div>
          </div>
        </div>
      </div>
      <script src="/assets/id-71d5cb28.js"></script>
    `);

    expect(looksLikeIdDocument(doc)).toBe(true);
  });

  it('ne reconnaît pas une page osm.org ordinaire (changeset, profil...) sans cette marque', () => {
    // Forme plausible d'une page de changeset : du contenu, une barre de navigation,
    // mais jamais le conteneur d'iD — c'est le document `/edit` (et toute autre page
    // du site) de la vraie régression rapportée.
    const doc = documentAvec(`
      <header class="site-header"><nav>OpenStreetMap</nav></header>
      <div id="content">
        <div class="changeset">
          <h2>Changeset nº 123456</h2>
          <div class="changeset-details"></div>
        </div>
      </div>
    `);

    expect(looksLikeIdDocument(doc)).toBe(false);
  });

  it('ne se laisse pas abuser par un identifiant qui ressemble sans être exact', () => {
    // Une classe (pas un id) du même nom, et un id voisin mais distinct : si
    // l'implémentation faisait une recherche de sous-chaîne sur le HTML plutôt qu'un
    // vrai getElementById('id-container'), ces deux décoys la feraient mordre.
    const doc = documentAvec(`
      <div class="id-container">pas le bon attribut</div>
      <div id="id-container-preview">id voisin, pas exact</div>
    `);

    expect(looksLikeIdDocument(doc)).toBe(false);
  });

  it('ne lève jamais, même sur un objet qui n’expose pas getElementById', () => {
    const pasUnDocument = {} as unknown as Document;
    expect(() => looksLikeIdDocument(pasUnDocument)).not.toThrow();
    expect(looksLikeIdDocument(pasUnDocument)).toBe(false);
  });
});

// I1 (le retour) : le premier correctif avait fait dire à surfaceNode() son repli en
// console, mais rien n'empêchait encore d'appeler surfaceNode() avant que
// `iD.coreContext().containerNode(container).init()` (l'amorçage réel d'osm.org) n'ait
// fini de construire la carte — captureContext() résout dès l'appel de coreContext(),
// PAS après .init(). waitForSurface() est l'attente bornée qui ferme cette porte-là.
describe('waitForSurface — attendre que la carte d’iD ait fini de s’initialiser', () => {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const uneSurface = (): SVGElement => {
    const el = document.createElementNS(SVG_NS, 'svg');
    el.setAttribute('class', 'surface');
    return el as unknown as SVGElement;
  };

  it('résout tout de suite (true) quand la surface est déjà là', async () => {
    const conteneur = document.createElement('div');
    conteneur.appendChild(uneSurface());

    // Délai volontairement long : si l'implémentation attendait quand même le
    // minuteur au lieu de constater tout de suite que la surface existe déjà, ce
    // test resterait bloqué et échouerait par timeout — la preuve recherchée.
    await expect(waitForSurface(conteneur, 30000)).resolves.toBe(true);
  });

  it('résout (true) quand la surface apparaît après un court délai, sans attendre l’échéance', async () => {
    const conteneur = document.createElement('div');
    const debut = Date.now();

    setTimeout(() => conteneur.appendChild(uneSurface()), 20);

    // Échéance large (2000 ms) par rapport au délai réel d'apparition (20 ms) : si la
    // résolution ne venait que du minuteur plutôt que du MutationObserver, ce test
    // mesurerait une latence proche de 2000 ms plutôt que de quelques dizaines de ms.
    await expect(waitForSurface(conteneur, 2000)).resolves.toBe(true);
    expect(Date.now() - debut).toBeLessThan(1000);
  });

  it('résout (false) une fois l’échéance passée, si la surface n’apparaît jamais', async () => {
    vi.useFakeTimers();
    try {
      const conteneur = document.createElement('div'); // ne recevra jamais de surface
      const outcome = waitForSurface(conteneur, 5000);
      await vi.advanceTimersByTimeAsync(5000);
      await expect(outcome).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // Garantie « jamais lever » : un conteneur qui n'est pas un Element interrogeable
  // (capture avortée, forme inattendue) ne doit ni lever de façon synchrone au moment
  // de l'appel, ni faire rejeter la promesse — seulement se rabattre sur le délai.
  it('ne lève jamais et finit par résoudre (false) si le conteneur n’est pas interrogeable', async () => {
    vi.useFakeTimers();
    try {
      let outcome!: Promise<boolean>;
      expect(() => { outcome = waitForSurface(undefined, 5000); }).not.toThrow();
      await vi.advanceTimersByTimeAsync(5000);
      await expect(outcome).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // Ni fuite : l'observateur DOM posé sur le conteneur d'iD (qui, lui, survit toute la
  // session d'édition) doit être démonté dès que waitForSurface a tranché — succès ou
  // échéance — jamais laissé actif derrière une réponse déjà rendue.
  it('déconnecte son MutationObserver dès qu’il a tranché, succès ou échéance', async () => {
    const disconnectEspion = vi.spyOn(MutationObserver.prototype, 'disconnect');
    try {
      const conteneurSucces = document.createElement('div');
      const succes = waitForSurface(conteneurSucces, 2000);
      setTimeout(() => conteneurSucces.appendChild(uneSurface()), 10);
      await expect(succes).resolves.toBe(true);
      expect(disconnectEspion).toHaveBeenCalledTimes(1);

      vi.useFakeTimers();
      const conteneurEchec = document.createElement('div');
      const echec = waitForSurface(conteneurEchec, 5000);
      await vi.advanceTimersByTimeAsync(5000);
      await expect(echec).resolves.toBe(false);
      expect(disconnectEspion).toHaveBeenCalledTimes(2);
    } finally {
      disconnectEspion.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('cadastreVisible — trois réponses, pas deux', () => {
  // `context.background()` est la seule primitive lue par le projet que le spike n'a
  // PAS vérifiée en navigateur. D'où le troisième état, `null` : « je ne sais pas ».
  // Il conditionne le raccourci Ctrl, qui n'a aucune affordance visible — le traiter
  // comme « oui » armerait un déclencheur invisible n'importe où.
  const source = (id: string, nom?: string) => ({ id, name: () => nom ?? id });
  const ctxAvecFond = (bg: unknown) => ({
    ...ctxAvecConteneur(document.createElement('div')),
    background: () => bg,
  });

  it('reconnaît le cadastre en fond de carte', () => {
    const bridge = makeBridge(ctxAvecFond({
      baseLayerSource: () => source('fr.cadastre', 'Cadastre (France)'),
      overlayLayerSources: () => [],
    }));

    expect(bridge.cadastreVisible()).toBe(true);
  });

  it('reconnaît le cadastre en calque superposé', () => {
    // Le cadastre est proposé des deux façons dans l'index d'imagerie d'iD : ne
    // regarder que le fond de carte raterait l'usage le plus courant, le calque
    // par-dessus une ortho.
    const bridge = makeBridge(ctxAvecFond({
      baseLayerSource: () => source('Bing', 'Bing aerial imagery'),
      overlayLayerSources: () => [source('fr.cadastre.2024', 'Cadastre 2024')],
    }));

    expect(bridge.cadastreVisible()).toBe(true);
  });

  it('reconnaît sur le nom seul, id illisible', () => {
    // Correspondance sur le nom ET l'identifiant : l'index d'imagerie est un dépôt
    // tiers qui renomme ses entrées, un identifiant figé ici se périmerait en silence.
    const bridge = makeBridge(ctxAvecFond({
      baseLayerSource: () => ({ id: 'x-42', name: () => 'Plan cadastral informatisé' }),
      overlayLayerSources: () => [],
    }));

    expect(bridge.cadastreVisible()).toBe(true);
  });

  it('rend false quand aucune source ne parle de cadastre', () => {
    const bridge = makeBridge(ctxAvecFond({
      baseLayerSource: () => source('Bing', 'Bing aerial imagery'),
      overlayLayerSources: () => [source('osm-gps', 'Traces GPS')],
    }));

    expect(bridge.cadastreVisible()).toBe(false);
  });

  it('rend null — jamais false — quand background() est absent', () => {
    const bridge = makeBridge(ctxAvecConteneur(document.createElement('div')));

    // Distinction porteuse : `false` désarme le raccourci sur un état connu, `null`
    // le supprime entièrement et le dit en console.
    expect(bridge.cadastreVisible()).toBeNull();
  });

  it('rend null quand background() n’a pas la forme attendue', () => {
    expect(makeBridge(ctxAvecFond({})).cadastreVisible()).toBeNull();
    expect(makeBridge(ctxAvecFond(null)).cadastreVisible()).toBeNull();
  });

  it('rend null quand la lecture jette', () => {
    const bridge = makeBridge(ctxAvecFond({
      baseLayerSource: () => { throw new Error('boum'); },
    }));

    expect(bridge.cadastreVisible()).toBeNull();
  });

  it('juge sur l’id quand le nom jette', () => {
    const bridge = makeBridge(ctxAvecFond({
      baseLayerSource: () => ({ id: 'fr.cadastre', name: () => { throw new Error('boum'); } }),
      overlayLayerSources: () => [],
    }));

    expect(bridge.cadastreVisible()).toBe(true);
  });
});

describe('onMapMove — se désabonner d’une carte d3, qui n’a pas d’off', () => {
  // Constaté en navigateur : `c.map().off is not a function`, jeté à CHAQUE
  // désactivation du mode. La carte d'iD est un dispatch d3 : on s'y désabonne en
  // réassignant `null` au même `type.namespace`, il n'y a pas d'`off`. Le try/catch
  // qui entourait l'abonnement donnait une fausse assurance — la fermeture de
  // désabonnement s'exécute plus tard, en dehors de sa portée.
  const ctxD3 = () => {
    const listeners: Record<string, (() => void) | null> = {};
    return {
      map: () => ({
        extent: () => ({ rectangle: () => [-90, -90, 90, 90] }),
        // Convention d3 stricte : `on(type, null)` désabonne, et il n'existe PAS d'off.
        on: (typename: string, cb: (() => void) | null) => { listeners[typename] = cb; },
      }),
      history: () => ({ intersects: () => [] }),
      graph: () => ({ entity: () => ({ loc: [0, 0] }) }),
      projection: Object.assign((p: unknown) => p, { invert: (p: unknown) => p }),
      perform: () => {},
      enter: () => {},
      container: () => ({}),
      __declencherDeplacement: () => {
        for (const [k, cb] of Object.entries(listeners)) if (k.startsWith('move.')) cb?.();
      },
    };
  };

  it('se désabonne sans jeter, et le callback cesse d’être appelé', () => {
    const ctx = ctxD3();
    const bridge = makeBridge(ctx);
    let appels = 0;
    const desabonner = bridge.onMapMove(() => { appels++; });

    ctx.__declencherDeplacement();
    expect(appels).toBe(1);

    expect(() => desabonner()).not.toThrow();
    ctx.__declencherDeplacement();
    expect(appels).toBe(1);
  });

  it('se désabonner deux fois reste inoffensif', () => {
    const ctx = ctxD3();
    const desabonner = makeBridge(ctx).onMapMove(() => {});

    desabonner();
    // Le mode peut se désactiver après que l'overlay s'est déjà détruit : un
    // désabonnement ne doit jamais casser son appelant.
    expect(() => desabonner()).not.toThrow();
  });
});

describe('createBuilding — les entités d’iD sont des classes', () => {
  // Constaté en navigateur, au premier clic : « class constructors must be invoked
  // with 'new' ». Les entités d'iD (osmNode, osmWay) sont des classes ES ; ses
  // fabriques historiques (actionAddEntity, modeSelect) restent de simples fonctions,
  // qu'il serait faux d'appeler avec `new`. On ne devine pas : on demande à chaque
  // fabrique ce qu'elle est.
  const ctxSimple = () => ({
    map: () => ({ extent: () => ({ rectangle: () => [-90, -90, 90, 90] }), on: () => {} }),
    history: () => ({ intersects: () => [] }),
    graph: () => ({ entity: () => ({ loc: [0, 0] }) }),
    projection: Object.assign((p: unknown) => p, { invert: (p: unknown) => p }),
    perform: vi.fn(),
    enter: vi.fn(),
    container: () => ({}),
  });

  const carre: [number, number][] = [[5, 5], [6, 5], [6, 6], [5, 6], [5, 5]];

  it('instancie avec new des fabriques qui sont des classes', () => {
    const ctx = ctxSimple();
    class OsmNode { id = 'n1'; constructor(public props: unknown) {} }
    class OsmWay { id = 'w1'; constructor(public props: unknown) {} }
    (globalThis as any).iD = {
      osmNode: OsmNode,
      osmWay: OsmWay,
      actionAddEntity: (e: unknown) => e,
      modeSelect: () => ({}),
    };

    try {
      expect(() => makeBridge(ctx).createBuilding(carre, { building: 'yes' },
        [null, null, null, null])).not.toThrow();
      expect(ctx.perform).toHaveBeenCalledOnce();
      expect(ctx.enter).toHaveBeenCalledOnce();
    } finally {
      delete (globalThis as any).iD;
    }
  });

  it('appelle sans new des fabriques qui sont des fonctions', () => {
    const ctx = ctxSimple();
    const vues: string[] = [];
    (globalThis as any).iD = {
      // Une fabrique historique refuse `new` si elle est appelée comme constructeur
      // sur un objet qu'elle n'attend pas — et surtout, `new` sur une fabrique qui
      // rend une valeur primitive rendrait l'objet vide au lieu de cette valeur.
      osmNode: (props: unknown) => { vues.push('osmNode'); return { id: 'n1', props }; },
      osmWay: (props: unknown) => { vues.push('osmWay'); return { id: 'w1', props }; },
      actionAddEntity: (e: unknown) => { vues.push('action'); return e; },
      modeSelect: () => { vues.push('modeSelect'); return {}; },
    };

    try {
      makeBridge(ctx).createBuilding(carre, { building: 'yes' }, [null, null, null, null]);
      expect(vues).toContain('osmNode');
      expect(vues).toContain('modeSelect');
    } finally {
      delete (globalThis as any).iD;
    }
  });

  it('avec des trous, crée une relation multipolygone en une seule transaction', () => {
    const ctx = ctxSimple();
    let n = 0;
    (globalThis as any).iD = {
      osmNode: (p: any) => ({ id: `n${++n}`, ...p }),
      osmWay: (p: any) => ({ id: `w${++n}`, ...p }),
      osmRelation: (p: any) => ({ id: `r${++n}`, ...p }),
      actionAddEntity: (e: unknown) => e,
      modeSelect: (_c: unknown, ids: string[]) => ({ ids }),
    };
    const cour: [number, number][] = [[5.2, 5.2], [5.4, 5.2], [5.4, 5.4], [5.2, 5.4], [5.2, 5.2]];
    try {
      makeBridge(ctx).createBuilding(carre, { building: 'yes', source: 's' },
        [null, null, null, null], [], [{ ring: cour, reused: [null, null, null, null] }]);

      expect(ctx.perform).toHaveBeenCalledOnce();
      const actions = (ctx.perform.mock.calls[0] as any[]).filter(a => a && typeof a === 'object');
      const voies = actions.filter(a => a.nodes);
      const relation = actions.find(a => a.members)!;
      expect(voies).toHaveLength(2);
      expect(voies.every(v => Object.keys(v.tags).length === 0)).toBe(true);
      expect(relation.tags).toEqual({ type: 'multipolygon', building: 'yes', source: 's' });
      expect(relation.members.map((m: any) => m.role)).toEqual(['outer', 'inner']);
      expect((ctx.enter.mock.calls[0] as any[])[0].ids).toEqual([relation.id]);
    } finally {
      delete (globalThis as any).iD;
    }
  });

  it('réutilise les nœuds existants d’un trou au lieu d’en créer', () => {
    const ctx = ctxSimple();
    let n = 0;
    (globalThis as any).iD = {
      osmNode: (p: any) => ({ id: `n${++n}`, ...p }),
      osmWay: (p: any) => ({ id: `w${++n}`, ...p }),
      osmRelation: (p: any) => ({ id: `r${++n}`, ...p }),
      actionAddEntity: (e: unknown) => e,
      modeSelect: () => ({}),
    };
    const cour: [number, number][] = [[5.2, 5.2], [5.4, 5.2], [5.4, 5.4], [5.2, 5.4], [5.2, 5.2]];
    try {
      makeBridge(ctx).createBuilding(carre, { building: 'yes' }, [null, null, null, null], [],
        [{ ring: cour, reused: ['nA', 'nB', null, null] }]);
      const actions = (ctx.perform.mock.calls[0] as any[]).filter(a => a && typeof a === 'object');
      const noeuds = actions.filter(a => a.loc);
      // 4 nœuds extérieurs + 2 nœuds de trou nouveaux (les deux autres sont réutilisés)
      expect(noeuds).toHaveLength(6);
      const trou = actions.filter(a => a.nodes)[1];
      expect(trou.nodes.slice(0, 2)).toEqual(['nA', 'nB']);
    } finally {
      delete (globalThis as any).iD;
    }
  });

  it('sans trou, garde une seule voie taguée et aucune relation', () => {
    const ctx = ctxSimple();
    (globalThis as any).iD = {
      osmNode: (p: any) => ({ id: 'n', ...p }),
      osmWay: (p: any) => ({ id: 'w', ...p }),
      osmRelation: () => { throw new Error('pas de relation attendue'); },
      actionAddEntity: (e: unknown) => e,
      modeSelect: () => ({}),
    };
    try {
      expect(() => makeBridge(ctx).createBuilding(carre, { building: 'yes' },
        [null, null, null, null])).not.toThrow();
      const actions = (ctx.perform.mock.calls[0] as any[]).filter(x => x && typeof x === 'object');
      const voies = actions.filter(x => x.nodes);
      expect(voies).toHaveLength(1);
      expect(voies[0].tags).toEqual({ building: 'yes' });
    } finally {
      delete (globalThis as any).iD;
    }
  });
});

describe('createBuilding — coudre le mur d’un voisin, en une seule transaction', () => {
  // Choix assumé par l'utilisateur : le greffon modifie désormais un objet existant
  // pour que le mur mitoyen soit réellement partagé. Deux exigences en découlent —
  // utiliser l'action d'iD qui coud (actionAddMidpoint, qui ajoute le nœud ET le
  // splice dans toutes les voies portant l'arête), et ne faire qu'un seul perform,
  // faute de quoi Ctrl+Z défairait la couture et la création séparément.
  const ctxSimple = () => ({
    map: () => ({ extent: () => ({ rectangle: () => [-90, -90, 90, 90] }), on: () => {} }),
    history: () => ({ intersects: () => [] }),
    graph: () => ({ entity: () => ({ loc: [0, 0] }) }),
    projection: Object.assign((p: unknown) => p, { invert: (p: unknown) => p }),
    perform: vi.fn(),
    enter: vi.fn(),
    container: () => ({}),
  });

  const carre: [number, number][] = [[5, 5], [6, 5], [6, 6], [5, 6], [5, 5]];

  const iDavecTraces = () => {
    const midpoints: unknown[] = [];
    let compteur = 0;
    (globalThis as any).iD = {
      osmNode: (props: any) => ({ id: `n${++compteur}`, ...props }),
      osmWay: (props: any) => ({ id: 'w1', ...props }),
      actionAddEntity: (e: unknown) => e,
      actionAddMidpoint: (mid: unknown, node: unknown) => { midpoints.push({ mid, node }); return mid; },
      modeSelect: () => ({}),
    };
    return midpoints;
  };

  it('insère le nœud dans l’arête désignée plutôt que de le poser à côté', () => {
    const ctx = ctxSimple();
    const midpoints = iDavecTraces();
    try {
      makeBridge(ctx).createBuilding(carre, { building: 'yes' }, [null, null, null, null],
        [{ wayId: 'w100', edge: ['n100', 'n101'] }, null, null, null]);

      expect(midpoints).toHaveLength(1);
      expect((midpoints[0] as any).mid.edge).toEqual(['n100', 'n101']);
      // Une seule transaction : création et couture s'annulent ensemble.
      expect(ctx.perform).toHaveBeenCalledOnce();
    } finally {
      delete (globalThis as any).iD;
    }
  });

  it('sans insertion, ne touche à aucun objet existant', () => {
    const ctx = ctxSimple();
    const midpoints = iDavecTraces();
    try {
      makeBridge(ctx).createBuilding(carre, { building: 'yes' }, [null, null, null, null]);

      expect(midpoints).toHaveLength(0);
      expect(ctx.perform).toHaveBeenCalledOnce();
    } finally {
      delete (globalThis as any).iD;
    }
  });
});

// Échec intermittent observé en réel (Firefox + Violentmonkey) : « Ctrl ne fait rien »,
// avec en console « le contexte iD n'a jamais été capturé (8 s écoulées) ». osm.org
// n'appelle `iD.coreContext()` qu'UNE fois, dans son écouteur DOMContentLoaded, et ne
// garde le contexte que dans une fermeture (app/assets/javascripts/id.js). Un script
// injecté après cet écouteur arrive trop tard pour toujours : le piège est posé, mais
// plus personne n'appellera coreContext(). Ce n'est pas une rupture des internes d'iD,
// et le message ne doit pas le laisser croire.
describe('injecteApresAmorcage — le script est-il arrivé après l’appel de coreContext() ?', () => {
  it('non tant que le document est encore en cours d’analyse', () => {
    expect(injecteApresAmorcage('loading')).toBe(false);
  });

  it('oui dès que DOMContentLoaded est passé', () => {
    expect(injecteApresAmorcage('interactive')).toBe(true);
    expect(injecteApresAmorcage('complete')).toBe(true);
  });
});

// Constaté en réel : dans l'iframe `/id`, Violentmonkey injecte en retard à CHAQUE
// chargement (même après rechargement : iD.js en cache, l'amorçage n'en va que plus
// vite), alors que le cadre principal `/edit` est toujours injecté en `loading`. Le
// cadre principal, de même origine, pose donc le piège sur la fenêtre de l'iframe
// pendant qu'elle se charge, et y dépose le contexte capturé : le script de l'iframe,
// même tardif, le reprend.
describe('captureContext sur une autre fenêtre, et dépôt du contexte', () => {
  const nouvelleFenetre = (): Window & Record<string, any> => {
    const f = document.createElement('iframe');
    document.body.appendChild(f);
    return f.contentWindow as Window & Record<string, any>;
  };

  it('piège `iD` sur la fenêtre cible, pas sur la sienne', async () => {
    const win = nouvelleFenetre();
    const promise = captureContext(win);
    const faux = { marker: 'iframe' };
    win.iD = { coreContext: () => faux };
    expect((globalThis as any).iD).toBeUndefined();
    expect(win.iD.coreContext()).toBe(faux);
    await expect(promise).resolves.toBe(faux);
  });

  it('le contexte déposé avant l’arrivée du script est repris aussitôt', async () => {
    const win = nouvelleFenetre();
    const faux = { marker: 'deja-la' };
    deposerContexte(win, faux);
    expect(contexteDejaDepose(win)).toBe(true);
    await expect(contexteDepose(win)).resolves.toBe(faux);
  });

  it('le contexte déposé après l’arrivée du script est attendu', async () => {
    const win = nouvelleFenetre();
    expect(contexteDejaDepose(win)).toBe(false);
    const promise = contexteDepose(win);
    const faux = { marker: 'plus-tard' };
    deposerContexte(win, faux);
    await expect(promise).resolves.toBe(faux);
  });

  it('le dépôt n’est pas une propriété énumérable de la fenêtre', () => {
    const win = nouvelleFenetre();
    deposerContexte(win, {});
    expect(Object.prototype.propertyIsEnumerable.call(win, Symbol.for('sb-osm/contexte-iD'))).toBe(false);
  });

  // Constaté en réel (Synchronous page mode) : les deux cadres sont injectés à temps et
  // posent chacun leur piège sur la fenêtre de l'iframe. Le second s'abstenait (un
  // accesseur existait déjà) et ne résolvait jamais ; aucune capture n'aboutissait.
  it('deux pièges sur la même fenêtre capturent tous les deux, quel que soit l’ordre', async () => {
    const win = nouvelleFenetre();
    const premier = captureContext(win);
    const second = captureContext(win);
    const faux = { marker: 'les-deux' };
    win.iD = { coreContext: () => faux };
    expect(win.iD.coreContext()).toBe(faux);
    await expect(premier).resolves.toBe(faux);
    await expect(second).resolves.toBe(faux);
  });

  it('le second piège reprend l’accesseur tant qu’iD n’est pas affecté', () => {
    // Le script de l'iframe, arrivé à temps, remplace le piège posé depuis le cadre
    // principal par le sien, du même royaume que la page : le chemin éprouvé.
    const win = nouvelleFenetre();
    void captureContext(win);
    const avant = Object.getOwnPropertyDescriptor(win, 'iD')!.set;
    void captureContext(win);
    expect(Object.getOwnPropertyDescriptor(win, 'iD')!.set).not.toBe(avant);
  });

  it('un piège arrivé après l’affectation d’iD s’abonne sans masquer le namespace', async () => {
    const win = nouvelleFenetre();
    const premier = captureContext(win);
    const faux = { marker: 'apres' };
    win.iD = { coreContext: () => faux, version: '2.30.0' };
    const second = captureContext(win);
    expect(win.iD.version).toBe('2.30.0');
    expect(win.iD.coreContext()).toBe(faux);
    await expect(premier).resolves.toBe(faux);
    await expect(second).resolves.toBe(faux);
  });

  it('respecte l’accesseur `iD` d’un tiers', () => {
    const win = nouvelleFenetre();
    const get = () => 'tiers';
    Object.defineProperty(win, 'iD', { get, configurable: true });
    void captureContext(win);
    expect(Object.getOwnPropertyDescriptor(win, 'iD')!.get).toBe(get);
    expect(etatPiege(win)).toBe('tiers');
  });

  it('dit où en est le piège, pour le diagnostic d’une capture manquée', () => {
    const win = nouvelleFenetre();
    expect(etatPiege(win)).toBe('absent');
    void captureContext(win);
    expect(etatPiege(win)).toBe('pose');
    win.iD = { coreContext: () => ({}) };
    expect(etatPiege(win)).toBe('iD-affecte');
    win.iD.coreContext();
    expect(etatPiege(win)).toBe('coreContext-appele');
  });
});

describe('mondeExecution — le script voit-il la vraie fenêtre de la page ?', () => {
  it('isolé quand le gestionnaire le déclare', () => {
    expect(mondeExecution({}, { injectInto: 'content' })).toBe('isole');
  });

  it('isolé quand `window` est la vue filtrée d’un script de contenu Firefox', () => {
    // Constaté en réel : `typeof iD` y vaut « undefined » alors que l'éditeur tourne.
    expect(mondeExecution({ wrappedJSObject: {} }, undefined)).toBe('isole');
  });

  it('page quand le gestionnaire le déclare et que rien ne le contredit', () => {
    expect(mondeExecution({}, { injectInto: 'page' })).toBe('page');
  });

  it('inconnu sans indice (Tampermonkey, tests)', () => {
    expect(mondeExecution({}, undefined)).toBe('inconnu');
  });
});

describe('surveillerIframeId — poser le piège depuis le cadre principal', () => {
  type DocFactice = { readyState: DocumentReadyState; location: { pathname: string }; defaultView: unknown };
  const cadre = (iframe: { contentDocument: DocFactice | null } | null) =>
    ({ getElementById: (id: string) => (id === 'id-embed' ? iframe : null) }) as unknown as Document;

  it('piège la fenêtre de l’iframe `/id` tant qu’elle se charge', async () => {
    vi.useFakeTimers();
    try {
      const vue = {};
      const iframe = { contentDocument: null as DocFactice | null };
      const capturer = vi.fn(() => new Promise<unknown>(() => {}));
      const resultat = surveillerIframeId(cadre(iframe), capturer, 1000);
      await vi.advanceTimersByTimeAsync(20);
      expect(capturer).not.toHaveBeenCalled();
      // about:blank d'abord : jamais piégé, ce n'est pas l'éditeur.
      iframe.contentDocument = { readyState: 'complete', location: { pathname: 'blank' }, defaultView: {} };
      await vi.advanceTimersByTimeAsync(20);
      expect(capturer).not.toHaveBeenCalled();
      iframe.contentDocument = { readyState: 'loading', location: { pathname: '/id' }, defaultView: vue };
      await vi.advanceTimersByTimeAsync(20);
      expect(capturer).toHaveBeenCalledWith(vue);
      await expect(resultat).resolves.toBe('piege');
    } finally {
      vi.useRealTimers();
    }
  });

  it('signale une iframe `/id` déjà chargée quand il la voit : trop tard pour piéger', async () => {
    vi.useFakeTimers();
    try {
      const iframe = { contentDocument: { readyState: 'interactive', location: { pathname: '/id' }, defaultView: {} } as DocFactice };
      const capturer = vi.fn(() => new Promise<unknown>(() => {}));
      const resultat = surveillerIframeId(cadre(iframe), capturer, 1000);
      await vi.advanceTimersByTimeAsync(20);
      await expect(resultat).resolves.toBe('trop-tard');
      expect(capturer).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('abandonne sans bruit quand aucune iframe d’iD n’apparaît', async () => {
    vi.useFakeTimers();
    try {
      const resultat = surveillerIframeId(cadre(null), vi.fn(), 1000);
      await vi.advanceTimersByTimeAsync(1100);
      await expect(resultat).resolves.toBe('absente');
    } finally {
      vi.useRealTimers();
    }
  });

  // Le rechargement de l'iframe (bridge/relance.ts) ne sert que si quelqu'un piège le
  // NOUVEAU document : le script de l'iframe, lui, arrive à nouveau trop tard.
  it('piège à nouveau l’iframe rechargée, sans reprendre l’ancien document pour le nouveau', async () => {
    vi.useFakeTimers();
    try {
      const ancienne = new EventTarget();
      const nouvelle = new EventTarget();
      const iframe = { contentDocument: { readyState: 'complete', location: { pathname: '/id' }, defaultView: ancienne } as DocFactice };
      const capturer = vi.fn(() => new Promise<unknown>(() => {}));
      const signaler = vi.fn();
      const resultat = surveillerIframeId(cadre(iframe), capturer, 1000, { signaler });
      await expect(resultat).resolves.toBe('trop-tard');

      ancienne.dispatchEvent(new Event('pagehide'));
      await vi.advanceTimersByTimeAsync(20); // l'ancien document est encore là pendant le déchargement
      expect(signaler).not.toHaveBeenCalled();

      iframe.contentDocument = { readyState: 'loading', location: { pathname: '/id' }, defaultView: nouvelle };
      await vi.advanceTimersByTimeAsync(20);
      expect(capturer).toHaveBeenCalledWith(nouvelle);
      expect(signaler).toHaveBeenCalledWith('piege');
    } finally {
      vi.useRealTimers();
    }
  });

  it('dépose avec le dépôt fourni (monde isolé)', async () => {
    vi.useFakeTimers();
    try {
      const vue = {};
      const iframe = { contentDocument: { readyState: 'loading', location: { pathname: '/id' }, defaultView: vue } as DocFactice };
      const deposer = vi.fn();
      await surveillerIframeId(cadre(iframe), () => Promise.resolve('ctx'), 1000, { deposer });
      await vi.advanceTimersByTimeAsync(0);
      expect(deposer).toHaveBeenCalledWith(vue, 'ctx');
    } finally {
      vi.useRealTimers();
    }
  });

  it('dépose dans l’iframe le contexte capturé', async () => {
    vi.useFakeTimers();
    try {
      const f = document.createElement('iframe');
      document.body.appendChild(f);
      const vue = f.contentWindow!;
      const faux = { marker: 'capture' };
      const iframe = { contentDocument: { readyState: 'loading', location: { pathname: '/id' }, defaultView: vue } as DocFactice };
      await surveillerIframeId(cadre(iframe), () => Promise.resolve(faux), 1000);
      await vi.advanceTimersByTimeAsync(0);
      await expect(contexteDepose(vue)).resolves.toBe(faux);
    } finally {
      vi.useRealTimers();
    }
  });
});

// Constaté en réel (Firefox, iD 2.43.1, piège posé par le cadre principal) : le contexte
// arrivait à makeBridge AVANT `init()`, qui seul pose `graph`, `perform`… (`void 0`
// jusque-là). Le greffon se désactivait sur « graph manquant ».
describe('attendreInitialisation — le contexte capturé avant init()', () => {
  const PRIMS = ['map', 'history', 'graph', 'projection', 'perform', 'enter', 'container'];
  const contexteComplet = (): Record<string, unknown> =>
    Object.fromEntries(PRIMS.map(k => [k, () => undefined]));

  it('résout true tout de suite quand le contexte est déjà initialisé', async () => {
    await expect(attendreInitialisation(contexteComplet(), 30000)).resolves.toBe(true);
  });

  it('attend que init() pose graph et perform, sans aller jusqu’à l’échéance', async () => {
    const ctx = contexteComplet();
    ctx.graph = undefined;
    ctx.perform = undefined;
    const debut = Date.now();
    setTimeout(() => { ctx.graph = () => 'g'; ctx.perform = () => 'p'; }, 20);
    await expect(attendreInitialisation(ctx, 2000)).resolves.toBe(true);
    expect(Date.now() - debut).toBeLessThan(1000);
  });

  it('résout false à l’échéance si le contexte ne s’initialise jamais', async () => {
    const ctx = contexteComplet();
    ctx.graph = undefined;
    await expect(attendreInitialisation(ctx, 50)).resolves.toBe(false);
  });

  it('ne lève jamais sur un contexte qui n’est pas un objet', async () => {
    await expect(attendreInitialisation(null, 30)).resolves.toBe(false);
  });
});
