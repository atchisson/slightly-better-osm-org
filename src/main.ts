import {
  captureContext, makeBridge, raceCaptureAgainstTimeout, CAPTURE_TIMEOUT_MS,
  SURFACE_READY_TIMEOUT_MS, INIT_TIMEOUT_MS, DISABLE_HINT, looksLikeIdDocument, makeNavigation,
  injecteApresAmorcage, surveillerIframeId, contexteDepose, contexteDejaDepose, etatPiege,
  mondeExecution, definirNamespaceID, attendreInitialisation, primitivesAbsentes,
} from './bridge/capture';
import {
  outilsFirefox, creerMembrane, captureContextIsole,
  deposerContexteIsole, contexteDejaDeposeIsole, contexteDeposeIsole,
} from './bridge/monde-isole';
import { relancerApresInjectionTardive, oublierRelances, RELANCES_MAX } from './bridge/relance';

function stockageDeSession(): Storage | null {
  try { return window.sessionStorage; } catch { return null; }
}
import { installerOngletPrincipal } from './remote/onglet';
import { createMode } from './mode';
import { createCtrlShortcut } from './ui/shortcut';
import { attachMergeMenu, fusionnerSelection } from './ui/merge-menu';
import { createImproveMode } from './improve/mode';
import { createOverlay } from './ui/overlay';
import { BUILD } from './meta';
import type { LonLat } from './geometry/types';

const log = (...a: unknown[]) => console.log('[sb-osm]', ...a);

/** URL du cadre principal (`/edit`), repli sur le document courant si `top` est illisible. */
function hrefDuCadrePrincipal(): string {
  try { return window.top!.location.href; } catch { return window.location.href; }
}

/** Page d'où le cadre principal a été ouvert (MapRoulette), repli sur le document courant. */
function referentDuCadrePrincipal(): string {
  try { return window.top!.document.referrer; } catch { return document.referrer; }
}

// Tout premier acte du script, avant le moindre `await` — voir le spike du
// 2026-09-23 (spike/probe.user.js), qui journalisait son injection en tout premier
// pour cette même raison, et qui est resté diagnosticable dès le premier essai grâce
// à ça. Sans cette ligne, un script qui ne tourne jamais dans un document donné et un
// script qui tourne mais reste bloqué sur la capture (voir le chien de garde plus bas)
// sont indiscernables : silence dans les deux cas. iD tourne dans une iframe servie à
// `/id` ; le script cible aussi `/edit` (le document parent). Savoir dans lequel des
// deux ce point a été atteint est le premier réflexe de débogage.
// `readyState` est lu ici, avant tout `await` : c'est lui qui dit si osm.org a déjà
// appelé coreContext() quand le script arrive (voir injecteApresAmorcage).
const etatInjection = document.readyState;
// Fourni par le gestionnaire de userscripts (Violentmonkey y déclare `injectInto`), même
// sous `@grant none` ; absent des tests.
declare const GM_info: unknown;
const monde = mondeExecution(window, typeof GM_info === 'undefined' ? undefined : GM_info);
log('injecté —', location.pathname,
  window === window.top ? '(cadre principal)' : '(iframe)', '· document', etatInjection,
  '· monde', monde, '· build', BUILD);

// Monde isolé de l'extension (Firefox : la CSP d'osm.org y relègue Violentmonkey) :
// `window` n'y est qu'une vue filtrée de la page, qui masque `iD`. Avec les outils de
// Firefox, on parle quand même à la page, à travers une membrane (bridge/monde-isole.ts).
// Sans eux, rien n'est possible : inutile d'attendre le chien de garde pour finir sur un
// faux diagnostic de rupture d'iD.
const isole = monde === 'isole';
const outils = isole ? outilsFirefox(window) : null;
const membrane = outils ? creerMembrane(outils) : null;
if (outils && membrane) {
  definirNamespaceID(() => membrane.sortir(outils.page.iD));
  if (window !== window.top) log('monde isolé : passage par la page via les outils de Firefox');
} else if (isole && window !== window.top) {
  console.warn(
    "[sb-osm] désactivé : le gestionnaire de userscripts exécute le script dans son monde " +
    "isolé (mode « content »), d'où l'éditeur iD est invisible, et les outils de Firefox " +
    "pour en sortir (wrappedJSObject, exportFunction) sont absents ici.",
  );
}

