<!-- src/client/components/contact/SupportConversationCard.vue -->
<!-- Brique DRY unique d'affichage d'une conversation support utilisateur <-> admin (réutilisée par SupportThreadView et Mon Profil). -->
<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import { Send } from '@lucide/vue';
import { apiRequest } from '../../api/client';
import { getErrorMessage } from '../../utils/error.util';
import { useUiStore } from '../../stores/ui.store';
import { t } from '../../../shared/locales';
import type { PublicSupportThreadView } from '../../../shared/types/domain.types';

const props = withDefaults(
  defineProps<{
    thread: PublicSupportThreadView;
    embedded?: boolean;
  }>(),
  {
    embedded: false
  }
);

const emit = defineEmits<{
  (e: 'updated', thread: PublicSupportThreadView): void;
}>();

const uiStore = useUiStore();

const replyBody = ref('');
const websiteHoneypot = ref('');
const sending = ref(false);
const replyError = ref('');
const messagesBoxRef = ref<HTMLElement | null>(null);

const canSubmit = computed(() => replyBody.value.trim().length >= 2 && !sending.value);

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
    const el = messagesBoxRef.value;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  });
}

async function handleSendReply(): Promise<void> {
  if (!canSubmit.value) return;
  replyError.value = '';
  sending.value = true;
  try {
    const res = await apiRequest<{ ok: true; thread: PublicSupportThreadView; delivered: boolean }>(
      `/api/contact/threads/${encodeURIComponent(props.thread.publicToken)}/reply`,
      {
        method: 'POST',
        body: {
          message: replyBody.value.trim(),
          website: websiteHoneypot.value
        }
      }
    );
    replyBody.value = '';
    emit('updated', res.thread);
    uiStore.pushToast(t('contact.supportReplySentToast'), 'success');
    scrollToBottom();
  } catch (err) {
    replyError.value = getErrorMessage(err);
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
</script>

<template>
  <div class="ds-stack">
    <div v-if="thread.status === 'closed'" class="ds-banner" role="status">
      {{ t('contact.supportClosedNotice') }}
    </div>

    <!-- Fil des messages -->
    <div
      ref="messagesBoxRef"
      class="support-conv-messages"
      :class="{ 'ds-card': !embedded, 'support-conv-messages--embedded': embedded }"
    >
      <article
        v-for="msg in thread.messages"
        :key="msg.id"
        class="support-conv-bubble"
        :class="msg.authorRole === 'user' ? 'support-conv-bubble--user' : 'support-conv-bubble--admin'"
      >
        <div class="ds-row ds-row--between support-conv-bubble__head">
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
        <div class="support-conv-bubble__body">{{ msg.body }}</div>
      </article>
    </div>

    <!-- Formulaire de réponse -->
    <form
      class="ds-stack--sm"
      :class="{ 'ds-card': !embedded, 'support-conv-form--embedded': embedded }"
      @submit.prevent="handleSendReply"
    >
      <div v-if="replyError" class="ds-banner ds-banner--danger" role="alert">
        {{ replyError }}
      </div>

      <!-- Honeypot anti-spam -->
      <div class="support-conv-hp" aria-hidden="true">
        <label :for="`support-website-${thread.id}`">Site web</label>
        <input
          :id="`support-website-${thread.id}`"
          v-model="websiteHoneypot"
          type="text"
          name="website"
          tabindex="-1"
          autocomplete="off"
        />
      </div>

      <div class="ds-field">
        <label class="ds-label" :for="`support-reply-input-${thread.id}`">
          {{ t('contact.supportReplyLabel') }}
        </label>
        <textarea
          :id="`support-reply-input-${thread.id}`"
          v-model="replyBody"
          rows="3"
          class="ds-textarea"
          :placeholder="t('contact.supportReplyPlaceholder')"
          minlength="2"
          maxlength="4000"
          required
          @keydown="handleReplyKeydown"
        />
      </div>

      <div class="ds-row ds-row--between support-conv-footer">
        <span class="ds-text-muted support-conv-hint">{{ t('contact.supportReplyHint') }}</span>
        <button type="submit" class="ds-btn ds-btn--primary" :disabled="!canSubmit">
          <Send :size="15" aria-hidden="true" />
          {{ sending ? t('contact.supportSendingReplyBtn') : t('contact.supportSendReplyBtn') }}
        </button>
      </div>
    </form>
  </div>
</template>

<style scoped>
.support-conv-messages {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.support-conv-messages--embedded {
  max-block-size: 52dvh;
  overflow-y: auto;
  padding-inline-end: var(--space-1);
}

.support-conv-form--embedded {
  padding-block-start: var(--space-3);
  border-top: 1px solid var(--border-subtle);
}

.support-conv-bubble {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-4);
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  max-inline-size: 92%;
}

.support-conv-bubble--admin {
  align-self: flex-start;
  background: var(--bg-subtle);
  border-color: var(--border-subtle);
}

.support-conv-bubble--user {
  align-self: flex-end;
  background: var(--accent-soft);
  border-color: var(--accent-border);
}

.support-conv-bubble__head {
  gap: var(--space-3);
  flex-wrap: wrap;
  font-size: 0.82rem;
}

.support-conv-bubble__body {
  white-space: pre-wrap;
  word-break: break-word;
  line-height: 1.55;
  font-size: 0.94rem;
  color: var(--text-primary);
}

.support-conv-footer {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.support-conv-hint {
  font-size: 0.8rem;
  flex: 1;
  min-inline-size: 200px;
}

.support-conv-hp {
  position: absolute;
  inset-inline-start: -9999px;
  width: 1px;
  height: 1px;
  overflow: hidden;
  pointer-events: none;
}
</style>
