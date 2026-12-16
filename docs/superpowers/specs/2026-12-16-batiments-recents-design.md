# Bâtiments récents du cadastre — design

Date : 2026-12-16. Complète `2026-09-22-cadastre-id-design.md`.

## Pourquoi

Le fond « Cadastre » d'iD (`tms.cadastre.openstreetmap.fr`) redirige vers le serveur de
plan de la DGFiP (`www.cadastre.gouv.fr/scpc/<insee>.wms`), donc vers le cadastre du
jour. Le greffon, lui, lit l'export Etalab, trimestriel. Les bâtiments ajoutés depuis le
dernier export s'affichent hachurés en rouge sur le fond, mais Ctrl n'en montre rien et le
clic ne crée rien. Exemple : Chauzon (07061), parcelle 266, bâtiment daté du 2026-09-30,
export du 2026-09-01. On veut les créer en un clic, comme les autres.

## Constats (vérifiés le 2026-12-16)

- `GetFeatureInfo` sur la couche `BU.Building`, en `application/vnd.ogc.gml`, rend le
  contour exact (`gml:posList`, ordre lat lon, EPSG:4326), un identifiant
  (`base:localId`) et une date (`bu-base:beginLifespanVersion`). Pas de distinction
  dur / léger.
- Réponse `Access-Control-Allow-Origin: *` : lisible depuis la page iD par un `GET` simple.
- Le serveur n'interroge qu'un point à la fois : pas de chargement par commune.
- Les piscines récentes (hachurées en bleu) sont dans `DETAIL_TOPO`, déclarée non
  interrogeable : hors de portée.
- Un `OPTIONS` reçoit un 403 « Mire » (filtre anti-robots) : toute panne doit rester
  silencieuse pour l'éditeur.

## Approches

1. **Interroger la DGFiP au point visé, en repli des données Etalab** — retenue.
2. Attendre l'export suivant : ne règle rien d'ici là.
3. BD TOPO de l'IGN : ce n'est pas le cadastre (autre tracé, autre source à attribuer).

## Comportement

- Ctrl maintenu, si la composition Etalab rend `aucun-batiment` sous le curseur et que le
  curseur reste immobile 250 ms, le greffon interroge la DGFiP au point. Un nouveau
  mouvement annule la requête en cours.
- Un bâtiment trouvé dont le contour contient le point s'affiche en aperçu, avec le même
  contrôle de doublon que les autres (refus si un bâtiment OSM le couvre déjà).
- Le clic crée ce bâtiment : recalage sur les nœuds OSM voisins et insertion dans les
  murs voisins, comme pour un bâtiment Etalab. Un clic sans aperçu préalable interroge
  la DGFiP puis crée si le point est toujours dans la vue.
- Une même maison n'est demandée qu'une fois : les bâtiments obtenus sont gardés en
  mémoire pour la commune, et un point déjà couvert par l'un d'eux ne relance rien.
- Tags : ceux d'un bâtiment ordinaire (`building=yes`, `source=… Mise à jour : AAAA`),
  l'année venant de la date du bâtiment rendue par la DGFiP.
- Panne, refus, réponse illisible : rien affiché, rien créé, une ligne en console.

## Non-objectifs

- Piscines et autres surfaces récentes (couche non interrogeable).
- Rattachement des appentis et des constructions légères (la DGFiP ne dit pas le type).

## Choix laissés au constructeur (pris ici)

- Requête : petite emprise centrée sur le point, pixel central interrogé ; seul un
  polygone contenant le point est retenu.
- Contour nettoyé comme les autres (points colinéaires, contour dégénéré refusé) ;
  intérieurs GML repris comme cours (multipolygone).
- Commune interrogée : celle du jeu de données chargé.
- Code dans un module dédié `src/cadastre/recents.ts`, injecté dans `createMode` pour
  les tests.
