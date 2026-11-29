// src/server/services/security-monitor.service.ts
// Surveillance sécurité temps réel :
// - Notification Push IMMÉDIATE vers l'administrateur sur événements critiques/élevés (avec cooldown anti-tempête 15 min)
// - Journalisation persistante dans `security_events` + `pipeline_logs` (consultable dans /admin -> Logs)
// - Digest quotidien de sécurité par e-mail (envoyé uniquement s'il y a au moins 1 événement dans les dernières 24h)

import { escapeHtml } from '../../shared/utils/sanitize.util';
import type { ServerConfig } from '../config';
import type { MailSender } from '../connectors/resend.connector';
import type { LogRepository } from '../repositories/log.repo';
import type { SecurityRepository, SecuritySeverity } from '../repositories/security.repo';
import type { UserRepository } from '../repositories/user.repo';

export type SecurityEventType =
  | 'SSRF_BLOCKED'
  | 'RESET_CODE_BRUTEFORCE'
  | 'AUTH_RATE_LIMITED'
  | 'SOCIAL_TOKEN_BRUTEFORCE'
  | 'ADMIN_FORBIDDEN_PROBE'
  | 'CSRF_ORIGIN_BLOCKED'
  | 'QUOTA_BYPASS_ATTEMPT'
  | 'RESOURCE_RATE_LIMITED'
  | 'CONTACT_RATE_LIMITED'
  | 'PAYLOAD_FLOOD';

const EVENT_LABELS_FR: Record<SecurityEventType, string> = {
  SSRF_BLOCKED: 'Tentative SSRF bloquée (URL interne/interdite)',
  RESET_CODE_BRUTEFORCE: 'Force brute sur code de réinitialisation (5 échecs)',
  AUTH_RATE_LIMITED: 'Rafale bloquée sur l’authentification',
  SOCIAL_TOKEN_BRUTEFORCE: 'Rafale bloquée sur les codes Foyer/Amis',
  ADMIN_FORBIDDEN_PROBE: 'Tentative d’accès non autorisé à /api/admin',
  CSRF_ORIGIN_BLOCKED: 'Requête mutante bloquée (origine CSRF invalide)',
  QUOTA_BYPASS_ATTEMPT: 'Tentative de contournement quota Photo IA',
  RESOURCE_RATE_LIMITED: 'Rafale bloquée sur endpoint serveur coûteux',
  CONTACT_RATE_LIMITED: 'Rafale bloquée sur le formulaire de contact',
  PAYLOAD_FLOOD: 'Requête surdimensionnée rejetée (413)'
};

const PUSH_COOLDOWN_MS = 15 * 60 * 1000; // 15 minutes max 1 push par (type + IP)
const PROBE_WINDOW_MS = 15 * 60 * 1000;

export interface SecurityAlertPushSender {
  sendDirectPushToUser(
    userId: string,
    payload: { title: string; body: string; url?: string }
  ): Promise<{ sentCount: number }>;
}

export class SecurityMonitorService {
  private readonly config: ServerConfig;
  private readonly securityRepo: SecurityRepository;
  private readonly logRepo: LogRepository;
  private readonly userRepo: UserRepository;
  private readonly mailSender: MailSender;
  private readonly pushSender: SecurityAlertPushSender;
  private readonly lastPushByKey = new Map<string, number>();
  private readonly probeHitsByKey = new Map<string, number[]>();

  constructor(deps: {
    config: ServerConfig;
    securityRepo: SecurityRepository;
    logRepo: LogRepository;
    userRepo: UserRepository;
    mailSender: MailSender;
    pushSender: SecurityAlertPushSender;
  }) {
    this.config = deps.config;
    this.securityRepo = deps.securityRepo;
    this.logRepo = deps.logRepo;
    this.userRepo = deps.userRepo;
    this.mailSender = deps.mailSender;
    this.pushSender = deps.pushSender;
  }

