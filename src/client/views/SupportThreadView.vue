<!-- src/client/views/SupportThreadView.vue -->
<!-- Fil de discussion Support dédié (/support/:token) accessible depuis le bouton « Répondre à ce message » des e-mails ou depuis Mon Profil. -->
<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { ArrowLeft, Mail, RefreshCw } from '@lucide/vue';
import SupportConversationCard from '../components/contact/SupportConversationCard.vue';
import { apiRequest } from '../api/client';
import { getErrorMessage } from '../utils/error.util';
import { useAuthStore } from '../stores/auth.store';
import { t } from '../../shared/locales';
import type { ContactCategory } from '../../shared/schemas';
import type { ContactThreadStatus, PublicSupportThreadView } from '../../shared/types/domain.types';

const route = useRoute();
const authStore = useAuthStore();

const token = computed(() => String(route.params.token ?? '').trim());
const loading = ref(true);
const errorMsg = ref('');
const thread = ref<PublicSupportThreadView | null>(null);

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
    errorMsg.value = getErrorMessage(err, t('contact.supportNotFound'));
  } finally {
    loading.value = false;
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
          <h1>{{ t('contact.myConversationTitle') }}</h1>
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

      <SupportConversationCard :thread="thread" @updated="thread = $event" />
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
</style>
