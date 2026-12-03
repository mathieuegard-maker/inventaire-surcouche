<!-- src/client/views/SupportThreadView.vue -->
<!-- Fil de discussion Support dédié (/support/:token) accessible depuis le bouton « Répondre à ce message » des e-mails ou depuis Mon Profil. -->
<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { ArrowLeft, Mail, RefreshCw, Send } from '@lucide/vue';
import { apiRequest, ApiClientError } from '../api/client';
import { useAuthStore } from '../stores/auth.store';
import { useUiStore } from '../stores/ui.store';
import { t } from '../../shared/locales';
import type { ContactCategory } from '../../shared/schemas';
import type { ContactThreadStatus, PublicSupportThreadView } from '../../shared/types/domain.types';

const route = useRoute();
const authStore = useAuthStore();
const uiStore = useUiStore();

const token = computed(() => String(route.params.token ?? '').trim());
const loading = ref(true);
const errorMsg = ref('');
const thread = ref<PublicSupportThreadView | null>(null);

const replyBody = ref('');
const websiteHoneypot = ref('');
const sending = ref(false);
const replyError = ref('');
const messagesEndRef = ref<HTMLElement | null>(null);

const canSubmit = computed(() => replyBody.value.trim().length >= 2 && !sending.value);

function getCategoryLabel(category: ContactCategory): string {
  if (category === 'question') return t('contact.categoryQuestion');
  if (category === 'bug') return t('contact.categoryBug');
  if (category === 'suggestion') return t('contact.categorySuggestion');
  return t('contact.categoryOther');
}

function getStatusLabel(status: ContactThreadStatus): string {
  if (status === 'open') return t('admin.messagesStatus_open');
  if (status === 'replied') return t('admin.messagesStatus_replied');
  return t('admin.messagesStatus_closed');
}

function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat('fr-FR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  }).format(d);
}

function scrollToBottom(): void {
  void nextTick(() => {
    messagesEndRef.value?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  });
}

async function loadThread(): Promise<void> {
  if (!token.value) {
    loading.value = false;
    errorMsg.value = t('contact.supportNotFound');
    return;
  }
  loading.value = true;
  errorMsg.value = '';
  try {
    const res = await apiRequest<{ ok: true; thread: PublicSupportThreadView }>(
      `/api/contact/threads/${encodeURIComponent(token.value)}`
    );
    thread.value = res.thread;
  } catch (err) {
    thread.value = null;
    errorMsg.value = err instanceof ApiClientError ? err.message : t('contact.supportNotFound');
  } finally {
    loading.value = false;
  }
}

async function handleSendReply(): Promise<void> {
  if (!thread.value || !canSubmit.value) return;
  replyError.value = '';
  sending.value = true;
  try {
    const res = await apiRequest<{ ok: true; thread: PublicSupportThreadView; delivered: boolean }>(
      `/api/contact/threads/${encodeURIComponent(token.value)}/reply`,
      {
        method: 'POST',
        body: {
          message: replyBody.value.trim(),
          website: websiteHoneypot.value
        }
      }
    );
    thread.value = res.thread;
    replyBody.value = '';
    uiStore.pushToast(t('contact.supportReplySentToast'), 'success');
    scrollToBottom();
  } catch (err) {
    replyError.value = err instanceof ApiClientError ? err.message : t('app.retry');
  } finally {
    sending.value = false;
  }
}

function handleReplyKeydown(event: KeyboardEvent): void {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && canSubmit.value) {
    event.preventDefault();
    void handleSendReply();
  }
}

onMounted(() => {
  void loadThread();
});

watch(token, () => {
  void loadThread();
});
</script>

