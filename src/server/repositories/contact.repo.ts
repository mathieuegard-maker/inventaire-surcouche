// src/server/repositories/contact.repo.ts
// Persistance SQL standard des fils de discussion Support / Contact (Admin <-> Utilisateurs).

import type { ContactThreadStatus } from '../../shared/types/domain.types';
import type { DatabaseAdapter } from '../db/database.adapter';

export interface ContactThreadRow {
  id: string;
  public_token: string;
  user_id: string | null;
  sender_name: string;
  sender_email: string;
  category: string;
  subject: string;
  page_url: string;
  status: ContactThreadStatus;
  unread_by_admin: number;
  unread_by_user: number;
  last_message_at: string;
  created_at: string;
  updated_at: string;
}

export interface ContactThreadSummaryRow extends ContactThreadRow {
  message_count: number;
  last_message_body: string | null;
  last_author_role: string | null;
  user_username: string | null;
}

export interface ContactMessageRow {
  id: string;
  thread_id: string;
  author_role: 'user' | 'admin';
  author_user_id: string | null;
  author_name: string;
  body: string;
  email_provider_id: string | null;
  created_at: string;
}

export class ContactRepository {
  private readonly db: DatabaseAdapter;

  constructor(db: DatabaseAdapter) {
    this.db = db;
  }

  createThreadWithInitialMessage(input: {
    threadId: string;
    publicToken: string;
    userId: string | null;
    senderName: string;
    senderEmail: string;
    category: string;
    subject: string;
    pageUrl: string;
    status: ContactThreadStatus;
    unreadByAdmin: boolean;
    unreadByUser: boolean;
    messageId: string;
    authorRole: 'user' | 'admin';
    authorUserId: string | null;
    authorName: string;
    body: string;
    emailProviderId?: string | null;
    now: string;
  }): { thread: ContactThreadRow; message: ContactMessageRow } {
    return this.db.transaction(() => {
      this.db.run(
        `INSERT INTO contact_threads (
          id, public_token, user_id, sender_name, sender_email, category, subject, page_url,
          status, unread_by_admin, unread_by_user, last_message_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.threadId,
          input.publicToken,
          input.userId,
          input.senderName,
          input.senderEmail,
          input.category,
          input.subject,
          input.pageUrl,
          input.status,
          input.unreadByAdmin ? 1 : 0,
          input.unreadByUser ? 1 : 0,
          input.now,
          input.now,
          input.now
        ]
      );
      this.db.run(
        `INSERT INTO contact_messages (
          id, thread_id, author_role, author_user_id, author_name, body, email_provider_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.messageId,
          input.threadId,
          input.authorRole,
          input.authorUserId,
          input.authorName,
          input.body,
          input.emailProviderId ?? null,
          input.now
        ]
      );
      const thread = this.findThreadById(input.threadId)!;
      const message = this.db.get<ContactMessageRow>('SELECT * FROM contact_messages WHERE id = ?', [input.messageId])!;
      return { thread, message };
    });
  }

