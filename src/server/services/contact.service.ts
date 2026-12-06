// src/server/services/contact.service.ts
// Service de messagerie support bidirectionnelle Admin <-> Utilisateurs :
// - Formulaire public/authentifié (/api/contact) -> persiste un fil SQLite + e-mail avec lien direct /admin?tab=messages&thread=... + Push admin
// - Réponse ou nouveau message Admin (/api/admin/messages/*) -> envoi via contact@mabibliocloud.fr + lien dédié /support/:token + Push utilisateur
// - Fil de suivi utilisateur (/api/contact/threads/:token) -> lecture sécurisée par jeton 128 bits et réponse directe dans le même fil.

import crypto from 'node:crypto';
import { APP_VERSION_LABEL } from '../../shared/version';
import { escapeHtml } from '../../shared/utils/sanitize.util';
import type {
  AdminContactComposeInput,
  ContactCategory,
  ContactMessageInput,
  ContactThreadReplyInput
} from '../../shared/schemas';
import type {
  ContactMessageItemView,
  ContactThreadDetailView,
  ContactThreadStatus,
  ContactThreadSummaryView,
  PublicSupportThreadView
} from '../../shared/types/domain.types';
import type { ServerConfig } from '../config';
import type { MailSender } from '../connectors/resend.connector';
import type {
  ContactMessageRow,
  ContactRepository,
  ContactThreadRow,
  ContactThreadSummaryRow
} from '../repositories/contact.repo';
import type { UserRepository } from '../repositories/user.repo';
import type { AuthSessionContext } from './auth.service';
import { AppError } from '../middleware/error.middleware';

const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const RATE_LIMIT_MAX_PER_WINDOW = 3;
const REPLY_RATE_LIMIT_MAX_PER_WINDOW = 10;

const CATEGORY_LABELS: Record<ContactCategory, string> = {
  question: 'Question',
  bug: 'Signalement de bug',
  suggestion: 'Suggestion',
  other: 'Autre demande'
};

function sanitizeHeaderText(raw: string): string {
  return raw.replace(/[\r\n]+/g, ' ').trim();
}

function normalizeCategory(raw: string): ContactCategory {
  if (raw === 'question' || raw === 'bug' || raw === 'suggestion' || raw === 'other') {
    return raw;
  }
  return 'other';
}

function buildMessagePreview(raw: string | null | undefined): string {
  const compact = (raw ?? '').replace(/\s+/g, ' ').trim();
  return compact.length > 140 ? `${compact.slice(0, 137)}…` : compact;
}

function mapMessageRow(row: ContactMessageRow): ContactMessageItemView {
  return {
    id: row.id,
    authorRole: row.author_role,
    authorName: row.author_name,
    body: row.body,
    emailSent: Boolean(row.email_provider_id),
    createdAt: row.created_at
  };
}