// Cadre principal (`/edit`) : il est injecté à temps, contrairement à l'iframe `/id` où
// vit l'éditeur. Il pose le piège sur la fenêtre de l'iframe pendant qu'elle se charge
// et y dépose le contexte capturé, que le script de l'iframe reprend s'il arrive trop
// tard pour capturer lui-même (voir surveillerIframeId). Il le refait à chaque
// rechargement de l'iframe (bridge/relance.ts).
//
// Dans le monde isolé de Firefox aussi : c'est là que l'iframe arrive le plus souvent
// trop tard — systématiquement sur une machine qui charge iD vite, où les rechargements
// ne changeaient rien tant que personne ne piégeait le nouveau document. Le piège est
// alors posé dans la page de l'iframe avec les outils de Firefox, et le dépôt passe par
// la page (bridge/monde-isole.ts).
if (window === window.top && (!isole || outils)) {
  const signaler = (resultat: 'piege' | 'trop-tard' | 'absente'): void => {
    if (resultat === 'piege') log("piège posé depuis le cadre principal sur l'iframe de l'éditeur (en cours de chargement)");
    if (resultat === 'trop-tard') {
      log("iframe de l'éditeur déjà chargée quand le cadre principal l'a vue : pas de piège posé");
    }
  };
  const capture = (): void =>
    log("contexte iD capturé depuis le cadre principal, transmis à l'iframe de l'éditeur");

  if (isole) {
    void surveillerIframeId(document, win => {
      const o = outilsFirefox(win);
      if (!o) return new Promise<never>(() => {});
      const m = creerMembrane(o);
      return captureContextIsole(o, m).then(ctx => { capture(); return { o, ctxPage: m.versPage(ctx) }; });
    }, undefined, {
      deposer: (win, r) => deposerContexteIsole(r.o, r.ctxPage, win),
      signaler,
    }).then(signaler);
  } else {
    void surveillerIframeId(document, win => captureContext(win).then(ctx => { capture(); return ctx; }),
      undefined, { signaler }).then(signaler);
  }
}

