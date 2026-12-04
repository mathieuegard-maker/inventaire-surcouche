// src/client/router/index.ts
// Routeur SPA Vue Router V2 avec garde d'authentification stricte (cookie HttpOnly via /api/me) + garde Admin.

import { createRouter, createWebHistory } from 'vue-router';
import { useAuthStore } from '../stores/auth.store';

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', redirect: '/dashboard' },
    {
      path: '/login',
      name: 'login',
      component: () => import('../views/LoginView.vue'),
      meta: { publicOnly: true }
    },
    {
      path: '/dashboard',
      name: 'dashboard',
      component: () => import('../views/DashboardView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/check',
      name: 'quick-check',
      component: () => import('../views/DashboardView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/collection',
      name: 'collection',
      component: () => import('../views/CollectionView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/wishlist',
      name: 'wishlist',
      component: () => import('../views/WishlistView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/loans',
      name: 'loans',
      component: () => import('../views/LoansView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/profile',
      name: 'profile',
      component: () => import('../views/ProfileView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/debug',
      name: 'debug',
      component: () => import('../views/DebugCacheView.vue'),
      meta: { requiresAuth: true }
    },
    // Alias de rétrocompatibilité navigation
    { path: '/stats', redirect: { path: '/profile', query: { tab: 'stats' } } },
    { path: '/friends', redirect: { path: '/social', query: { tab: 'friends' } } },
    // Fiches Livres, Édition Couche 3 & alias Création Manuelle vers l'onglet dédié de /scan
    {
      path: '/book/create',
      name: 'book-create',
      redirect: (to) => ({
        path: '/scan',
        query: {
          tab: 'create',
          ...(typeof to.query.isbn === 'string' && to.query.isbn.trim() ? { isbn: to.query.isbn.trim() } : {})
        }
      })
    },
    {
      path: '/book/:bookId/edit',
      name: 'book-edit',
      component: () => import('../views/BookEditView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/book/:bookId',
      name: 'book-detail',
      component: () => import('../views/BookDetailView.vue'),
      meta: { requiresAuth: true }
    },
    // Acquisition 7 onglets (lazy-loaded pour isoler html5-qrcode du bundle principal)
    {
      path: '/scan',
      name: 'scan',
      component: () => import('../views/ScanView.vue'),
      meta: { requiresAuth: true }
    },
    // Séries, Auteurs & Nouveautés
    {
      path: '/series/:seriesId',
      name: 'series-detail',
      component: () => import('../views/SeriesDetailView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/author/:name',
      name: 'author-detail',
      component: () => import('../views/AuthorDetailView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/releases',
      name: 'releases',
      component: () => import('../views/ReleasesView.vue'),
      meta: { requiresAuth: true }
    },
    // Social, Partage Public & Administration (Jalon 7, lazy-loaded)
    {
      path: '/social',
      name: 'social',
      component: () => import('../views/SocialView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/social/detach/:targetUserId',
      name: 'family-detach',
      component: () => import('../views/FamilyDetachView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/shared/:token',
      name: 'public-share',
      component: () => import('../views/PublicShareView.vue')
    },
    {
      path: '/support/:token',
      name: 'support-thread',
      component: () => import('../views/SupportThreadView.vue')
    },
    {
      path: '/admin',
      name: 'admin',
      component: () => import('../views/AdminView.vue'),
      meta: { requiresAuth: true, requiresAdmin: true }
    },
    { path: '/:pathMatch(.*)*', redirect: '/dashboard' }
  ]
});

router.beforeEach(async (to) => {
  const authStore = useAuthStore();
  if (!authStore.isInitialized) {
    await authStore.initSession();
  }

  if (to.meta.requiresAuth && !authStore.isAuthenticated) {
    const query: Record<string, string> = {};
    if (to.fullPath && to.fullPath !== '/dashboard') {
      query.redirect = to.fullPath;
    }
    if (typeof to.query.invite === 'string') query.invite = to.query.invite;
    if (typeof to.query.friend === 'string') query.friend = to.query.friend;
    return { path: '/login', query };
  }

  if (to.meta.requiresAdmin && !authStore.isAdmin) {
    return { path: '/dashboard' };
  }

  if (to.meta.publicOnly && authStore.isAuthenticated) {
    return { path: '/dashboard' };
  }

  return true;
});
