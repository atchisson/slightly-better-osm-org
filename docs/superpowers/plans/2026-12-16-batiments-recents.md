# Bâtiments récents du cadastre — plan d'implémentation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ctrl + clic crée aussi les bâtiments que la DGFiP a ajoutés depuis le dernier export Etalab, en les lisant au point visé sur son serveur de plan.

**Architecture:** Un module `src/cadastre/recents.ts` interroge `GetFeatureInfo` (GML) et garde en mémoire les bâtiments obtenus par commune. `src/mode.ts` s'en sert en repli quand la composition Etalab rend `aucun-batiment` : aperçu après 250 ms d'immobilité, clic qui crée par le même chemin que les bâtiments Etalab.

**Tech Stack:** TypeScript, vitest (jsdom), esbuild ; aucune dépendance ajoutée.

**Spec:** `docs/superpowers/specs/2026-12-16-batiments-recents-design.md`

## Global Constraints

- URL : `https://www.cadastre.gouv.fr/scpc/<insee>.wms`, `VERSION=1.3`, `CRS=EPSG:4326`, `LAYERS=BU.Building`, `QUERY_LAYERS=BU.Building`, `INFO_FORMAT=application/vnd.ogc.gml`, `FORMAT=image/png`, `STYLES=` ; `BBOX` en ordre lat,lon.
- `fetch` en `GET` simple, sans en-tête ajouté (pas de pré-vérification CORS : l'`OPTIONS` reçoit un 403).
- `gml:posList` est en ordre « lat lon » ; un `Ring` du projet est `[lon, lat][]`, fermé.
- Tags : `buildingTags({ isolatedLight: false, millesime: <année de beginLifespanVersion> })`.
- Délai d'immobilité avant requête : 250 ms.
- Aucune panne ne produit d'`alert` : au plus un `console.warn` par panne distincte.

## Review Focus

- La réponse contient le bâtiment voisin en plus (ou à la place) de celui visé → seul un polygone qui contient le point est retenu. (Tâche 1)
- Réponse HTML d'erreur, 403 « Mire », XML sans membre → `null`, aucune exception. (Tâche 1)
- Le curseur bouge pendant la requête → la réponse tardive n'affiche rien au nouvel endroit. (Tâche 2)
- Ctrl relâché pendant la requête → rien d'affiché, rien de créé. (Tâche 2)
- Changement de commune → les bâtiments en mémoire de l'ancienne ne servent plus (clé par INSEE). (Tâche 1)

---

### Task 1: Lecture des bâtiments récents à la DGFiP

**Files:**
- Create: `src/cadastre/recents.ts`
- Test: `tests/cadastre/recents.test.ts` (environnement node ; GML en chaînes)

**Interfaces:**
- Produces:
  - `interface BatimentRecent { id: string; ring: Ring; holes: Ring[]; annee: string }`
  - `function urlBatimentRecent(insee: string, pt: LonLat): string`
  - `function lireBatimentRecent(gml: string, pt: LonLat): BatimentRecent | null`
  - `interface Recents { enMemoire(insee: string, pt: LonLat): BatimentRecent | null; chercher(insee: string, pt: LonLat, signal?: AbortSignal): Promise<BatimentRecent | null> }`
  - `function createRecents(fetchFn?: typeof fetch): Recents`

- [ ] **Step 1: Tests qui échouent.** GML de référence : la réponse réelle relevée à Chauzon (bâtiment `07061061180818199414435971`, `beginLifespanVersion` `2026-09-30T00:00:00`, `posList` de ce bâtiment), point `[4.36020, 44.49110]`.
  - `urlBatimentRecent('07061', pt)` commence par `https://www.cadastre.gouv.fr/scpc/07061.wms?` et contient `REQUEST=GetFeatureInfo`, `QUERY_LAYERS=BU.Building`, `INFO_FORMAT=application%2Fvnd.ogc.gml` ; sa `BBOX` (lat,lon) contient le point, et `I`/`J` désignent le pixel central.
  - `lireBatimentRecent(gml, pt)` → `id` = le localId, `annee` = `'2026'`, `ring[0]` = `[4.36011481, 44.49109952]` (ordre inversé), anneau fermé, `holes` vide.
  - Deux membres, le premier ne contenant pas le point → rend le second.
  - Membre avec `gml:interior` → `holes` d'une entrée.
  - Point hors de tout membre → `null` ; page HTML Tomcat 400 → `null` ; `''` → `null`.
  - Contour dégénéré (3 points alignés) → `null`.
  - `createRecents(fetch factice)` : `chercher` puis `enMemoire` au même point → même objet, sans second appel ; `enMemoire('07062', pt)` → `null` ; `fetch` qui rejette ou répond `ok: false` → `chercher` rend `null` ; un `AbortSignal` déjà annulé → `null` sans exception.

- [ ] **Step 2:** `npx vitest run tests/cadastre/recents.test.ts` (depuis `C:\…`, lecteur en majuscule) → échec « module introuvable ».

- [ ] **Step 3: Implémenter** `src/cadastre/recents.ts`. Lecture par expressions régulières (pas de `DOMParser` : le module doit tourner dans le monde isolé et sous node) : découper sur `<wfs:member>`, lire `base:localId`, `bu-base:beginLifespanVersion` (4 premiers chiffres), `gml:exterior` et chaque `gml:interior` → `posList`. Nettoyage : `dropCollinear` puis `isDegenerate` (`src/geometry/clean.ts`), test d'appartenance `pointInRing` (`src/geometry/union.ts`) sur l'extérieur hors cours. Emprise de requête : ±0,0003° autour du point, `WIDTH=HEIGHT=101`, `I=J=50`. Mémoire : `Map<insee, BatimentRecent[]>`, `enMemoire` cherche un bâtiment qui contient le point. Pannes : `console.warn('[sb-osm] bâtiments récents indisponibles :', …)` une fois par message distinct.

- [ ] **Step 4:** même commande → tous verts ; `npx tsc --noEmit` → rien.

- [ ] **Step 5: Commit** `feat(cadastre): lire les bâtiments récents sur le serveur de plan de la DGFiP`.

### Task 2: Repli du mode cadastre sur les bâtiments récents

**Files:**
- Modify: `src/mode.ts` (`ModeDeps`, `createMode` : `hoverAt`, `hoverEnd`, `disable`, `clickAt`, `creer`)
- Test: `tests/mode.test.ts` (nouveau `describe('bâtiments récents de la DGFiP')`, minuteurs simulés)
- Modify: `README.md` (section « Bâtiments et piscines depuis le cadastre » : une puce)

**Interfaces:**
- Consumes: `Recents`, `BatimentRecent`, `createRecents` (Tâche 1).
- Produces: `ModeDeps.recents?: Recents` (défaut `createRecents()`).

- [ ] **Step 1: Tests qui échouent** (jeu Etalab `buildDataset('49007', '2025', …)` avec un bâtiment en `carre(0, 0)`, bâtiment récent factice `annee: '2026'` en `carre(0.5, 0.5)`, `recents` factice injecté) :
  - Survol à `[0.5005, 0.5005]` : rien avant 250 ms, `chercher('49007', pt, signal)` appelé une fois à 250 ms, aperçu non vide ensuite.
  - Survol sur le bâtiment Etalab `[0.0005, 0.0005]` : `chercher` jamais appelé.
  - Le curseur part à `[0.9, 0.9]` avant la réponse : le signal de la première requête est annulé, la réponse tardive n'affiche rien.
  - `disable()` avant la réponse : aperçu absent, résolution sans effet.
  - Point déjà en mémoire (`enMemoire` rend le bâtiment) : aperçu immédiat, `chercher` non appelé.
  - Clic sur le bâtiment récent : `createBuilding` reçoit son anneau et `tags.source` se termine par `Mise à jour : 2026` (année du bâtiment, pas le millésime Etalab `2025`).
  - Clic sans aperçu préalable : `chercher` appelé, création à sa résolution si le point est encore dans la vue ; vue déplacée entre-temps → rien.
  - Bâtiment OSM qui couvre déjà le récent (`buildingsNear`) : aperçu en refus, clic → `notify` du message `batiment-existant`, rien créé.
  - `chercher` rend `null` : aucun `notify`, rien créé.

- [ ] **Step 2:** `npx vitest run tests/mode.test.ts` → les nouveaux échouent, les anciens passent.

- [ ] **Step 3: Implémenter.** Dans `creer`, extraire la partie qui suit la composition en `creerContour(forme: { ring: Ring; holes: Ring[]; nature: 'batiment' | 'piscine' | 'surface' }, tags: Record<string, string>, millesime: string, pt: LonLat, exigerDansLaVue: boolean): Promise<void>` : vue, doublon, recalage, insertions, `createBuilding`, préremplissage du changeset — `creer` (Etalab) et le repli récent l'appellent tous deux. `hoverAt` : sur `aucun-batiment`, `enMemoire` d'abord, sinon un minuteur de 250 ms (remis à zéro à chaque survol, annulé avec son `AbortController` par le survol suivant, `hoverEnd` et `disable`) ; la réponse n'est affichée que si le mode est armé et que le dernier point survolé est dans son contour. `clickAt` : sur `aucun-batiment`, bâtiment en mémoire → création directe ; sinon `chercher` puis création avec `exigerDansLaVue = true`.

- [ ] **Step 4:** `npx vitest run` → tout vert ; `npx tsc --noEmit` → rien ; `npm run build` → `dist/slightly-better-osm-org.user.js écrit`.

- [ ] **Step 5:** README, puce : « Bâtiments récents, ajoutés au cadastre depuis le dernier export (hachurés en rouge sur le fond) : lus en direct à la DGFiP. Piscines récentes non prises en charge. »

- [ ] **Step 6: Commit** `feat(mode): créer les bâtiments récents du cadastre en un clic`.