  private shouldSendImmediatePush(
    eventType: SecurityEventType,
    severity: SecuritySeverity,
    clientIp: string,
    nowMs: number
  ): boolean {
    if (this.config.appEnv === 'dev') return false;
    if (severity === 'medium') return false;

    // Pour les sondes /api/admin par non-admin, déclenche le push à partir de 2 tentatives dans 15 min
    if (eventType === 'ADMIN_FORBIDDEN_PROBE') {
      const probeKey = `${eventType}:${clientIp}`;
      const cutoff = nowMs - PROBE_WINDOW_MS;
      const hits = (this.probeHitsByKey.get(probeKey) ?? []).filter((ts) => ts > cutoff);
      hits.push(nowMs);
      this.probeHitsByKey.set(probeKey, hits);
      if (this.probeHitsByKey.size > 2000) this.probeHitsByKey.clear();
      if (hits.length < 2) return false;
    }

    const cooldownKey = `${eventType}:${clientIp}`;
    const lastSent = this.lastPushByKey.get(cooldownKey) ?? 0;
    if (nowMs - lastSent < PUSH_COOLDOWN_MS) {
      return false;
    }
    this.lastPushByKey.set(cooldownKey, nowMs);
    if (this.lastPushByKey.size > 2000) {
      for (const [k, ts] of this.lastPushByKey) {
        if (nowMs - ts >= PUSH_COOLDOWN_MS) this.lastPushByKey.delete(k);
      }
    }
    return true;
  }

  /**
   * Enregistre un événement de sécurité, le journalise dans `pipeline_logs` (console /admin)
   * et envoie immédiatement une notification Push à l'administrateur pour les événements critiques/élevés.
   */
  recordEvent(input: {
    eventType: SecurityEventType;
    severity: SecuritySeverity;
    clientIp: string;
    userId?: string | null;
    route: string;
    details?: Record<string, unknown>;
  }): { eventId: number; pushTriggered: boolean } {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const cleanIp = input.clientIp || 'local';
    const label = EVENT_LABELS_FR[input.eventType] ?? input.eventType;

    const eventId = this.securityRepo.recordEvent({
      eventType: input.eventType,
      severity: input.severity,
      clientIp: cleanIp,
      userId: input.userId ?? null,
      route: input.route,
      details: input.details ?? {},
      pushSent: false,
      now: nowIso
    });

    this.logRepo.append({
      traceId: `sec_${eventId}`,
      channel: 'security',
      stage: 'security',
      step: input.eventType.toLowerCase(),
      status: input.severity === 'critical' ? 'error' : 'warn',
      summary: `[${input.severity.toUpperCase()}] ${label} — IP ${cleanIp} (${input.route})`,
      payload: {
        eventId,
        eventType: input.eventType,
        severity: input.severity,
        clientIp: cleanIp,
        userId: input.userId ?? null,
        route: input.route,
        ...(input.details ?? {})
      },
      now: nowIso
    });

    const pushTriggered = this.shouldSendImmediatePush(input.eventType, input.severity, cleanIp, nowMs);
    if (pushTriggered) {
      const admins = this.userRepo.listAdminUsers();
      const titlePrefix = input.severity === 'critical' ? 'Alerte sécurité CRITIQUE' : 'Alerte sécurité';
      const payload = {
        title: `${titlePrefix} — ${input.eventType}`,
        body: `${label} · IP ${cleanIp} sur ${input.route}`,
        url: '/admin'
      };
      void Promise.allSettled(
        admins.map((admin) => this.pushSender.sendDirectPushToUser(admin.id, payload))
      )
        .then((results) => {
          const sentAny = results.some(
            (r) => r.status === 'fulfilled' && r.value.sentCount > 0
          );
          if (sentAny) {
            this.securityRepo.markPushSent(eventId);
          }
        })
        .catch(() => undefined);
    }

    return { eventId, pushTriggered };
  }

