---
date: 2026-12-21
id: DEC-2026-12-21-scan-ami-v1-13-0
titre: Vérification rapide par scan ISBN-13 chez un ami (v1.13.0)
statut: actif
remplace: []
supprime: []
---

# DEC-2026-12-21-scan-ami-v1-13-0 — Vérification rapide par scan ISBN-13 chez un ami (`v1.13.0`)

## Contexte
- Pour éviter d’offrir un doublon en librairie, Mathieu a souhaité pouvoir scanner un livre directement depuis l’onglet *Mes amis* ou depuis la bibliothèque partagée d’un ami afin de savoir instantanément s’il le possède déjà.
- Aucune migration SQL n’est nécessaire (`0001 → 0019` inchangé) ; passage direct en PROD validé par Mathieu (évolution 100 % additive en lecture seule sur la collection de l’ami).

## Décisions structurantes retenues

1. **Endpoint serveur dédié en lecture seule (`GET /api/social/share/:token/check-isbn/:isbn`) :**
   - Protégé par le jeton secret révocable `PUB-...` et le rate-limiter `shareViewLimiter`.
   - Réutilise `ingestionService.resolveIsbns` avec `action: 'preview'` et `skipActivityLog: true` afin de ne **jamais** écrire dans la bibliothèque ni dans le journal d’activité de l’ami, tout en détectant les autres éditions et les intégrales couvrant le tome scanné.
   - **DTO explicite strictement expurgé :** zéro `shelfId`, zéro note de lecture, zéro nom d’emprunteur (`isLent` booléen uniquement) et `giftReservation = null` si le visiteur appartient au foyer propriétaire (anti-spoiler cadeau préservé).

2. **Interface DRY & réservation cadeau directe :**
   - Nouveau composant `FriendQuickCheckModal.vue` réutilisant `CameraBarcodeModal` + `BaseModal`, avec verdict clair (*Possédé*, *Couvert par intégrale*, *Autre édition*, *Wishlist*, *Non possédé*, *Inconnu*) et bouton direct *Je l’offre (réserver)* / *Annuler ma réservation* quand le livre est dans la wishlist de l’ami.
   - Deux points d’entrée : bouton compact *Scanner* sur chaque carte ami dans `SocialView.vue` (*Mes amis*) et bouton *Vérifier un livre* dans `SharedLibraryBrowser.vue` (`/shared/:token`).

## Alternatives écartées
- **Ajouter `knownIsbns` à toute la réponse `/api/social/share/:token` :** écarté car cela alourdirait la vitrine et ne détecterait pas les autres éditions, intégrales ou livres absents de la bibliothèque de l’ami.
