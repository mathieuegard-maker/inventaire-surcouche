// src/server/routes/social.routes.ts
// Routes Social : Foyer (join, regenerate), Amis (list/add/remove), Vitrine /share/:token & Réservations Cadeaux anti-spoiler.

import { Hono, type MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import { zValidator } from '@hono/zod-validator';
import {
  addFriendSchema,
  detachFamilyMemberSchema,
  joinFamilySchema,
  regenerateTokenSchema,
  updateFamilyPolicySchema
} from '../../shared/schemas';
import { SESSION_COOKIE_NAME, type AppVariables } from '../middleware/auth.middleware';
import { createRateLimitMiddleware } from '../middleware/rate-limit.middleware';
import type { AuthService } from '../services/auth.service';
import type { SecurityMonitorService } from '../services/security-monitor.service';
import type { SocialService } from '../services/social.service';

export function createSocialRoutes(deps: {
  socialService: SocialService;
  authService: AuthService;
  requireAuth: MiddlewareHandler<{ Variables: AppVariables }>;
  rateLimitEnabled?: boolean;
  securityMonitor?: SecurityMonitorService;
}) {
  const router = new Hono<{ Variables: AppVariables }>();
  const rlEnabled = deps.rateLimitEnabled ?? false;
  const onBlocked = (info: { clientIp: string; route: string; scope: string; count: number }) => {
    deps.securityMonitor?.recordEvent({
      eventType: 'SOCIAL_TOKEN_BRUTEFORCE',
      severity: 'high',
      clientIp: info.clientIp,
      route: info.route,
      details: { scope: info.scope, count: info.count }
    });
  };
  const shareViewLimiter = createRateLimitMiddleware({
    scope: 'social_share_view',
    maxRequests: 60,
    windowMs: 15 * 60 * 1000,
    enabled: rlEnabled,
    onBlocked
  });
  const tokenJoinLimiter = createRateLimitMiddleware({
    scope: 'social_token_join',
    maxRequests: 15,
    windowMs: 15 * 60 * 1000,
    enabled: rlEnabled,
    onBlocked
  });

  // Aperçu public minimal d'une invitation Foyer ou Ami (prénom de l'inviteur + nom du foyer, zéro donnée sensible)
  router.get('/invite-preview', shareViewLimiter, (c) => {
    const inviteCode = c.req.query('invite') || undefined;
    const friendToken = c.req.query('friend') || undefined;
    const preview = deps.socialService.getInvitePreview({ inviteCode, friendToken });
    return c.json({ ok: true, preview });
  });

  // Vitrine partagée via jeton secret PUB-... (détection optionnelle de session pour anti-spoiler & réservations)
  router.get('/share/:token', shareViewLimiter, (c) => {
    const token = c.req.param('token');
    const rawSession = getCookie(c, SESSION_COOKIE_NAME);
    const viewerAuth = rawSession ? deps.authService.resolveSessionByRawToken(rawSession) : null;
    const shared = deps.socialService.getSharedLibraryByToken(token, viewerAuth);
    return c.json({ ok: true, shared });
  });

  // Vérification rapide par scan ISBN-13 face à la bibliothèque d'un ami (lecture seule, anti-spoiler)
  router.get('/share/:token/check-isbn/:isbn', shareViewLimiter, async (c) => {
    const token = c.req.param('token');
    const isbn = c.req.param('isbn');
    const rawSession = getCookie(c, SESSION_COOKIE_NAME);
    const viewerAuth = rawSession ? deps.authService.resolveSessionByRawToken(rawSession) : null;
    const result = await deps.socialService.checkIsbnForSharedLibrary(token, isbn, viewerAuth);
    c.header('Cache-Control', 'no-store');
    return c.json({ ok: true, result });
  });

  // Réservation cadeau (strictement réservée aux amis inscrits et connectés hors foyer)
  router.post('/share/:token/reserve/:bookId', deps.requireAuth, (c) => {
    const auth = c.get('auth')!;
    const token = c.req.param('token');
    const bookId = c.req.param('bookId');
    const res = deps.socialService.reserveGift({
      token,
      bookId,
      viewerUserId: auth.userId,
      viewerLibraryId: auth.libraryId
    });
    return c.json({ ok: true, ...res }, 201);
  });

  router.delete('/share/:token/reserve/:bookId', deps.requireAuth, (c) => {
    const auth = c.get('auth')!;
    const token = c.req.param('token');
    const bookId = c.req.param('bookId');
    const res = deps.socialService.cancelGiftReservation({
      token,
      bookId,
      viewerUserId: auth.userId,
      viewerLibraryId: auth.libraryId
    });
    return c.json({ ok: true, ...res });
  });

  // Foyer & Codes
  router.post('/family/join', deps.requireAuth, tokenJoinLimiter, zValidator('json', joinFamilySchema), (c) => {
    const auth = c.get('auth')!;
    const { inviteCode } = c.req.valid('json');
    const joined = deps.socialService.joinFamily(auth.userId, inviteCode);
    const profile = deps.authService.buildProfilePayload(auth.userId);
    return c.json({ ok: true, ...joined, profile });
  });

  router.patch('/family/policy', deps.requireAuth, zValidator('json', updateFamilyPolicySchema), (c) => {
    const auth = c.get('auth')!;
    const { detachPolicy } = c.req.valid('json');
    const updated = deps.socialService.updateFamilyDetachPolicy(auth.libraryId, auth.userId, detachPolicy);
    const profile = deps.authService.buildProfilePayload(auth.userId);
    return c.json({ ok: true, ...updated, profile });
  });

  router.get('/family/detach-preview/:targetUserId', deps.requireAuth, (c) => {
    const auth = c.get('auth')!;
    const targetUserIdParam = c.req.param('targetUserId');
    const preview = deps.socialService.getFamilyDetachPreview({
      libraryId: auth.libraryId,
      actorUserId: auth.userId,
      targetUserIdParam
    });
    return c.json({ ok: true, preview });
  });

  router.post('/family/detach', deps.requireAuth, zValidator('json', detachFamilyMemberSchema), (c) => {
    const auth = c.get('auth')!;
    const body = c.req.valid('json');
    const result = deps.socialService.detachFamilyMember({
      libraryId: auth.libraryId,
      actorUserId: auth.userId,
      targetUserId: body.targetUserId,
      mode: body.mode,
      bookIds: body.bookIds,
      loanDecisions: body.loanDecisions,
      keepAsFriends: body.keepAsFriends,
      newLibraryName: body.newLibraryName
    });
    const profile = deps.authService.buildProfilePayload(auth.userId);
    return c.json({ ok: true, result, profile });
  });

  router.post('/tokens/regenerate', deps.requireAuth, zValidator('json', regenerateTokenSchema), (c) => {
    const auth = c.get('auth')!;
    const { tokenType } = c.req.valid('json');
    const res = deps.socialService.regenerateToken(auth.libraryId, auth.userId, tokenType);
    const profile = deps.authService.buildProfilePayload(auth.userId);
    return c.json({ ok: true, ...res, profile });
  });

  // Amis suivis (avec soft delete & restauration)
  router.get('/friends', deps.requireAuth, (c) => {
    const auth = c.get('auth')!;
    return c.json({
      ok: true,
      friends: deps.socialService.listFriends(auth.userId),
      removedFriends: deps.socialService.listRemovedFriends(auth.userId)
    });
  });

  router.post('/friends', deps.requireAuth, tokenJoinLimiter, zValidator('json', addFriendSchema), (c) => {
    const auth = c.get('auth')!;
    const { shareToken } = c.req.valid('json');
    const added = deps.socialService.addFriend(auth.userId, auth.libraryId, shareToken);
    return c.json(
      {
        ok: true,
        ...added,
        friends: deps.socialService.listFriends(auth.userId),
        removedFriends: deps.socialService.listRemovedFriends(auth.userId)
      },
      201
    );
  });

  router.delete('/friends/:targetLibraryId', deps.requireAuth, (c) => {
    const auth = c.get('auth')!;
    const targetLibraryId = c.req.param('targetLibraryId');
    deps.socialService.removeFriend(auth.userId, targetLibraryId);
    return c.json({
      ok: true,
      friends: deps.socialService.listFriends(auth.userId),
      removedFriends: deps.socialService.listRemovedFriends(auth.userId)
    });
  });

  router.post('/friends/:targetLibraryId/restore', deps.requireAuth, (c) => {
    const auth = c.get('auth')!;
    const targetLibraryId = c.req.param('targetLibraryId');
    deps.socialService.restoreFriend(auth.userId, targetLibraryId);
    return c.json({
      ok: true,
      friends: deps.socialService.listFriends(auth.userId),
      removedFriends: deps.socialService.listRemovedFriends(auth.userId)
    });
  });

  return router;
}
