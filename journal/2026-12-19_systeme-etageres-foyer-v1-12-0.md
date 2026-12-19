---
date: 2026-12-19
id: DEC-2026-12-19-etageres-v1-12-0
titre: Système d’étagères hiérarchiques foyer (1–3 niveaux, v1.12.0)
statut: actif
remplace: []
supprime: []
---

# DEC-2026-12-19-etageres-v1-12-0 — Système d’étagères hiérarchiques foyer (`v1.12.0`)

## Contexte
- Le backlog produit prévoyait l’organisation par **Emplacement physique** au sein du foyer.
- La version `v1.12.0` introduit un arbre d’emplacements configurable de 1 à 3 niveaux (par défaut *Pièce › Bibliothèque › Étagère*), itéré en 5 versions `dev` (`v1.12.0-dev.1` → `v1.12.0-dev.5`) et validé sur `dev.mabibliocloud.fr`.

## Décisions structurantes retenues

1. **Modèle relationnel dédié & étanchéité (`migrations/0019_shelves.sql`) :**
   - `libraries.shelf_level_labels_json` stocke 1 à 3 libellés personnalisés (défaut `["Pièce","Bibliothèque","Étagère"]`).
   - Table `shelves` scopée par foyer (`library_id`), contrainte `CHECK (level BETWEEN 1 AND 3)`, unicité `(library_id, COALESCE(parent_id, ''), lower(name))`.
   - Colonnes `library_books.shelf_id` (`ON DELETE SET NULL`) et `library_books.shelf_updated_at` séparées de `overrides_json` afin qu’un reset Couche 3 ne supprime jamais l’emplacement physique d’un livre et que la synchro offline `SET_SHELF` reste LWW indépendante.
   - **Confidentialité absolue :** strictement privé au foyer (`library_id`), jamais exposé aux amis ni dans `/api/social/share/:token`.

2. **Logique métier & sécurité (`ShelfRepository` / `ShelfService` / `/api/library/shelves/*`) :**
   - Suppression sécurisée sans perte de livres (`mode: 'clear' | 'move'`, refus de déplacement vers la sous-branche supprimée).
   - Réduction de profondeur sécurisée (`overflowMode: 'reject' | 'promote' | 'clear'`).
   - Attribution par lot (`POST /api/library/shelves/batch`) sur livres (`bookIds`) et/ou séries entières (`seriesIds`, limitée aux tomes possédés et incluant les livres privés manuels du foyer via `listBooksBySeriesId(sid, libraryId)`).
   - Export CSV/JSON enrichi des colonnes d’emplacement ; miroir local IndexedDB v2 (`mirror_shelves`) et helper `toPlainClone()` pour prévenir tout `DataCloneError` lié aux `Proxy` réactifs Vue 3 lors des écritures Dexie.

3. **UX validée sur `dev` :**
   - **Mon Profil → Étagères** (`ShelvesManagerPanel.vue`) : configuration des niveaux, CRUD arborescent, réordonnancement et lien direct vers les livres non rangés.
   - **Fiche livre (`BookDetailView.vue`) & Édition (`BookEditView.vue`) :** sélecteur en cascade inline dans le bloc personnel (avec case *Appliquer à tous les tomes possédés de la série*), notice explicite pour les tomes couverts par une intégrale (`ownedViaIntegral`) ou non possédés.
   - **Collection (`CollectionView.vue`) & Série (`SeriesDetailView.vue`) :** filtre composite *Étagère* (descendants inclus + *Sans étagère*), action par lot *Ranger…*, bouton *Étagère de la série*, et **4e onglet `Étagères`** (`CollectionShelvesBrowser.vue`) affiché conditionnellement dès qu’au moins une étagère existe.

## Alternatives écartées
- **Stocker l’emplacement dans `overrides_json` :** écarté car une réinitialisation Couche 3 écraserait l’emplacement physique et compliquerait les suppressions/déplacements de branches.
- **Exposer les étagères dans les vitrines publiques `/shared/PUB-...` :** écarté car l’agencement physique du logement est une donnée privée du foyer.
- **Mélanger étagères physiques et listes thématiques :** écarté ; un livre physique a 1 seul emplacement, les *Listes / Étagères libres* multi-appartenance restent un chantier distinct du backlog.