function mapThreadSummary(row: ContactThreadSummaryRow): ContactThreadSummaryView {
  return {
    id: row.id,
    publicToken: row.public_token,
    userId: row.user_id,
    username: row.user_username,
    senderName: row.sender_name,
    senderEmail: row.sender_email,
    category: normalizeCategory(row.category),
    subject: row.subject,
    pageUrl: row.page_url,
    status: row.status,
    unreadByAdmin: row.unread_by_admin === 1,
    unreadByUser: row.unread_by_user === 1,
    messageCount: Number(row.message_count ?? 0),
    lastMessagePreview: buildMessagePreview(row.last_message_body),
    lastAuthorRole: row.last_author_role === 'admin' ? 'admin' : 'user',
    lastMessageAt: row.last_message_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapThreadDetail(
  row: ContactThreadRow,
  messages: ContactMessageRow[],
  username: string | null
): ContactThreadDetailView {
  return {
    id: row.id,
    publicToken: row.public_token,
    userId: row.user_id,
    username,
    senderName: row.sender_name,
    senderEmail: row.sender_email,
    category: normalizeCategory(row.category),
    subject: row.subject,
    pageUrl: row.page_url,
    status: row.status,
    unreadByAdmin: row.unread_by_admin === 1,
    unreadByUser: row.unread_by_user === 1,
    lastMessageAt: row.last_message_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    messages: messages.map(mapMessageRow)
  };
}

function mapPublicThread(row: ContactThreadRow, messages: ContactMessageRow[]): PublicSupportThreadView {
  return {
    id: row.id,
    publicToken: row.public_token,
    senderName: row.sender_name,
    category: normalizeCategory(row.category),
    subject: row.subject,
    status: row.status,
    createdAt: row.created_at,
    lastMessageAt: row.last_message_at,
    messages: messages.map(mapMessageRow)
  };
}

export class ContactService {
  private readonly config: ServerConfig;
  private readonly mailSender: MailSender;
  private readonly contactRepo?: ContactRepository;
  private readonly userRepo?: UserRepository;
  private readonly onNotifyAdmins?: (payload: {
    title: string;
    body: string;
    url: string;
  }) => Promise<void> | void;
  private readonly onNotifyUser?: (payload: {
    userId: string;
    title: string;
    body: string;
    url: string;
  }) => Promise<void> | void;
  private readonly recentHitsByKey = new Map<string, number[]>();

  constructor(deps: {
    config: ServerConfig;
    mailSender: MailSender;
    contactRepo?: ContactRepository;
    userRepo?: UserRepository;
    onNotifyAdmins?: (payload: { title: string; body: string; url: string }) => Promise<void> | void;
    onNotifyUser?: (payload: { userId: string; title: string; body: string; url: string }) => Promise<void> | void;
  }) {
    this.config = deps.config;
    this.mailSender = deps.mailSender;
    this.contactRepo = deps.contactRepo;
    this.userRepo = deps.userRepo;
    this.onNotifyAdmins = deps.onNotifyAdmins;
    this.onNotifyUser = deps.onNotifyUser;
  }

  private requireRepo(): ContactRepository {
    if (!this.contactRepo) {
      throw new AppError(
        503,
        'CONTACT_STORE_UNAVAILABLE',
        'La messagerie de support persistante n’est pas disponible.'
      );
    }
    return this.contactRepo;
  }

  private resolveDestinationEmail(): string {
    return this.config.contactEmail || this.config.smtpUser || this.config.adminEmail || '';
  }

  private resolveAdminReplyTo(): string | undefined {
    const email = this.config.contactEmail || this.config.smtpUser || '';
    return email || undefined;
  }

  private buildAdminThreadUrl(threadId: string): string {
    return `${this.config.publicBaseUrl}/admin?tab=messages&thread=${encodeURIComponent(threadId)}`;
  }

  private buildPublicThreadUrl(publicToken: string): string {
    return `${this.config.publicBaseUrl}/support/${encodeURIComponent(publicToken)}`;
  }

  private checkRateLimit(rateKey: string, nowMs: number, maxPerWindow = RATE_LIMIT_MAX_PER_WINDOW): void {
    const cutoff = nowMs - RATE_LIMIT_WINDOW_MS;
    const prev = (this.recentHitsByKey.get(rateKey) ?? []).filter((ts) => ts > cutoff);
    if (prev.length >= maxPerWindow) {
      this.recentHitsByKey.set(rateKey, prev);
      throw new AppError(
        429,
        'CONTACT_RATE_LIMITED',
        'Vous avez déjà envoyé plusieurs messages récemment. Merci de patienter quelques minutes avant de réessayer.'
      );
    }
    prev.push(nowMs);
    this.recentHitsByKey.set(rateKey, prev);

    // Écrêtage défensif pour éviter toute croissance mémoire non bornée
    if (this.recentHitsByKey.size > 2000) {
      for (const [k, list] of this.recentHitsByKey) {
        const fresh = list.filter((ts) => ts > cutoff);
        if (fresh.length === 0) this.recentHitsByKey.delete(k);
        else this.recentHitsByKey.set(k, fresh);
      }
    }
  }

  private fireAdminPush(payload: { title: string; body: string; url: string }): void {
    if (!this.onNotifyAdmins) return;
    void Promise.resolve(this.onNotifyAdmins(payload)).catch((err) => {
      console.error('[CONTACT] Échec notification Push admin:', err);
    });
  }

  private fireUserPush(payload: { userId: string; title: string; body: string; url: string }): void {
    if (!this.onNotifyUser) return;
    void Promise.resolve(this.onNotifyUser(payload)).catch((err) => {
      console.error('[CONTACT] Échec notification Push utilisateur:', err);
    });
  }

  private buildUserOutboundEmail(params: {
    recipientName: string;
    subject: string;
    adminMessage: string;
    publicToken: string;
    quotedUserMessage?: string | null;
    isReply: boolean;
  }): { subject: string; html: string; text: string } {
    const supportUrl = this.buildPublicThreadUrl(params.publicToken);
    const cleanSubject = sanitizeHeaderText(params.subject);
    const emailSubject = params.isReply
      ? /^re\s*:/i.test(cleanSubject)
        ? `[Ma Bibliothèque Cloud] ${cleanSubject}`
        : `Re: [Ma Bibliothèque Cloud] ${cleanSubject}`
      : `[Ma Bibliothèque Cloud] ${cleanSubject}`;

    const cleanGreetingName =
      params.recipientName && params.recipientName !== 'Visiteur non connecté'
        ? params.recipientName.trim()
        : '';
    const greeting = cleanGreetingName ? `Bonjour ${cleanGreetingName},` : 'Bonjour,';

    const quotedTextBlock = params.quotedUserMessage
      ? ['', '--- Votre message précédent ---', params.quotedUserMessage]
      : [];

    const textLines = [
      greeting,
      '',
      params.adminMessage,
      '',
      '---',
      `Répondre à ce message dans Ma Bibliothèque Cloud : ${supportUrl}`,
      '(Aucune connexion requise : votre réponse s’ajoutera directement à cette conversation.)',
      ...quotedTextBlock,
      '',
      'L’équipe Ma Bibliothèque Cloud'
    ];

    const quotedHtml = params.quotedUserMessage
      ? `
        <div style="margin-top: 22px; padding-top: 14px; border-top: 1px solid #e5e7eb;">
          <p style="margin: 0 0 6px; font-size: 12px; color: #6b7280; font-weight: 600;">Votre message précédent :</p>
          <div style="font-size: 13px; color: #4b5563; border-left: 3px solid #d1d5db; padding-left: 12px; white-space: pre-wrap;">${escapeHtml(params.quotedUserMessage)}</div>
        </div>
      `
      : '';

    const html = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #1f2937; max-width: 640px; line-height: 1.6;">
        <p style="margin: 0 0 14px; font-size: 15px;">${escapeHtml(greeting)}</p>
        <div style="background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 10px; padding: 16px 18px; white-space: pre-wrap; font-size: 15px; color: #111827;">${escapeHtml(params.adminMessage)}</div>
        <div style="margin: 22px 0 12px;">
          <a href="${escapeHtml(supportUrl)}" style="display: inline-block; background: #2563eb; color: #ffffff; text-decoration: none; font-weight: 600; padding: 11px 20px; border-radius: 8px; font-size: 14px;">Répondre à ce message</a>
        </div>
        <p style="margin: 0; font-size: 12px; color: #6b7280;">
          Cliquez sur le bouton ci-dessus pour poursuivre l’échange directement dans votre fil de discussion dédié (aucune connexion obligatoire).<br>
          Si le bouton ne s’affiche pas, ouvrez ce lien : <a href="${escapeHtml(supportUrl)}" style="color: #2563eb;">${escapeHtml(supportUrl)}</a>
        </p>
        ${quotedHtml}
        <p style="margin-top: 22px; font-size: 12px; color: #9ca3af;">
          Envoyé depuis Ma Bibliothèque Cloud (${escapeHtml(APP_VERSION_LABEL)}).
        </p>
      </div>
    `.trim();

    return { subject: emailSubject, html, text: textLines.join('\n') };
  }

  async sendContactMessage(params: {
    input: ContactMessageInput;
    clientKey: string;
    secondaryRateKey?: string;
    viewerAuth: AuthSessionContext | null;
    onRateLimited?: () => void;
  }): Promise<{ delivered: boolean; threadId: string | null; publicToken: string | null }> {
    // Honeypot : si un robot remplit le champ caché `website`, accepter silencieusement sans envoyer de mail
    if (params.input.website && params.input.website.trim().length > 0) {
      return { delivered: true, threadId: null, publicToken: null };
    }

    const nowMs = Date.now();
    try {
      this.checkRateLimit(params.clientKey, nowMs, RATE_LIMIT_MAX_PER_WINDOW);
      if (params.secondaryRateKey && params.secondaryRateKey !== params.clientKey) {
        this.checkRateLimit(params.secondaryRateKey, nowMs, RATE_LIMIT_MAX_PER_WINDOW);
      }
    } catch (err) {
      if (err instanceof AppError && err.code === 'CONTACT_RATE_LIMITED') {
        params.onRateLimited?.();
      }
      throw err;
    }

    const destination = this.resolveDestinationEmail();
    if (!destination) {
      throw new AppError(
        503,
        'CONTACT_NOT_CONFIGURED',
        'La messagerie de contact n’est pas encore configurée sur ce serveur.'
      );
    }

    const category = normalizeCategory(params.input.category);
    const categoryLabel = CATEGORY_LABELS[category] ?? 'Contact';
    const customSubject = sanitizeHeaderText(params.input.subject ?? '');
    const senderDisplay =
      params.viewerAuth?.username || params.input.senderName?.trim() || 'Visiteur non connecté';
    const senderEmail = sanitizeHeaderText(params.input.email);
    const pageUrl = sanitizeHeaderText(params.input.pageUrl ?? '/');
    const cleanMessage = params.input.message.trim();

    // Sécurité critique :
    // - Utilisateur connecté : rattaché exclusivement à son `user_id` authentifié (jamais sur un e-mail non vérifié).
    // - Visiteur non connecté : crée toujours un fil anonyme isolé (jamais de fusion ni de fuite de `publicToken` d'un fil existant).
    const linkedUserId = params.viewerAuth?.userId ?? null;
    const existingThread =
      linkedUserId && this.contactRepo
        ? this.contactRepo.findCanonicalThreadForParticipant({ userId: linkedUserId })
        : null;

    const threadId = existingThread ? existingThread.id : `cth_${crypto.randomBytes(6).toString('hex')}`;
    const publicToken = existingThread ? existingThread.public_token : crypto.randomBytes(16).toString('hex');
    const messageId = `cmsg_${crypto.randomBytes(6).toString('hex')}`;
    const threadSubject = customSubject || `${categoryLabel} — ${senderDisplay}`;
    const adminThreadUrl = this.buildAdminThreadUrl(threadId);

    const emailSubject = customSubject
      ? `[Ma Bibliothèque Cloud · ${categoryLabel}] ${customSubject}`
      : `[Ma Bibliothèque Cloud · ${categoryLabel}] Message de ${sanitizeHeaderText(
          params.viewerAuth?.username || params.input.senderName || params.input.email
        )}`;

    const textLines = [
      `Nouveau message depuis Ma Bibliothèque Cloud (${APP_VERSION_LABEL})`,
      '',
      `Catégorie : ${categoryLabel}`,
      `Expéditeur : ${senderDisplay} <${senderEmail}>`,
      params.viewerAuth ? `Compte : ${params.viewerAuth.username} (${params.viewerAuth.userId})` : 'Compte : Non connecté',
      `Page d'origine : ${pageUrl}`,
      customSubject ? `Objet : ${customSubject}` : null,
      '',
      '--- Message ---',
      cleanMessage,
      '',
      `Répondre dans Ma Bibliothèque Cloud (via contact@mabibliocloud.fr) : ${adminThreadUrl}`
    ].filter((line): line is string => line !== null);

    const html = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #1f2937; max-width: 640px; line-height: 1.55;">
        <h2 style="margin: 0 0 12px; color: #111827;">Nouveau message — ${escapeHtml(categoryLabel)}</h2>
        <table style="border-collapse: collapse; margin-bottom: 16px; font-size: 14px;">
          <tr><td style="padding: 4px 12px 4px 0; color: #6b7280;">Expéditeur :</td><td><strong>${escapeHtml(senderDisplay)}</strong> (${escapeHtml(senderEmail)})</td></tr>
          <tr><td style="padding: 4px 12px 4px 0; color: #6b7280;">Statut :</td><td>${params.viewerAuth ? `Connecté (<code>${escapeHtml(params.viewerAuth.userId)}</code>)` : 'Non connecté'}</td></tr>
          <tr><td style="padding: 4px 12px 4px 0; color: #6b7280;">Page :</td><td><code>${escapeHtml(pageUrl)}</code></td></tr>
          ${customSubject ? `<tr><td style="padding: 4px 12px 4px 0; color: #6b7280;">Objet :</td><td>${escapeHtml(customSubject)}</td></tr>` : ''}
        </table>
        <div style="background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 8px; padding: 14px 16px; white-space: pre-wrap;">${escapeHtml(cleanMessage)}</div>
        <div style="margin: 20px 0 12px;">
          <a href="${escapeHtml(adminThreadUrl)}" style="display: inline-block; background: #2563eb; color: #ffffff; text-decoration: none; font-weight: 600; padding: 11px 20px; border-radius: 8px; font-size: 14px;">Répondre dans Ma Bibliothèque Cloud</a>
        </div>
        <p style="margin-top: 12px; font-size: 12px; color: #6b7280;">
          Recommandé : cliquez sur le bouton ci-dessus pour répondre directement avec <code>contact@mabibliocloud.fr</code> sans exposer votre adresse personnelle.<br>
          Envoyé via Ma Bibliothèque Cloud ${escapeHtml(APP_VERSION_LABEL)}.
        </p>
      </div>
    `.trim();

    let result: { sent: boolean; providerId?: string };
    try {
      result = await this.mailSender.sendEmail({
        to: destination,
        subject: emailSubject,
        html,
        text: textLines.join('\n'),
        replyTo: senderEmail
      });
    } catch (err) {
      console.error('[CONTACT] Échec envoi e-mail de contact:', err);
      throw new AppError(
        502,
        'CONTACT_DELIVERY_FAILED',
        'Impossible d’envoyer le message pour le moment. Merci de réessayer dans quelques instants.'
      );
    }

    if (this.contactRepo) {
      const nowIso = new Date(nowMs).toISOString();
      const emailProviderId = result.providerId ?? (result.sent ? 'sent' : null);
      if (existingThread) {
        const prefixParts: string[] = [];
        if (category !== existingThread.category || customSubject) {
          prefixParts.push(categoryLabel);
        }
        if (customSubject && customSubject.toLowerCase() !== existingThread.subject.trim().toLowerCase()) {
          prefixParts.push(customSubject);
        }
        const storedBody =
          prefixParts.length > 0 ? `[${prefixParts.join(' · ')}]\n${cleanMessage}` : cleanMessage;

        this.contactRepo.appendMessage({
          messageId,
          threadId: existingThread.id,
          authorRole: 'user',
          authorUserId: linkedUserId,
          authorName: senderDisplay,
          body: storedBody,
          emailProviderId,
          nextStatus: 'open',
          unreadByAdmin: true,
          unreadByUser: false,
          now: nowIso
        });
        this.contactRepo.updateThreadMetadata(existingThread.id, {
          userId: existingThread.user_id ?? linkedUserId,
          senderName:
            existingThread.sender_name === 'Visiteur non connecté' && senderDisplay !== 'Visiteur non connecté'
              ? senderDisplay
              : undefined,
          category,
          subject: customSubject || undefined,
          pageUrl,
          now: nowIso
        });
      } else {
        this.contactRepo.createThreadWithInitialMessage({
          threadId,
          publicToken,
          userId: linkedUserId,
          senderName: senderDisplay,
          senderEmail: senderEmail.toLowerCase(),
          category,
          subject: threadSubject,
          pageUrl,
          status: 'open',
          unreadByAdmin: true,
          unreadByUser: false,
          messageId,
          authorRole: 'user',
          authorUserId: linkedUserId,
          authorName: senderDisplay,
          body: cleanMessage,
          emailProviderId,
          now: nowIso
        });
      }
    }

    this.fireAdminPush({
      title: `Nouveau message (${categoryLabel})`,
      body: `${senderDisplay} : ${buildMessagePreview(cleanMessage)}`,
      url: `/admin?tab=messages&thread=${encodeURIComponent(threadId)}`
    });

    return {
      delivered: result.sent,
      threadId: this.contactRepo ? threadId : null,
      publicToken: this.contactRepo ? publicToken : null
    };
  }

  getPublicThreadByToken(publicToken: string): PublicSupportThreadView {
    const repo = this.requireRepo();
    const thread = repo.findThreadByPublicToken(publicToken);
    if (!thread) {
      throw new AppError(404, 'CONTACT_THREAD_NOT_FOUND', 'Conversation introuvable ou supprimée.');
    }
    if (thread.unread_by_user === 1) {
      repo.markReadByUser(thread.id);
    }
    const messages = repo.listMessagesByThreadId(thread.id);
    return mapPublicThread(thread, messages);
  }

  async replyToPublicThread(params: {
    publicToken: string;
    input: ContactThreadReplyInput;
    clientKey: string;
    viewerAuth: AuthSessionContext | null;
    onRateLimited?: () => void;
  }): Promise<{ thread: PublicSupportThreadView; delivered: boolean }> {
    const repo = this.requireRepo();
    const existing = repo.findThreadByPublicToken(params.publicToken);
    if (!existing) {
      throw new AppError(404, 'CONTACT_THREAD_NOT_FOUND', 'Conversation introuvable ou supprimée.');
    }

    if (params.input.website && params.input.website.trim().length > 0) {
      return {
        thread: mapPublicThread(existing, repo.listMessagesByThreadId(existing.id)),
        delivered: true
      };
    }

    const nowMs = Date.now();
    try {
      this.checkRateLimit(`reply:${params.clientKey}`, nowMs, REPLY_RATE_LIMIT_MAX_PER_WINDOW);
      this.checkRateLimit(`reply:thread:${existing.id}`, nowMs, REPLY_RATE_LIMIT_MAX_PER_WINDOW);
    } catch (err) {
      if (err instanceof AppError && err.code === 'CONTACT_RATE_LIMITED') {
        params.onRateLimited?.();
      }
      throw err;
    }

    const cleanMessage = params.input.message.trim();
    const nowIso = new Date(nowMs).toISOString();
    const messageId = `cmsg_${crypto.randomBytes(6).toString('hex')}`;
    const authorName = params.viewerAuth?.username || existing.sender_name;
    const authorUserId = params.viewerAuth?.userId ?? existing.user_id;

    // Persiste d'abord la réponse utilisateur afin qu'aucun message ne soit jamais perdu
    repo.appendMessage({
      messageId,
      threadId: existing.id,
      authorRole: 'user',
      authorUserId,
      authorName,
      body: cleanMessage,
      nextStatus: 'open',
      unreadByAdmin: true,
      unreadByUser: false,
      now: nowIso
    });

    const destination = this.resolveDestinationEmail();
    let delivered = false;
    if (destination) {
      const adminThreadUrl = this.buildAdminThreadUrl(existing.id);
      const categoryLabel = CATEGORY_LABELS[normalizeCategory(existing.category)] ?? 'Contact';
      const emailSubject = `Re: [Ma Bibliothèque Cloud · ${categoryLabel}] ${sanitizeHeaderText(existing.subject)}`;
      const textLines = [
        `Nouvelle réponse dans le fil « ${existing.subject} » (${APP_VERSION_LABEL})`,
        '',
        `Expéditeur : ${authorName} <${existing.sender_email}>`,
        '',
        '--- Réponse ---',
        cleanMessage,
        '',
        `Répondre dans Ma Bibliothèque Cloud (via contact@mabibliocloud.fr) : ${adminThreadUrl}`
      ];
      const html = `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #1f2937; max-width: 640px; line-height: 1.55;">
          <h2 style="margin: 0 0 12px; color: #111827;">Nouvelle réponse — ${escapeHtml(existing.subject)}</h2>
          <p style="margin: 0 0 12px; font-size: 14px; color: #4b5563;">
            De <strong>${escapeHtml(authorName)}</strong> (${escapeHtml(existing.sender_email)})
          </p>
          <div style="background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 8px; padding: 14px 16px; white-space: pre-wrap;">${escapeHtml(cleanMessage)}</div>
          <div style="margin: 20px 0 12px;">
            <a href="${escapeHtml(adminThreadUrl)}" style="display: inline-block; background: #2563eb; color: #ffffff; text-decoration: none; font-weight: 600; padding: 11px 20px; border-radius: 8px; font-size: 14px;">Répondre dans Ma Bibliothèque Cloud</a>
          </div>
          <p style="margin-top: 12px; font-size: 12px; color: #6b7280;">
            Cliquez sur le bouton ci-dessus pour répondre directement avec <code>contact@mabibliocloud.fr</code>.
          </p>
        </div>
      `.trim();

      try {
        const res = await this.mailSender.sendEmail({
          to: destination,
          subject: emailSubject,
          html,
          text: textLines.join('\n'),
          replyTo: existing.sender_email
        });
        delivered = res.sent;
        if (res.sent) {
          repo.updateMessageEmailProviderId(messageId, res.providerId ?? 'sent');
        }
      } catch (err) {
        console.error('[CONTACT] Échec notification e-mail admin suite réponse utilisateur:', err);
      }
    }

    this.fireAdminPush({
      title: `Réponse de ${authorName}`,
      body: buildMessagePreview(cleanMessage),
      url: `/admin?tab=messages&thread=${encodeURIComponent(existing.id)}`
    });

    const updatedThread = repo.findThreadById(existing.id)!;
    const messages = repo.listMessagesByThreadId(existing.id);
    return { thread: mapPublicThread(updatedThread, messages), delivered };
  }

  listThreadsForUser(viewerAuth: AuthSessionContext): ContactThreadSummaryView[] {
    const repo = this.requireRepo();
    return repo.listThreadsForUser(viewerAuth.userId).map(mapThreadSummary);
  }

  getThreadForUser(
    viewerAuth: AuthSessionContext,
    options?: { markRead?: boolean }
  ): PublicSupportThreadView | null {
    const repo = this.requireRepo();
    const row = repo.findCanonicalThreadForParticipant({
      userId: viewerAuth.userId
    });
    if (!row) return null;
    if (options?.markRead && row.unread_by_user === 1) {
      repo.markReadByUser(row.id);
    }
    const messages = repo.listMessagesByThreadId(row.id);
    return mapPublicThread(row, messages);
  }

  listThreadsForAdmin(input?: {
    status?: ContactThreadStatus | 'all';
    search?: string;
    limit?: number;
  }): {
    threads: ContactThreadSummaryView[];
    counts: { openCount: number; unreadCount: number; totalCount: number };
  } {
    const repo = this.requireRepo();
    const threads = repo.listThreadsForAdmin(input).map(mapThreadSummary);
    const counts = repo.getAdminBadgeCounts();
    return { threads, counts };
  }

  getThreadDetailForAdmin(threadId: string): ContactThreadDetailView {
    const repo = this.requireRepo();
    const row = repo.findThreadById(threadId);
    if (!row) {
      throw new AppError(404, 'CONTACT_THREAD_NOT_FOUND', 'Conversation introuvable.');
    }
    if (row.unread_by_admin === 1) {
      repo.markReadByAdmin(threadId);
    }
    const refreshed = repo.findThreadById(threadId)!;
    const messages = repo.listMessagesByThreadId(threadId);
    const linkedUser = refreshed.user_id ? this.userRepo?.findById(refreshed.user_id) ?? null : null;
    return mapThreadDetail(refreshed, messages, linkedUser?.username ?? null);
  }

  async replyAsAdmin(params: {
    threadId: string;
    adminAuth: AuthSessionContext;
    message: string;
  }): Promise<{ thread: ContactThreadDetailView; delivered: boolean }> {
    const repo = this.requireRepo();
    const existing = repo.findThreadById(params.threadId);
    if (!existing) {
      throw new AppError(404, 'CONTACT_THREAD_NOT_FOUND', 'Conversation introuvable.');
    }

    const cleanMessage = params.message.trim();
    const prevMessages = repo.listMessagesByThreadId(existing.id);
    const lastUserMessage = [...prevMessages].reverse().find((m) => m.author_role === 'user');

    const mail = this.buildUserOutboundEmail({
      recipientName: existing.sender_name,
      subject: existing.subject,
      adminMessage: cleanMessage,
      publicToken: existing.public_token,
      quotedUserMessage: lastUserMessage?.body ?? null,
      isReply: true
    });

    let sendRes: { sent: boolean; providerId?: string };
    try {
      sendRes = await this.mailSender.sendEmail({
        to: existing.sender_email,
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
        replyTo: this.resolveAdminReplyTo()
      });
    } catch (err) {
      console.error('[CONTACT] Échec envoi réponse admin par e-mail:', err);
      throw new AppError(
        502,
        'CONTACT_DELIVERY_FAILED',
        'Impossible d’envoyer l’e-mail de réponse au destinataire. Vérifiez la configuration SMTP.'
      );
    }

    const nowIso = new Date().toISOString();
    const messageId = `cmsg_${crypto.randomBytes(6).toString('hex')}`;
    repo.appendMessage({
      messageId,
      threadId: existing.id,
      authorRole: 'admin',
      authorUserId: params.adminAuth.userId,
      authorName: 'Ma Bibliothèque Cloud',
      body: cleanMessage,
      emailProviderId: sendRes.providerId ?? (sendRes.sent ? 'sent' : null),
      nextStatus: 'replied',
      unreadByAdmin: false,
      unreadByUser: true,
      now: nowIso
    });

    if (existing.user_id) {
      this.fireUserPush({
        userId: existing.user_id,
        title: 'Réponse de Ma Bibliothèque Cloud',
        body: buildMessagePreview(cleanMessage),
        url: `/support/${encodeURIComponent(existing.public_token)}`
      });
    }

    const updated = repo.findThreadById(existing.id)!;
    const linkedUser = updated.user_id ? this.userRepo?.findById(updated.user_id) ?? null : null;
    return {
      thread: mapThreadDetail(updated, repo.listMessagesByThreadId(existing.id), linkedUser?.username ?? null),
      delivered: sendRes.sent
    };
  }

  async composeAsAdmin(params: {
    adminAuth: AuthSessionContext;
    input: AdminContactComposeInput;
  }): Promise<{ thread: ContactThreadDetailView; delivered: boolean }> {
    const repo = this.requireRepo();
    const recipientEmail = sanitizeHeaderText(params.input.recipientEmail).toLowerCase();
    const linkedUser =
      (params.input.userId ? this.userRepo?.findById(params.input.userId) : null) ??
      this.userRepo?.findByEmail(recipientEmail) ??
      null;
    const recipientName =
      params.input.recipientName?.trim() || linkedUser?.username || recipientEmail.split('@')[0] || 'Utilisateur';
    const subject = sanitizeHeaderText(params.input.subject);
    const cleanMessage = params.input.message.trim();
    const category = normalizeCategory(params.input.category);

    const existingThread = repo.findCanonicalThreadForParticipant({
      userId: linkedUser?.id ?? null,
      email: recipientEmail
    });
    const threadId = existingThread ? existingThread.id : `cth_${crypto.randomBytes(6).toString('hex')}`;
    const publicToken = existingThread ? existingThread.public_token : crypto.randomBytes(16).toString('hex');
    const messageId = `cmsg_${crypto.randomBytes(6).toString('hex')}`;

    const mail = this.buildUserOutboundEmail({
      recipientName,
      subject,
      adminMessage: cleanMessage,
      publicToken,
      quotedUserMessage: null,
      isReply: Boolean(existingThread)
    });

    let sendRes: { sent: boolean; providerId?: string };
    try {
      sendRes = await this.mailSender.sendEmail({
        to: recipientEmail,
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
        replyTo: this.resolveAdminReplyTo()
      });
    } catch (err) {
      console.error('[CONTACT] Échec envoi nouveau message admin par e-mail:', err);
      throw new AppError(
        502,
        'CONTACT_DELIVERY_FAILED',
        'Impossible d’envoyer l’e-mail au destinataire. Vérifiez la configuration SMTP.'
      );
    }

    const nowIso = new Date().toISOString();
    const emailProviderId = sendRes.providerId ?? (sendRes.sent ? 'sent' : null);

    if (existingThread) {
      const storedBody =
        subject && subject.toLowerCase() !== existingThread.subject.trim().toLowerCase()
          ? `[${subject}]\n${cleanMessage}`
          : cleanMessage;
      repo.appendMessage({
        messageId,
        threadId: existingThread.id,
        authorRole: 'admin',
        authorUserId: params.adminAuth.userId,
        authorName: 'Ma Bibliothèque Cloud',
        body: storedBody,
        emailProviderId,
        nextStatus: 'replied',
        unreadByAdmin: false,
        unreadByUser: true,
        now: nowIso
      });
      repo.updateThreadMetadata(existingThread.id, {
        userId: existingThread.user_id ?? linkedUser?.id ?? null,
        subject: subject || undefined,
        now: nowIso
      });
    } else {
      repo.createThreadWithInitialMessage({
        threadId,
        publicToken,
        userId: linkedUser?.id ?? null,
        senderName: recipientName,
        senderEmail: recipientEmail,
        category,
        subject,
        pageUrl: '/admin',
        status: 'replied',
        unreadByAdmin: false,
        unreadByUser: true,
        messageId,
        authorRole: 'admin',
        authorUserId: params.adminAuth.userId,
        authorName: 'Ma Bibliothèque Cloud',
        body: cleanMessage,
        emailProviderId,
        now: nowIso
      });
    }

    if (linkedUser) {
      this.fireUserPush({
        userId: linkedUser.id,
        title: `Message de Ma Bibliothèque Cloud : ${subject}`,
        body: buildMessagePreview(cleanMessage),
        url: `/support/${encodeURIComponent(publicToken)}`
      });
    }

    const finalThread = repo.findThreadById(threadId)!;
    return {
      thread: mapThreadDetail(finalThread, repo.listMessagesByThreadId(threadId), linkedUser?.username ?? null),
      delivered: sendRes.sent
    };
  }

  updateThreadStatusForAdmin(threadId: string, status: ContactThreadStatus): ContactThreadDetailView {
    const repo = this.requireRepo();
    const ok = repo.updateStatus(threadId, status, new Date().toISOString());
    if (!ok) {
      throw new AppError(404, 'CONTACT_THREAD_NOT_FOUND', 'Conversation introuvable.');
    }
    const row = repo.findThreadById(threadId)!;
    const linkedUser = row.user_id ? this.userRepo?.findById(row.user_id) ?? null : null;
    return mapThreadDetail(row, repo.listMessagesByThreadId(threadId), linkedUser?.username ?? null);
  }

  deleteThreadForAdmin(threadId: string): boolean {
    const repo = this.requireRepo();
    const deleted = repo.deleteThread(threadId);
    if (!deleted) {
      throw new AppError(404, 'CONTACT_THREAD_NOT_FOUND', 'Conversation introuvable.');
    }
    return true;
  }
}