  appendMessage(input: {
    messageId: string;
    threadId: string;
    authorRole: 'user' | 'admin';
    authorUserId: string | null;
    authorName: string;
    body: string;
    emailProviderId?: string | null;
    nextStatus: ContactThreadStatus;
    unreadByAdmin: boolean;
    unreadByUser: boolean;
    now: string;
  }): ContactMessageRow {
    return this.db.transaction(() => {
      this.db.run(
        `INSERT INTO contact_messages (
          id, thread_id, author_role, author_user_id, author_name, body, email_provider_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.messageId,
          input.threadId,
          input.authorRole,
          input.authorUserId,
          input.authorName,
          input.body,
          input.emailProviderId ?? null,
          input.now
        ]
      );
      this.db.run(
        `UPDATE contact_threads
         SET status = ?, unread_by_admin = ?, unread_by_user = ?, last_message_at = ?, updated_at = ?
         WHERE id = ?`,
        [
          input.nextStatus,
          input.unreadByAdmin ? 1 : 0,
          input.unreadByUser ? 1 : 0,
          input.now,
          input.now,
          input.threadId
        ]
      );
      return this.db.get<ContactMessageRow>('SELECT * FROM contact_messages WHERE id = ?', [input.messageId])!;
    });
  }

  updateMessageEmailProviderId(messageId: string, providerId: string | null): void {
    this.db.run('UPDATE contact_messages SET email_provider_id = ? WHERE id = ?', [providerId, messageId]);
  }

  findThreadById(threadId: string): ContactThreadRow | null {
    return this.db.get<ContactThreadRow>('SELECT * FROM contact_threads WHERE id = ?', [threadId]);
  }

  findThreadByPublicToken(publicToken: string): ContactThreadRow | null {
    return this.db.get<ContactThreadRow>('SELECT * FROM contact_threads WHERE public_token = ?', [publicToken]);
  }

  /**
   * Retourne le fil de conversation unique canonique d'un participant (par user_id ou e-mail insensible à la casse).
   */
  findCanonicalThreadForParticipant(input: {
    userId?: string | null;
    email?: string | null;
  }): ContactThreadRow | null {
    const cleanUserId = input.userId?.trim() || null;
    const cleanEmail = input.email?.trim().toLowerCase() || null;

    if (cleanUserId && cleanEmail) {
      return this.db.get<ContactThreadRow>(
        `SELECT * FROM contact_threads
         WHERE user_id = ? OR LOWER(sender_email) = ?
         ORDER BY last_message_at DESC, created_at DESC, id DESC
         LIMIT 1`,
        [cleanUserId, cleanEmail]
      );
    }
    if (cleanUserId) {
      return this.db.get<ContactThreadRow>(
        `SELECT * FROM contact_threads
         WHERE user_id = ?
         ORDER BY last_message_at DESC, created_at DESC, id DESC
         LIMIT 1`,
        [cleanUserId]
      );
    }
    if (cleanEmail) {
      return this.db.get<ContactThreadRow>(
        `SELECT * FROM contact_threads
         WHERE LOWER(sender_email) = ?
         ORDER BY last_message_at DESC, created_at DESC, id DESC
         LIMIT 1`,
        [cleanEmail]
      );
    }
    return null;
  }

  updateThreadMetadata(
    threadId: string,
    patch: {
      userId?: string | null;
      senderName?: string;
      senderEmail?: string;
      category?: string;
      subject?: string;
      pageUrl?: string;
      now: string;
    }
  ): void {
    const sets: string[] = [];
    const params: Array<string | null> = [];
    if (patch.userId !== undefined) {
      sets.push('user_id = ?');
      params.push(patch.userId);
    }
    if (patch.senderName !== undefined) {
      sets.push('sender_name = ?');
      params.push(patch.senderName);
    }
    if (patch.senderEmail !== undefined) {
      sets.push('sender_email = ?');
      params.push(patch.senderEmail.toLowerCase());
    }
    if (patch.category !== undefined) {
      sets.push('category = ?');
      params.push(patch.category);
    }
    if (patch.subject !== undefined) {
      sets.push('subject = ?');
      params.push(patch.subject);
    }
    if (patch.pageUrl !== undefined) {
      sets.push('page_url = ?');
      params.push(patch.pageUrl);
    }
    if (sets.length === 0) return;
    sets.push('updated_at = ?');
    params.push(patch.now, threadId);
    this.db.run(`UPDATE contact_threads SET ${sets.join(', ')} WHERE id = ?`, params);
  }

  listMessagesByThreadId(threadId: string): ContactMessageRow[] {
    return this.db.all<ContactMessageRow>(
      'SELECT * FROM contact_messages WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC',
      [threadId]
    );
  }

  listThreadsForAdmin(input?: {
    status?: ContactThreadStatus | 'all';
    search?: string;
    limit?: number;
  }): ContactThreadSummaryRow[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (input?.status && input.status !== 'all') {
      clauses.push('t.status = ?');
      params.push(input.status);
    }
    if (input?.search && input.search.trim()) {
      const like = `%${input.search.trim().toLowerCase()}%`;
      clauses.push(
        '(LOWER(t.sender_name) LIKE ? OR LOWER(t.sender_email) LIKE ? OR LOWER(t.subject) LIKE ? OR EXISTS (SELECT 1 FROM contact_messages m WHERE m.thread_id = t.id AND LOWER(m.body) LIKE ?))'
      );
      params.push(like, like, like, like);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(200, Math.max(10, input?.limit ?? 100));
    params.push(limit);

    return this.db.all<ContactThreadSummaryRow>(
      `SELECT
         t.*,
         u.username AS user_username,
         (SELECT COUNT(*) FROM contact_messages m WHERE m.thread_id = t.id) AS message_count,
         (SELECT m.body FROM contact_messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_message_body,
         (SELECT m.author_role FROM contact_messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_author_role
       FROM contact_threads t
       LEFT JOIN users u ON u.id = t.user_id
       ${where}
       ORDER BY t.unread_by_admin DESC, t.last_message_at DESC
       LIMIT ?`,
      params
    );
  }

  listThreadsForUser(userId: string, userEmail?: string): ContactThreadSummaryRow[] {
    const normalizedEmail = userEmail?.trim().toLowerCase() || '';
    const where = normalizedEmail
      ? '(t.user_id = ? OR LOWER(t.sender_email) = ?)'
      : 't.user_id = ?';
    const params = normalizedEmail ? [userId, normalizedEmail] : [userId];

    return this.db.all<ContactThreadSummaryRow>(
      `SELECT
         t.*,
         u.username AS user_username,
         (SELECT COUNT(*) FROM contact_messages m WHERE m.thread_id = t.id) AS message_count,
         (SELECT m.body FROM contact_messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_message_body,
         (SELECT m.author_role FROM contact_messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_author_role
       FROM contact_threads t
       LEFT JOIN users u ON u.id = t.user_id
       WHERE ${where}
       ORDER BY t.unread_by_user DESC, t.last_message_at DESC
       LIMIT 50`,
      params
    );
  }

  getAdminBadgeCounts(): { openCount: number; unreadCount: number; totalCount: number } {
    const row = this.db.get<{ open_count: number; unread_count: number; total_count: number }>(
      `SELECT
         SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open_count,
         SUM(CASE WHEN unread_by_admin = 1 THEN 1 ELSE 0 END) AS unread_count,
         COUNT(*) AS total_count
       FROM contact_threads`
    );
    return {
      openCount: Number(row?.open_count ?? 0),
      unreadCount: Number(row?.unread_count ?? 0),
      totalCount: Number(row?.total_count ?? 0)
    };
  }

  markReadByAdmin(threadId: string): void {
    this.db.run('UPDATE contact_threads SET unread_by_admin = 0 WHERE id = ? AND unread_by_admin = 1', [threadId]);
  }

  markReadByUser(threadId: string): void {
    this.db.run('UPDATE contact_threads SET unread_by_user = 0 WHERE id = ? AND unread_by_user = 1', [threadId]);
  }

  updateStatus(threadId: string, status: ContactThreadStatus, now: string): boolean {
    const res = this.db.run(
      'UPDATE contact_threads SET status = ?, unread_by_admin = CASE WHEN ? = \'closed\' THEN 0 ELSE unread_by_admin END, updated_at = ? WHERE id = ?',
      [status, status, now, threadId]
    );
    return res.changes > 0;
  }

  deleteThread(threadId: string): boolean {
    const res = this.db.run('DELETE FROM contact_threads WHERE id = ?', [threadId]);
    return res.changes > 0;
  }
}