<template>
  <section class="ds-stack support-view">
    <div class="ds-row ds-row--between support-topbar">
      <router-link
        :to="authStore.isAuthenticated ? '/profile?tab=help' : '/login'"
        class="ds-btn ds-btn--sm ds-btn--ghost"
      >
        <ArrowLeft :size="15" aria-hidden="true" />
        {{ authStore.isAuthenticated ? t('contact.supportBackAppBtn') : t('contact.supportLoginBtn') }}
      </router-link>

      <button v-if="thread" type="button" class="ds-btn ds-btn--sm" :disabled="loading" @click="loadThread">
        <RefreshCw :size="14" aria-hidden="true" />
        {{ t('admin.messagesRefreshBtn') }}
      </button>
    </div>

    <div v-if="loading && !thread" class="ds-card ds-text-muted">{{ t('app.loading') }}</div>

    <div v-else-if="errorMsg || !thread" class="ds-card ds-stack">
      <div class="ds-banner ds-banner--danger" role="alert">
        {{ errorMsg || t('contact.supportNotFound') }}
      </div>
      <div class="ds-row">
        <router-link
          :to="authStore.isAuthenticated ? '/dashboard' : '/login'"
          class="ds-btn ds-btn--primary"
        >
          {{ authStore.isAuthenticated ? t('contact.supportBackAppBtn') : t('contact.supportLoginBtn') }}
        </router-link>
      </div>
    </div>

    <template v-else>
      <header class="ds-card ds-stack--sm">
        <div class="ds-row support-title-row">
          <Mail :size="18" class="support-accent-icon" aria-hidden="true" />
          <h1>{{ thread.subject }}</h1>
        </div>
        <p class="ds-text-muted support-subtitle">{{ t('contact.supportPageSubtitle') }}</p>
        <div class="ds-chips">
          <span class="ds-badge" :class="`support-status--${thread.status}`">
            {{ getStatusLabel(thread.status) }}
          </span>
          <span class="ds-chip">{{ getCategoryLabel(thread.category) }}</span>
          <span class="ds-chip">{{ t('contact.myThreadsCount', { count: thread.messages.length }) }}</span>
        </div>
      </header>

      <div v-if="thread.status === 'closed'" class="ds-banner" role="status">
        {{ t('contact.supportClosedNotice') }}
      </div>

      <!-- Fil des messages -->
      <div class="ds-card ds-stack support-messages-card">
        <article
          v-for="msg in thread.messages"
          :key="msg.id"
          class="support-bubble"
          :class="msg.authorRole === 'user' ? 'support-bubble--user' : 'support-bubble--admin'"
        >
          <div class="ds-row ds-row--between support-bubble__head">
            <strong>
              {{
                msg.authorRole === 'admin'
                  ? t('contact.supportAdminName')
                  : `${t('contact.supportYouLabel')} (${msg.authorName})`
              }}
            </strong>
            <time class="ds-text-muted" :datetime="msg.createdAt">
              {{ formatDateTime(msg.createdAt) }}
            </time>
          </div>
          <div class="support-bubble__body">{{ msg.body }}</div>
        </article>
        <div ref="messagesEndRef" />
      </div>

      <!-- Formulaire de réponse -->
      <form class="ds-card ds-stack--sm" @submit.prevent="handleSendReply">
        <div v-if="replyError" class="ds-banner ds-banner--danger" role="alert">
          {{ replyError }}
        </div>

        <!-- Honeypot anti-spam -->
        <div class="support-hp" aria-hidden="true">
          <label for="support-website">Site web</label>
          <input
            id="support-website"
            v-model="websiteHoneypot"
            type="text"
            name="website"
            tabindex="-1"
            autocomplete="off"
          />
        </div>

        <div class="ds-field">
          <label class="ds-label" for="support-reply-input">{{ t('contact.supportReplyLabel') }}</label>
          <textarea
            id="support-reply-input"
            v-model="replyBody"
            rows="4"
            class="ds-textarea"
            :placeholder="t('contact.supportReplyPlaceholder')"
            minlength="2"
            maxlength="4000"
            required
            @keydown="handleReplyKeydown"
          />
        </div>

        <div class="ds-row ds-row--between support-reply-footer">
          <span class="ds-text-muted support-hint">{{ t('contact.supportReplyHint') }}</span>
          <button type="submit" class="ds-btn ds-btn--primary" :disabled="!canSubmit">
            <Send :size="15" aria-hidden="true" />
            {{ sending ? t('contact.supportSendingReplyBtn') : t('contact.supportSendReplyBtn') }}
          </button>
        </div>
      </form>
    </template>
  </section>
</template>

<style scoped>
.support-view {
  max-inline-size: 760px;
  margin-inline: auto;
  width: 100%;
}

.support-topbar {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.support-title-row {
  align-items: center;
  gap: var(--space-2);
}

.support-title-row h1 {
  margin: 0;
  font-size: var(--text-h2);
}

.support-accent-icon {
  color: var(--accent);
  flex-shrink: 0;
}

.support-subtitle {
  margin: 0;
  font-size: 0.88rem;
}

.support-status--open {
  background: var(--warning-bg);
  color: var(--warning-text);
}

.support-status--replied {
  background: var(--success-bg);
  color: var(--success-text);
}

.support-status--closed {
  background: var(--bg-elevated);
  color: var(--text-muted);
}

.support-messages-card {
  gap: var(--space-3);
}

.support-bubble {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-4);
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  max-inline-size: 92%;
}

.support-bubble--admin {
  align-self: flex-start;
  background: var(--bg-subtle);
  border-color: var(--border-subtle);
}

.support-bubble--user {
  align-self: flex-end;
  background: var(--accent-soft);
  border-color: var(--accent-border);
}

.support-bubble__head {
  gap: var(--space-3);
  flex-wrap: wrap;
  font-size: 0.82rem;
}

.support-bubble__body {
  white-space: pre-wrap;
  word-break: break-word;
  line-height: 1.55;
  font-size: 0.94rem;
  color: var(--text-primary);
}

.support-reply-footer {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.support-hint {
  font-size: 0.8rem;
  flex: 1;
  min-inline-size: 200px;
}

.support-hp {
  position: absolute;
  inset-inline-start: -9999px;
  width: 1px;
  height: 1px;
  overflow: hidden;
  pointer-events: none;
}
</style>