  /**
   * Digest quotidien de sécurité par e-mail : regroupe tous les événements sécurité non encore digérés
   * et envoie un unique e-mail de synthèse à l'administrateur (zéro e-mail si aucun événement).
   */
  async runDailySecurityDigest(nowDate = new Date()): Promise<{ eventsCount: number; emailSent: boolean }> {
    const events = this.securityRepo.listUndigested(500);
    if (events.length === 0) {
      return { eventsCount: 0, emailSent: false };
    }

    const nowIso = nowDate.toISOString();
    const destination = this.config.adminEmail || this.config.contactEmail || this.config.smtpUser || '';
    if (!destination || this.config.appEnv === 'dev') {
      return { eventsCount: events.length, emailSent: false };
    }

    const countsByType = new Map<string, { count: number; severity: SecuritySeverity; ips: Set<string> }>();
    let criticalCount = 0;
    let highCount = 0;
    let mediumCount = 0;

    for (const ev of events) {
      if (ev.severity === 'critical') criticalCount++;
      else if (ev.severity === 'high') highCount++;
      else mediumCount++;

      const cur = countsByType.get(ev.event_type) ?? {
        count: 0,
        severity: ev.severity,
        ips: new Set<string>()
      };
      cur.count++;
      cur.ips.add(ev.client_ip);
      countsByType.set(ev.event_type, cur);
    }

    const rowsHtml = Array.from(countsByType.entries())
      .sort((a, b) => b[1].count - a[1].count)
      .map(([type, info]) => {
        const label = EVENT_LABELS_FR[type as SecurityEventType] ?? type;
        const ipsList = Array.from(info.ips).slice(0, 5).join(', ');
        return `<tr>
          <td style="padding:6px 10px;border-bottom:1px solid #e5e7eb;"><strong>${escapeHtml(type)}</strong><br><span style="color:#6b7280;font-size:12px;">${escapeHtml(label)}</span></td>
          <td style="padding:6px 10px;border-bottom:1px solid #e5e7eb;">${escapeHtml(info.severity.toUpperCase())}</td>
          <td style="padding:6px 10px;border-bottom:1px solid #e5e7eb;">${info.count}</td>
          <td style="padding:6px 10px;border-bottom:1px solid #e5e7eb;"><code>${escapeHtml(ipsList)}</code></td>
        </tr>`;
      })
      .join('');

    const recentHtml = events
      .slice(0, 15)
      .map(
        (ev) =>
          `<li><code>${escapeHtml(ev.created_at.slice(0, 19).replace('T', ' '))} UTC</code> — <strong>${escapeHtml(ev.event_type)}</strong> (${escapeHtml(ev.severity)}) · IP <code>${escapeHtml(ev.client_ip)}</code> · <code>${escapeHtml(ev.route)}</code></li>`
      )
      .join('');

    const dateLabel = nowIso.slice(0, 10);
    const subject = `[Ma Bibliothèque Cloud · Sécurité] Digest quotidien (${dateLabel}) — ${events.length} événement(s)`;
    const html = `
      <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1f2937;max-width:680px;line-height:1.5;">
        <h2 style="margin:0 0 8px;">Digest Sécurité — ${escapeHtml(dateLabel)}</h2>
        <p>Résumé des événements sécurité bloqués automatiquement sur les dernières 24h :
          <strong>${criticalCount} critique(s)</strong> · <strong>${highCount} élevé(s)</strong> · <strong>${mediumCount} moyen(s)</strong>.
        </p>
        <table style="border-collapse:collapse;width:100%;font-size:13px;margin:14px 0;">
          <thead>
            <tr style="background:#f3f4f6;text-align:left;">
              <th style="padding:6px 10px;">Type</th>
              <th style="padding:6px 10px;">Gravité</th>
              <th style="padding:6px 10px;">Total</th>
              <th style="padding:6px 10px;">IP(s)</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
        <h3 style="margin:16px 0 6px;font-size:14px;">Derniers événements enregistrés</h3>
        <ul style="font-size:12px;padding-left:18px;">${recentHtml}</ul>
        <p style="font-size:12px;color:#6b7280;margin-top:16px;">
          Consultez l'onglet <strong>Administration → Logs</strong> (filtre <code>security</code>) pour le détail complet, et référez-vous à votre <em>Guide d'Urgence Sécurité</em> si une IP doit être bloquée dans Cloudflare.
        </p>
      </div>
    `.trim();

    const mailRes = await this.mailSender.sendEmail({
      to: destination,
      subject,
      html
    });

    if (mailRes.sent) {
      this.securityRepo.markDigested(
        events.map((e) => e.id),
        nowIso
      );
      return { eventsCount: events.length, emailSent: true };
    }

    return { eventsCount: events.length, emailSent: false };
  }
}