void (async () => {
  if (isole && !membrane) return; // signalé plus haut, dans l'iframe de l'éditeur

  // Injecté après le DOMContentLoaded de l'éditeur : osm.org a déjà appelé
  // coreContext() et n'a gardé le contexte que dans une fermeture. Seul le dépôt du
  // cadre principal peut encore servir, et il est fait à ce stade s'il doit l'être
  // (pendant l'appel à coreContext(), donc avant toute tâche ultérieure). Sans lui,
  // inutile d'attendre le chien de garde. `#id-container` est déjà analysé ici.
  //
  // Dans le monde isolé de Firefox, le cadre principal ne capture pas (voir plus haut) :
  // une injection tardive de l'iframe n'y a aucun autre recours que le rechargement
  // borné de l'iframe (bridge/relance.ts). Constaté sur la v0.4.2, qui l'avait retiré.
  const dejaDepose = (): boolean =>
    outils ? contexteDejaDeposeIsole(outils) : contexteDejaDepose(window);
  if (injecteApresAmorcage(etatInjection) && looksLikeIdDocument(document) && !dejaDepose()) {
    const essai = relancerApresInjectionTardive(stockageDeSession(), () => location.reload());
    if (essai > 0) {
      console.warn(
        `[sb-osm] script injecté trop tard (document « ${etatInjection} ») : osm.org avait ` +
        `déjà créé le contexte iD. Rechargement de l'éditeur (essai ${essai}/${RELANCES_MAX}).`,
      );
      return;
    }
    console.warn(
      `[sb-osm] désactivé : script injecté trop tard (document « ${etatInjection} ») malgré ` +
      `${RELANCES_MAX} rechargements — osm.org avait déjà créé le contexte iD, qui n'est plus ` +
      "atteignable. Course d'injection du gestionnaire de userscripts, pas une rupture d'iD.",
    );
    return;
  }

  const etatAvant = etatPiege(window);
  if (etatAvant !== 'absent') log('piège sur `iD` trouvé à l’arrivée :', etatAvant);
  const captureEnCours = outils && membrane
    ? Promise.race([captureContextIsole(outils, membrane), contexteDeposeIsole(outils, membrane, window)])
    : Promise.race([captureContext(), contexteDepose(window)]);
  const capture = await raceCaptureAgainstTimeout(captureEnCours, CAPTURE_TIMEOUT_MS);
  if (capture.status === 'timed-out') {
    // Troisième lancement réel : ce chien de garde s'arme dans TOUT document qui
    // matche `@match`, et `window.iD` n'est jamais assigné dans le document `/edit` —
    // iD vit dans l'iframe `/id`, `/edit` ne fait que l'héberger (spike du
    // 2026-09-23). Sans ce test, `/edit` atteignait cette échéance à CHAQUE
    // chargement de l'éditeur et affichait un avertissement de rupture structurelle
    // qui n'en était pas une : un faux positif systématique, sur le document où le
    // greffon n'a jamais eu la moindre chance de tourner. `looksLikeIdDocument`
    // (src/bridge/capture.ts) distingue les deux : seul un document qui porte la
    // marque HTML de l'éditeur (`#id-container`) justifie encore l'avertissement.
    if (!looksLikeIdDocument(document)) {
      // Délibérément `console.log`, pas `console.warn` : rien n'est cassé ici, ce
      // document n'a jamais été candidat. Le dire une fois plutôt que se taire
      // entièrement garde le même bénéfice diagnostique que la ligne d'injection
      // ci-dessus — silence total et « je tourne, je me tais volontairement »
      // doivent rester distinguables en console.
      console.log(
        "[sb-osm] inactif : ce document ne porte pas la marque de l'éditeur iD " +
        "(#id-container absent) ; rien à faire ici, l'éditeur vit dans l'autre cadre.",
      );
      return;
    }
    console.warn(
      `[sb-osm] désactivé : le contexte iD n'a jamais été capturé (${CAPTURE_TIMEOUT_MS / 1000} s ` +
      `écoulées) ; le greffon reste inactif, l'éditeur n'est pas affecté. ${DISABLE_HINT}`,
    );
    // Où la capture a décroché : piège jamais traversé par iD.js (« pose »), iD enveloppé
    // mais coreContext() jamais appelé à travers lui (« iD-affecte »), etc.
    log('diagnostic de capture — piège :', etatPiege(window), '· typeof iD :', typeof (window as { iD?: unknown }).iD,
      '· dépôt du cadre principal :', dejaDepose());
    // Diagnostic seulement : distingue un chargement lent (la capture finit par
    // arriver) d'une capture qui n'arrivera jamais. Le greffon reste désactivé.
    const debut = performance.now();
    void captureEnCours.then(() => console.warn(
      `[sb-osm] le contexte iD est arrivé ${((performance.now() - debut) / 1000 + CAPTURE_TIMEOUT_MS / 1000).toFixed(1)} s ` +
      "après l'injection, au-delà du délai : chargement lent, pas une rupture d'iD.",
    ));
    return;
  }

  // Capture réussie : un futur retard d'injection dans cet onglet repart de zéro.
  oublierRelances(stockageDeSession());

  // Le contexte peut arriver avant `init()`, qui seul pose `graph`, `perform`… (voir
  // attendreInitialisation). À l'échéance, makeBridge nomme la primitive manquante.
  const debutInit = performance.now();
  log(`attente de init() d'iD (jusqu'à ${INIT_TIMEOUT_MS / 1000} s) · primitives absentes :`,
    primitivesAbsentes(capture.context).join(', ') || 'aucune');
  const initOk = await attendreInitialisation(capture.context, INIT_TIMEOUT_MS);
  if (!initOk) {
    console.warn(
      `[sb-osm] init() d'iD n'a pas posé les primitives du contexte en ${INIT_TIMEOUT_MS / 1000} s ` +
      `(attendu ${((performance.now() - debutInit) / 1000).toFixed(1)} s) · absentes : ` +
      `${primitivesAbsentes(capture.context).join(', ')} · document « ${document.readyState} ».`,
    );
  } else {
    log(`init() d'iD passé après ${((performance.now() - debutInit) / 1000).toFixed(1)} s`);
  }

  let bridge;
  try {
    bridge = makeBridge(capture.context);
  } catch (err) {
    console.warn('[sb-osm] désactivé :', (err as Error).message, `— ${DISABLE_HINT}`);
    return;
  }

  // L'amorçage d'osm.org est `iD.coreContext().containerNode(container).init()`, une
  // seule chaîne synchrone. captureContext() résout dès l'appel de coreContext() — AVANT
  // `.init()`. Sans cette attente, tout ce qui suit (mode, écouteurs, bouton) pouvait
  // s'installer avant que la carte n'ait fini de se construire : `surfaceNode()`
  // retombait alors sur son repli container-entier, décalant l'origine de la projection
  // pour toute la session, en silence. Voir bridge/types.ts (whenSurfaceReady) et
  // bridge/capture.ts (waitForSurface) pour le détail. Rien n'est câblé — ni le mode, ni
  // les écouteurs, ni le bouton — avant que ce signal ne soit au vert, exactement comme
  // pour les deux autres chemins de désactivation ci-dessus : si l'attente expire,
  // l'utilisatrice ne voit tout simplement jamais apparaître le bouton.
  log('attente de la surface de carte…');
  const surfaceReady = await bridge.whenSurfaceReady();
  if (!surfaceReady) {
    console.warn(
      "[sb-osm] désactivé : la surface de carte n'est jamais apparue dans le conteneur " +
      `d'iD (${SURFACE_READY_TIMEOUT_MS / 1000} s écoulées) ; le greffon reste inactif, ` +
      `l'éditeur n'est pas affecté. ${DISABLE_HINT}`,
    );
    return;
  }

  // Onglet principal : le premier onglet iD à prendre le verrou reçoit les tâches
  // MapRoulette suivantes, qui s'ouvrent dans de nouveaux onglets puis se ferment (voir
  // src/remote/onglet.ts). Installé une fois la navigation prête : l'onglet principal
  // doit pouvoir exécuter ce qu'on lui transmet. Le cadre principal (`/edit`) et l'iframe
  // `/id` sont de même origine : `window.top` est lisible, et c'est l'URL et le référent
  // du cadre principal — ceux que MapRoulette a produits — qui comptent.
  void installerOngletPrincipal({
    nav: makeNavigation(capture.context, (c, s) => bridge.prefillChangeset(c, s)),
    href: hrefDuCadrePrincipal(),
    referrer: referentDuCadrePrincipal(),
    fermer: () => {
      try { window.top?.close(); } catch { /* fermeture refusée : l'onglet reste ouvert */ }
    },
  });

  const mode = createMode(bridge, { notify: m => window.alert(m) });

  // `bridge.surfaceNode()` et rien d'autre : l'élément dont le coin EST l'origine de
  // `bridge.project()`. Ce fichier faisait auparavant
  // `container.querySelector('svg.surface') ?? container` — un sélecteur interne d'iD
  // hors de `src/bridge/` (contre le §4 de la spec), avec un repli MUET qui changeait
  // l'origine des coordonnées sans rien dire. La connaissance est maintenant dans le
  // bridge, qui dit son repli en console, et l'overlay lit la même source : il ne peut
  // plus y avoir deux origines qui divergent.
  // Relu à CHAQUE usage, jamais gardé : constaté en réel (Firefox, deuxième machine), iD
  // recrée son `svg.surface` après l'attente de whenSurfaceReady. Un nœud saisi ici
  // devenait un SVG mort (0×0, déconnecté) : survol, clic, plus rien n'arrivait. Les
  // écouteurs sont donc posés sur le document et filtrés par la surface COURANTE.
  const surfaceActuelle = (): Element => bridge.surfaceNode();
  const surSurface = (type: string, fn: (e: Event) => void, capture = false): void => {
    document.addEventListener(type, (e) => {
      const t = e.target as Node | null;
      if (t && typeof t.nodeType === 'number' && surfaceActuelle().contains(t)) fn(e);
    }, capture);
  };

  // offsetX/offsetY sont relatifs à e.target, pas forcément à `surface` : dans un SVG,
  // e.target est souvent un élément descendant (un <path>, un <g>...) dont l'origine
  // peut différer de celle de la surface. On mesure donc l'origine de `surface`
  // elle-même via getBoundingClientRect() et on convertit depuis les coordonnées
  // écran absolues (clientX/clientY), qui elles ne dépendent jamais de la cible.
  // Le geste par défaut DÉPLACE le sommet le plus proche vers le curseur, sans seuil
  // de distance : un tracé décalé de dix mètres est le cas courant. Maj bascule vers
  // l'insertion — l'intention se déclare, elle ne se devine pas de la proximité.
  const intentionDe = (e: MouseEvent): 'deplacer' | 'inserer' =>
    e.shiftKey ? 'inserer' : 'deplacer';

  const ecranRelatif = (e: MouseEvent): [number, number] => {
    const rect = surfaceActuelle().getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  };
  const toLonLat = (e: MouseEvent): LonLat => bridge.invert(ecranRelatif(e));

  // Amélioration de tracé — étape 1 : viser et montrer, sans rien modifier.
  //
  // `Ctrl` sert aux deux modes, et la COUCHE AFFICHÉE les sépare : fond cadastre, il
  // arme la création ; hors fond cadastre et avec une voie sélectionnée, il arme la
  // visée. Les deux conditions s'excluent par construction, donc aucune ambiguïté à
  // lever à l'exécution — et le mode actif se lit sur l'écran, pas dans une notice.
  //
  // Cette règle résout au passage un cas que la proximité du curseur n'aurait pas
  // réglé : après chaque création, le greffon sélectionne la voie produite. Une voie
  // est donc sélectionnée au moment précis où l'on veut en créer une autre — mais le
  // fond cadastre est toujours là, donc Ctrl continue d'armer la création.
  const cibleOverlay = createOverlay(bridge);
  const improve = createImproveMode({
    selectedWays: () => bridge.selectedWays(),
    project: p => bridge.project(p),
    showTarget: (loc, kind, partage) => cibleOverlay.showTarget(loc, kind, partage),
    hideTarget: () => cibleOverlay.hideTarget(),
    showPreview: ring => cibleOverlay.show(ring, 'ok'),
    hidePreview: () => cibleOverlay.hide(),
    moveNode: (id, loc) => bridge.moveNode(id, loc),
    insertNodeOnEdge: (edge, loc) => bridge.insertNodeOnEdge(edge, loc),
    nodeIsShared: id => bridge.nodeIsShared(id),
    invert: ecran => bridge.invert(ecran),
  });
  createCtrlShortcut({
    isEnabled: () => improve.isEnabled(),
    allowed: () => bridge.cadastreVisible() === false && bridge.selectedWays().length === 1,
    setArmed: on => (on ? improve.enable() : improve.disable()),
  });

  let frame = 0;
  surSurface('mousemove', (e) => {
    const ev = e as MouseEvent;
    if (!improve.isEnabled() && !mode.isEnabled()) return;
    // Un seul étranglement par image pour les deux modes : `mousemove` dépasse
    // allègrement 60 Hz, et viser une route de 2 000 sommets la reprojette en entier
    // (0,15 ms mesurées) — à chaque événement, ça finit par se voir.
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      // Maj maintenue : insérer un nœud plutôt que déplacer le plus proche.
      if (improve.isEnabled()) improve.hoverAt(ecranRelatif(ev), intentionDe(ev));
      if (mode.isEnabled()) mode.hoverAt(toLonLat(ev));
    });
  });

  // Le curseur qui quitte la carte est un des chemins de sortie de l'overlay (voir
  // src/mode.ts) : sans ce signal, le dernier contour survolé resterait affiché,
  // pointant vers un endroit que le curseur a quitté.
  document.addEventListener('mouseout', (e) => {
    const s = surfaceActuelle();
    const t = e.target as Node | null;
    const vers = e.relatedTarget as Node | null;
    // `mouseleave` ne bubble pas : on lit `mouseout`, et on ignore les passages entre
    // descendants de la surface.
    if (!t || typeof t.nodeType !== 'number' || !s.contains(t)) return;
    if (vers && typeof vers.nodeType === 'number' && s.contains(vers)) return;
    improve.hoverEnd();
    if (!mode.isEnabled()) return;
    cancelAnimationFrame(frame);
    mode.hoverEnd();
  });

  // La correction de tracé agit au POINTERDOWN, pas au clic.
  //
  // iD change la sélection dès l'enfoncement du bouton : au moment où un écouteur de
  // `click` s'exécute, la voie visée est déjà désélectionnée, `selectedWays()` rend
  // une liste vide, et il ne se passe rien. Constaté en session — l'aperçu marchait,
  // puisqu'il vit au survol, mais le clic restait sans effet.
  //
  // `preventDefault()` sur `pointerdown` supprime normalement les événements souris
  // de compatibilité qui suivent. « Normalement » ne suffit pas ici : on retient
  // explicitement le `mousedown` et le `click` qui pourraient malgré tout arriver,
  // sans quoi iD désélectionnerait la voie juste après qu'on l'a corrigée.
  let traite = false;
  surSurface('pointerdown', (e) => {
    const ev = e as PointerEvent;
    if (!improve.isEnabled()) return;
    if (!improve.clickAt(ecranRelatif(ev), intentionDe(ev))) return;
    traite = true;
    ev.preventDefault();
    ev.stopPropagation();
  }, true);

  for (const type of ['mousedown', 'click'] as const) {
    surSurface(type, (e) => {
      if (!traite) return;
      if (type === 'click') traite = false;
      e.preventDefault();
      e.stopPropagation();
    }, true);
  }

  // Diagnostic : où meurent les clics ? Écouteurs en capture sur la fenêtre, donc avant
  // ceux d'iD ; ils ne parlent que si Ctrl est enfoncé ou le mode armé.
  for (const type of ['pointerdown', 'pointerup', 'click'] as const) {
    window.addEventListener(type, (e) => {
      const ev = e as MouseEvent;
      if (!ev.ctrlKey && !mode.isEnabled()) return;
      const cible = ev.target as Element | null;
      log(`${type} · Ctrl : ${ev.ctrlKey} · mode armé : ${mode.isEnabled()} · sur la carte : ${!!cible && surfaceActuelle().contains(cible)} · cible : ${cible?.tagName ?? '?'}`);
      if (type === 'click') {
        const chaine = (n: Element | null): string => {
          const p: string[] = [];
          for (let i = 0; n && i < 6; i++, n = n.parentElement) p.push(`${n.tagName.toLowerCase()}${n.id ? '#' + n.id : ''}${n.getAttribute('class') ? '.' + n.getAttribute('class')!.split(/\s+/).join('.') : ''}`);
          return p.join(' < ');
        };
        const surface = surfaceActuelle();
        const r = surface.getBoundingClientRect();
        log('diagnostic clic · cible :', chaine(cible), '· surface écoutée :', chaine(surface),
          `· ${Math.round(r.width)}×${Math.round(r.height)} · connectée : ${surface.isConnected}`,
          `· même document : ${!!cible && cible.ownerDocument === surface.ownerDocument}`,
          `· svg.surface dans ce document : ${document.querySelectorAll('svg.surface').length}`);
      }
    }, true);
  }

  surSurface('click', (e) => {
    if (traite || !mode.isEnabled()) {
      if ((e as MouseEvent).ctrlKey) log(`clic ignoré · mode armé : ${mode.isEnabled()} · pris par l'amélioration de tracé : ${traite}`);
      return;
    }
    log('clic reçu en mode cadastre', toLonLat(e as MouseEvent));
    void mode.clickAt(toLonLat(e as MouseEvent));
  });

  // Le raccourci Ctrl est le SEUL déclencheur du greffon : il n'y a pas de bouton.
  // Maintenir Ctrl arme le mode le temps de l'appui, et seulement quand une couche
  // cadastre est affichée dans iD.
  //
  // Cette condition n'a rien à voir avec l'exactitude du tracé : la géométrie vient de
  // l'API GeoJSON du cadastre, jamais de la couche affichée, et le greffon produirait
  // le même bâtiment sur un fond satellite. Ce qu'elle garantit, c'est que
  // l'utilisatrice REGARDE la source qu'elle trace — ce qu'on exige d'un déclencheur
  // sans affordance visible.
  //
  // `cadastreVisible()` rend `null` quand `context.background()` n'a pas la forme
  // attendue. Tant qu'un bouton existait, ce cas se contentait de retirer le
  // raccourci ; maintenant qu'il est l'unique porte d'entrée, l'impossibilité de lire
  // la couche désactive le greffon entier — et le dit, plutôt que de laisser une
  // interface muette qui a l'air de fonctionner.
  if (bridge.cadastreVisible() === null) {
    console.warn(
      "[sb-osm] désactivé : impossible de lire la couche de fond affichée " +
      "(context.background() absent ou de forme inattendue). Le raccourci Ctrl est le " +
      `seul déclencheur du greffon et ne peut pas s'armer sans elle. ${DISABLE_HINT}`,
    );
    return;
  }

  createCtrlShortcut({
    isEnabled: () => mode.isEnabled(),
    // Relu à chaque appui : la couche s'allume et s'éteint en cours de session.
    allowed: () => bridge.cadastreVisible() === true,
    setArmed: on => (on ? mode.enable() : mode.disable()),
  });

  // Fusion de deux bâtiments sélectionnés — un bâtiment à cheval sur deux parcelles
  // est découpé en deux par le cadastre alors que c'est un seul bâtiment. Deux
  // chemins, une seule logique : l'entrée de menu contextuel, greffée sur le menu
  // d'iD quand il a la forme attendue, et un raccourci clavier qui, lui, ne dépend
  // d'aucun interne d'iD. Le raccourci n'est pas un pis-aller : c'est la garantie que
  // la fonction reste atteignable si iD renomme ses classes.
  attachMergeMenu(bridge, { notify: m => window.alert(m) });
  document.addEventListener('keydown', (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.key.toLowerCase() !== 'f') return;
    if (bridge.selectedBuildings().length !== 2) return;   // pas pour nous
    e.preventDefault();
    const message = fusionnerSelection(bridge);
    if (message) window.alert(message);
  });

  // Sans bouton, cette ligne est la seule chose qui dise comment déclencher le
  // greffon. Elle nomme donc le geste, pas seulement son état.
  log('prêt — Ctrl sur fond cadastre : créer un bâtiment ou une piscine ; Ctrl hors fond cadastre, une voie sélectionnée : déplacer le sommet le plus proche vers le curseur (Maj : insérer un nœud) ; deux bâtiments sélectionnés : clic droit « Fusionner en une seule voie », ou Alt+F');
})();
