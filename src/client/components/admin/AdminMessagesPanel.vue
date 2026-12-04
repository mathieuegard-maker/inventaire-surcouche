<!-- src/client/components/admin/AdminMessagesPanel.vue -->
<!-- Messagerie support bidirectionnelle Admin (contact@mabibliocloud.fr) : liste filtrable, fil de discussion, réponse par e-mail et nouveau message. -->
<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue';
import {
  CheckCircle2,
  ChevronLeft,
  Copy,
  Mail,
  MessageSquare,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Trash2,
  User
} from '@lucide/vue';
import BaseModal from '../base/BaseModal.vue';
import { apiRequest, ApiClientError } from '../../api/client';
import { useUiStore } from '../../stores/ui.store';
import { t, type TranslationKey } from '../../../shared/locales';
import type { ContactCategory } from '../../../shared/schemas';
import type {
  AdminUserView,
  ContactThreadDetailView,
  ContactThreadStatus,
  ContactThreadSummaryView
} from '../../../shared/types/domain.types';

const props = defineProps<{
  initialThreadId?: string | null;
}>();

const emit = defineEmits<{
  (e: 'counts-changed', counts: { openCount: number; unreadCount: number; totalCount: number }): void;
  (e: 'thread-selected', threadId: string | null): void;
}>();

const uiStore = useUiStore();

type StatusFilter = 'all' | ContactThreadStatus;

const statusFilter = ref<StatusFilter>('all');
const searchQuery = ref('');
const threads = ref<ContactThreadSummaryView[]>([]);
const counts = ref({ openCount: 0, unreadCount: 0, totalCount: 0 });
const listLoading = ref(false);

const selectedThreadId = ref<string | null>(props.initialThreadId ?? null);
const activeThread = ref<ContactThreadDetailView | null>(null);
const detailLoading = ref(false);

const replyBody = ref('');
const replySending = ref(false);
const statusUpdating = ref(false);
const messagesScrollRef = ref<HTMLElement | null>(null);

// Modale Confirmation Suppression (obligatoire)
const deleteConfirmOpen = ref(false);
const deletingThread = ref(false);

// Modale Nouveau Message sortant (contact@mabibliocloud.fr)
const composeOpen = ref(false);
const composeSending = ref(false);
const registeredUsers = ref<AdminUserView[]>([]);
const usersLoaded = ref(false);
const composeForm = reactive({
  selectedUserId: '',
  recipientEmail: '',
  recipientName: '',
  category: 'other' as ContactCategory,
  subject: '',
  message: ''
});

const FILTER_OPTIONS: ReadonlyArray<{ value: StatusFilter; labelKey: TranslationKey }> = [
  { value: 'open', labelKey: 'admin.messagesFilterOpen' },
  { value: 'replied', labelKey: 'admin.messagesFilterReplied' },
  { value: 'closed', labelKey: 'admin.messagesFilterClosed' },
  { value: 'all', labelKey: 'admin.messagesFilterAll' }
];

const CATEGORY_OPTIONS: ReadonlyArray<{ value: ContactCategory; labelKey: TranslationKey }> = [
  { value: 'question', labelKey: 'contact.categoryQuestion' },
  { value: 'bug', labelKey: 'contact.categoryBug' },
  { value: 'suggestion', labelKey: 'contact.categorySuggestion' },
  { value: 'other', labelKey: 'contact.categoryOther' }
];

const canSendReply = computed(() => replyBody.value.trim().length >= 2 && !replySending.value);
const canSendCompose = computed(
  () =>
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(composeForm.recipientEmail.trim()) &&
    composeForm.subject.trim().length >= 2 &&
    composeForm.message.trim().length >= 2 &&
    !composeSending.value
);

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

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat('fr-FR', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  }).format(d);
}

function scrollToLatestMessage(): void {
  void nextTick(() => {
    const el = messagesScrollRef.value;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  });
}

async function loadThreads(): Promise<void> {
  listLoading.value = true;
  try {
    const params = new URLSearchParams();
    params.set('status', statusFilter.value);
    if (searchQuery.value.trim()) params.set('search', searchQuery.value.trim());
    const res = await apiRequest<{
      ok: true;
      threads: ContactThreadSummaryView[];
      counts: { openCount: number; unreadCount: number; totalCount: number };
    }>(`/api/admin/messages?${params.toString()}`);
    threads.value = res.threads;
    counts.value = res.counts;
    emit('counts-changed', res.counts);
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    listLoading.value = false;
  }
}

async function openThread(threadId: string, syncUrl = true): Promise<void> {
  selectedThreadId.value = threadId;
  if (syncUrl) {
    emit('thread-selected', threadId);
  }
  detailLoading.value = true;
  try {
    const res = await apiRequest<{ ok: true; thread: ContactThreadDetailView }>(
      `/api/admin/messages/${encodeURIComponent(threadId)}`
    );
    activeThread.value = res.thread;
    // Met à jour le marqueur non lu localement dans la liste sans attendre un nouvel appel
    const item = threads.value.find((th) => th.id === threadId);
    if (item && item.unreadByAdmin) {
      item.unreadByAdmin = false;
      counts.value = {
        ...counts.value,
        unreadCount: Math.max(0, counts.value.unreadCount - 1)
      };
      emit('counts-changed', counts.value);
    }
    scrollToLatestMessage();
  } catch (err) {
    activeThread.value = null;
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    detailLoading.value = false;
  }
}

function closeActiveThreadOnMobile(): void {
  selectedThreadId.value = null;
  activeThread.value = null;
  emit('thread-selected', null);
}

async function handleSendReply(): Promise<void> {
  if (!activeThread.value || !canSendReply.value) return;
  replySending.value = true;
  try {
    const res = await apiRequest<{ ok: true; thread: ContactThreadDetailView; delivered: boolean }>(
      `/api/admin/messages/${encodeURIComponent(activeThread.value.id)}/reply`,
      {
        method: 'POST',
        body: { message: replyBody.value.trim() }
      }
    );
    activeThread.value = res.thread;
    replyBody.value = '';
    uiStore.pushToast(
      res.delivered ? t('admin.messagesReplySentToast') : t('admin.messagesReplySavedNoSmtpToast'),
      res.delivered ? 'success' : 'info'
    );
    scrollToLatestMessage();
    await loadThreads();
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    replySending.value = false;
  }
}

function handleReplyKeydown(event: KeyboardEvent): void {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && canSendReply.value) {
    event.preventDefault();
    void handleSendReply();
  }
}

async function handleToggleStatus(): Promise<void> {
  if (!activeThread.value || statusUpdating.value) return;
  const nextStatus: ContactThreadStatus = activeThread.value.status === 'closed' ? 'open' : 'closed';
  statusUpdating.value = true;
  try {
    const res = await apiRequest<{ ok: true; thread: ContactThreadDetailView }>(
      `/api/admin/messages/${encodeURIComponent(activeThread.value.id)}/status`,
      {
        method: 'PATCH',
        body: { status: nextStatus }
      }
    );
    activeThread.value = res.thread;
    uiStore.pushToast(t('admin.messagesStatusUpdatedToast'), 'success');
    await loadThreads();
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    statusUpdating.value = false;
  }
}

async function handleCopySupportLink(): Promise<void> {
  if (!activeThread.value) return;
  const url = `${window.location.origin}/support/${activeThread.value.publicToken}`;
  try {
    await navigator.clipboard.writeText(url);
    uiStore.pushToast(t('admin.messagesSupportLinkCopiedToast'), 'success');
  } catch {
    uiStore.pushToast(url, 'info', 6000);
  }
}

async function confirmDeleteThread(): Promise<void> {
  if (!activeThread.value || deletingThread.value) return;
  deletingThread.value = true;
  const idToDelete = activeThread.value.id;
  try {
    await apiRequest(`/api/admin/messages/${encodeURIComponent(idToDelete)}`, {
      method: 'DELETE'
    });
    deleteConfirmOpen.value = false;
    activeThread.value = null;
    selectedThreadId.value = null;
    emit('thread-selected', null);
    uiStore.pushToast(t('admin.messagesDeletedToast'), 'info');
    await loadThreads();
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    deletingThread.value = false;
  }
}

async function openComposeModal(): Promise<void> {
  composeForm.selectedUserId = '';
  composeForm.recipientEmail = '';
  composeForm.recipientName = '';
  composeForm.category = 'other';
  composeForm.subject = '';
  composeForm.message = '';
  composeOpen.value = true;

  if (!usersLoaded.value) {
    try {
      const res = await apiRequest<{ ok: true; users: AdminUserView[] }>('/api/admin/users');
      registeredUsers.value = res.users;
      usersLoaded.value = true;
    } catch {
      // Saisie libre d'e-mail reste disponible
    }
  }
}

function handlePickedUserChange(): void {
  const picked = registeredUsers.value.find((u) => u.id === composeForm.selectedUserId);
  if (picked) {
    composeForm.recipientEmail = picked.email;
    composeForm.recipientName = picked.username;
  }
}

async function handleSubmitCompose(): Promise<void> {
  if (!canSendCompose.value) return;
  composeSending.value = true;
  try {
    const res = await apiRequest<{ ok: true; thread: ContactThreadDetailView; delivered: boolean }>(
      '/api/admin/messages/compose',
      {
        method: 'POST',
        body: {
          recipientEmail: composeForm.recipientEmail.trim(),
          recipientName: composeForm.recipientName.trim() || undefined,
          userId: composeForm.selectedUserId || null,
          category: composeForm.category,
          subject: composeForm.subject.trim(),
          message: composeForm.message.trim()
        }
      }
    );
    composeOpen.value = false;
    statusFilter.value = 'all';
    activeThread.value = res.thread;
    selectedThreadId.value = res.thread.id;
    emit('thread-selected', res.thread.id);
    uiStore.pushToast(
      res.delivered ? t('admin.messagesComposeSentToast') : t('admin.messagesComposeSavedNoSmtpToast'),
      res.delivered ? 'success' : 'info'
    );
    await loadThreads();
    scrollToLatestMessage();
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    composeSending.value = false;
  }
}

watch(statusFilter, () => {
  void loadThreads();
});

watch(
  () => props.initialThreadId,
  (nextId) => {
    if (nextId && nextId !== selectedThreadId.value) {
      void openThread(nextId, false);
    }
  }
);

onMounted(async () => {
  await loadThreads();
  if (props.initialThreadId) {
    await openThread(props.initialThreadId, false);
  }
});
</script>

<template>
  <div class="ds-stack">
    <!-- Barre d'actions & filtres -->
    <div class="ds-card ds-stack--sm">
      <div class="ds-row ds-row--between msg-header-bar">
        <div class="ds-row">
          <Mail :size="18" class="msg-accent-icon" aria-hidden="true" />
          <h2>{{ t('admin.messagesTitle') }}</h2>
        </div>
        <div class="ds-row">
          <button type="button" class="ds-btn ds-btn--sm ds-btn--primary" @click="openComposeModal">
            <Plus :size="14" aria-hidden="true" />
            {{ t('admin.messagesNewBtn') }}
          </button>
          <button type="button" class="ds-btn ds-btn--sm" :disabled="listLoading" @click="loadThreads">
            <RefreshCw :size="14" aria-hidden="true" />
            {{ t('admin.messagesRefreshBtn') }}
          </button>
        </div>
      </div>

      <div class="ds-row ds-row--between msg-filters-row">
        <div class="ds-row msg-filter-pills" role="group">
          <button
            v-for="opt in FILTER_OPTIONS"
            :key="opt.value"
            type="button"
            class="ds-btn ds-btn--sm"
            :class="{ 'ds-btn--primary': statusFilter === opt.value }"
            @click="statusFilter = opt.value"
          >
            {{ t(opt.labelKey) }}
            <span v-if="opt.value === 'open' && counts.openCount > 0" class="msg-pill-count">
              {{ counts.openCount }}
            </span>
          </button>
        </div>

        <form class="ds-row msg-search-form" @submit.prevent="loadThreads">
          <input
            v-model="searchQuery"
            type="search"
            class="ds-input msg-search-input"
            :placeholder="t('admin.messagesSearchPlaceholder')"
            :aria-label="t('admin.messagesSearchPlaceholder')"
          />
          <button type="submit" class="ds-btn ds-btn--sm" :disabled="listLoading">
            <Search :size="14" aria-hidden="true" />
            {{ t('app.search') }}
          </button>
        </form>
      </div>
    </div>

    <!-- Espace Maître / Détail responsive -->
    <div class="msg-split" :class="{ 'msg-split--detail-open': Boolean(selectedThreadId) }">
      <!-- Liste des fils -->
      <aside class="ds-card msg-list-pane" :aria-label="t('admin.tabMessages')">
        <p v-if="listLoading && threads.length === 0" class="ds-text-muted msg-empty">
          {{ t('app.loading') }}
        </p>
        <p v-else-if="threads.length === 0" class="ds-text-muted msg-empty">
          {{ t('admin.messagesEmptyList') }}
        </p>
        <ul v-else class="msg-thread-list">
          <li v-for="th in threads" :key="th.id">
            <button
              type="button"
              class="msg-thread-item"
              :class="{
                'msg-thread-item--active': selectedThreadId === th.id,
                'msg-thread-item--unread': th.unreadByAdmin
              }"
              @click="openThread(th.id)"
            >
              <div class="ds-row ds-row--between msg-thread-item__top">
                <strong class="msg-thread-item__sender">{{ th.senderName }}</strong>
                <span class="ds-text-muted msg-thread-item__date">{{ formatDateTime(th.lastMessageAt) }}</span>
              </div>
              <div class="msg-thread-item__subject">{{ th.subject }}</div>
              <p class="msg-thread-item__preview ds-text-muted">{{ th.lastMessagePreview }}</p>
              <div class="ds-chips msg-thread-item__meta">
                <span v-if="th.unreadByAdmin" class="ds-badge msg-badge--unread">
                  {{ t('admin.messagesUnreadBadge') }}
                </span>
                <span class="ds-badge" :class="`msg-badge--${th.status}`">
                  {{ getStatusLabel(th.status) }}
                </span>
                <span class="ds-chip">{{ getCategoryLabel(th.category) }}</span>
                <span class="ds-text-muted msg-thread-item__count">
                  {{ t('contact.myThreadsCount', { count: th.messageCount }) }}
                </span>
              </div>
            </button>
          </li>
        </ul>
      </aside>

      <!-- Détail conversation + réponse -->
      <section class="ds-card msg-detail-pane">
        <div v-if="!selectedThreadId" class="msg-placeholder ds-text-muted">
          <MessageSquare :size="28" aria-hidden="true" />
          <p>{{ t('admin.messagesSelectPrompt') }}</p>
        </div>

        <p v-else-if="detailLoading && !activeThread" class="ds-text-muted msg-empty">
          {{ t('app.loading') }}
        </p>

        <template v-else-if="activeThread">
          <header class="msg-detail-head">
            <button
              type="button"
              class="ds-btn ds-btn--sm ds-btn--ghost msg-mobile-back"
              @click="closeActiveThreadOnMobile"
            >
              <ChevronLeft :size="16" aria-hidden="true" />
              {{ t('admin.messagesBackToListBtn') }}
            </button>

            <div class="ds-row ds-row--between msg-detail-head__top">
              <div class="ds-stack--xs msg-detail-head__title">
                <h3>{{ activeThread.subject }}</h3>
                <div class="ds-chips">
                  <span class="ds-badge" :class="`msg-badge--${activeThread.status}`">
                    {{ getStatusLabel(activeThread.status) }}
                  </span>
                  <span class="ds-chip">{{ getCategoryLabel(activeThread.category) }}</span>
                  <span class="ds-chip">
                    <User :size="12" aria-hidden="true" />
                    {{ activeThread.senderName }} · {{ activeThread.senderEmail }}
                  </span>
                  <span v-if="activeThread.username" class="ds-badge ds-badge--accent">
                    {{ t('admin.messagesAccountLinked', { username: activeThread.username }) }}
                  </span>
                  <span v-else class="ds-chip">
                    {{ t('admin.messagesVisitorTag') }}
                  </span>
                  <span v-if="activeThread.pageUrl" class="ds-text-muted msg-origin-page">
                    {{ t('admin.messagesPageOrigin', { page: activeThread.pageUrl }) }}
                  </span>
                </div>
              </div>

              <div class="ds-row msg-detail-actions">
                <button
                  type="button"
                  class="ds-btn ds-btn--sm"
                  :disabled="statusUpdating"
                  @click="handleToggleStatus"
                >
                  <RotateCcw v-if="activeThread.status === 'closed'" :size="14" aria-hidden="true" />
                  <CheckCircle2 v-else :size="14" aria-hidden="true" />
                  {{
                    activeThread.status === 'closed'
                      ? t('admin.messagesReopenBtn')
                      : t('admin.messagesMarkClosedBtn')
                  }}
                </button>
                <button type="button" class="ds-btn ds-btn--sm" @click="handleCopySupportLink">
                  <Copy :size="14" aria-hidden="true" />
                  {{ t('admin.messagesCopySupportLinkBtn') }}
                </button>
                <button
                  type="button"
                  class="ds-btn ds-btn--sm ds-btn--danger"
                  @click="deleteConfirmOpen = true"
                >
                  <Trash2 :size="14" aria-hidden="true" />
                  {{ t('admin.messagesDeleteBtn') }}
                </button>
              </div>
            </div>
          </header>

          <!-- Historique chronologique -->
          <div ref="messagesScrollRef" class="msg-bubbles">
            <article
              v-for="msg in activeThread.messages"
              :key="msg.id"
              class="msg-bubble"
              :class="msg.authorRole === 'admin' ? 'msg-bubble--admin' : 'msg-bubble--user'"
            >
              <div class="ds-row ds-row--between msg-bubble__head">
                <strong>
                  {{ msg.authorRole === 'admin' ? t('admin.messagesAdminLabel') : msg.authorName }}
                </strong>
                <div class="ds-row msg-bubble__meta">
                  <span v-if="msg.authorRole === 'admin'" class="ds-chip msg-mail-chip">
                    {{ msg.emailSent ? t('admin.messagesEmailSentBadge') : t('admin.messagesEmailLocalBadge') }}
                  </span>
                  <time class="ds-text-muted" :datetime="msg.createdAt">
                    {{ formatDateTime(msg.createdAt) }}
                  </time>
                </div>
              </div>
              <div class="msg-bubble__body">{{ msg.body }}</div>
            </article>
          </div>

          <!-- Formulaire de réponse Admin -->
          <form class="msg-reply-form ds-stack--sm" @submit.prevent="handleSendReply">
            <label class="ds-label" for="admin-msg-reply">{{ t('admin.messagesReplyLabel') }}</label>
            <textarea
              id="admin-msg-reply"
              v-model="replyBody"
              rows="4"
              class="ds-textarea"
              :placeholder="t('admin.messagesReplyPlaceholder')"
              maxlength="6000"
              @keydown="handleReplyKeydown"
            />
            <div class="ds-row ds-row--between msg-reply-footer">
              <span class="ds-text-muted msg-sender-hint">
                {{ t('admin.messagesSenderIdentityHint') }}
              </span>
              <button
                type="submit"
                class="ds-btn ds-btn--primary"
                :disabled="!canSendReply"
              >
                <Send :size="15" aria-hidden="true" />
                {{ replySending ? t('admin.messagesSendingBtn') : t('admin.messagesSendReplyBtn') }}
              </button>
            </div>
          </form>
        </template>
      </section>
    </div>

    <!-- Modale Nouveau Message (contact@mabibliocloud.fr) -->
    <BaseModal
      :open="composeOpen"
      :title="t('admin.messagesComposeModalTitle')"
      max-width="560px"
      @close="composeOpen = false"
    >
      <form id="admin-compose-form" class="ds-stack--sm" @submit.prevent="handleSubmitCompose">
        <div v-if="registeredUsers.length > 0" class="ds-field">
          <label class="ds-label" for="compose-user-picker">
            {{ t('admin.messagesComposeUserPickerLabel') }}
          </label>
          <select
            id="compose-user-picker"
            v-model="composeForm.selectedUserId"
            class="ds-input"
            @change="handlePickedUserChange"
          >
            <option value="">{{ t('admin.messagesComposeUserPickerPlaceholder') }}</option>
            <option v-for="u in registeredUsers" :key="u.id" :value="u.id">
              {{ u.username }} ({{ u.email }})
            </option>
          </select>
        </div>

        <div class="ds-field">
          <label class="ds-label" for="compose-email">
            {{ t('admin.messagesComposeEmailLabel') }} <span aria-hidden="true">*</span>
          </label>
          <input
            id="compose-email"
            v-model="composeForm.recipientEmail"
            type="email"
            class="ds-input"
            required
            autocomplete="off"
          />
        </div>

        <div class="ds-field">
          <label class="ds-label" for="compose-name">
            {{ t('admin.messagesComposeNameLabel') }}
          </label>
          <input
            id="compose-name"
            v-model="composeForm.recipientName"
            type="text"
            class="ds-input"
            maxlength="80"
          />
        </div>

        <div class="ds-field">
          <label class="ds-label" for="compose-category">{{ t('contact.categoryLegend') }}</label>
          <select id="compose-category" v-model="composeForm.category" class="ds-input">
            <option v-for="opt in CATEGORY_OPTIONS" :key="opt.value" :value="opt.value">
              {{ t(opt.labelKey) }}
            </option>
          </select>
        </div>

        <div class="ds-field">
          <label class="ds-label" for="compose-subject">
            {{ t('admin.messagesComposeSubjectLabel') }} <span aria-hidden="true">*</span>
          </label>
          <input
            id="compose-subject"
            v-model="composeForm.subject"
            type="text"
            class="ds-input"
            :placeholder="t('admin.messagesComposeSubjectPlaceholder')"
            maxlength="140"
            required
          />
        </div>

        <div class="ds-field">
          <label class="ds-label" for="compose-body">
            {{ t('admin.messagesComposeBodyLabel') }} <span aria-hidden="true">*</span>
          </label>
          <textarea
            id="compose-body"
            v-model="composeForm.message"
            rows="5"
            class="ds-textarea"
            :placeholder="t('admin.messagesComposeBodyPlaceholder')"
            maxlength="6000"
            required
          />
        </div>

        <p class="ds-text-muted msg-sender-hint">
          {{ t('admin.messagesSenderIdentityHint') }}
        </p>
      </form>

      <template #footer>
        <button type="button" class="ds-btn" :disabled="composeSending" @click="composeOpen = false">
          {{ t('app.cancel') }}
        </button>
        <button
          type="submit"
          form="admin-compose-form"
          class="ds-btn ds-btn--primary"
          :disabled="!canSendCompose"
        >
          <Send :size="14" aria-hidden="true" />
          {{ composeSending ? t('admin.messagesSendingBtn') : t('admin.messagesComposeSubmitBtn') }}
        </button>
      </template>
    </BaseModal>

    <!-- Modale Confirmation Suppression conversation (obligatoire) -->
    <BaseModal
      :open="deleteConfirmOpen"
      :title="t('admin.messagesDeleteConfirmTitle')"
      max-width="440px"
      @close="deleteConfirmOpen = false"
    >
      <p>{{ t('admin.messagesDeleteConfirmDesc') }}</p>
      <template #footer>
        <button type="button" class="ds-btn" :disabled="deletingThread" @click="deleteConfirmOpen = false">
          {{ t('app.cancel') }}
        </button>
        <button
          type="button"
          class="ds-btn ds-btn--danger"
          :disabled="deletingThread"
          @click="confirmDeleteThread"
        >
          {{ deletingThread ? t('app.loading') : t('app.delete') }}
        </button>
      </template>
    </BaseModal>
  </div>
</template>

<style scoped>
.msg-header-bar,
.msg-filters-row {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.msg-accent-icon {
  color: var(--accent);
  flex-shrink: 0;
}

.msg-filter-pills {
  flex-wrap: wrap;
  gap: var(--space-1);
}

.msg-pill-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-inline-size: 18px;
  padding-inline: 5px;
  border-radius: var(--radius-pill);
  font-size: 0.72rem;
  font-weight: 700;
  background: var(--bg-surface);
  color: var(--accent);
}

.msg-search-form {
  flex: 1;
  min-inline-size: 210px;
  max-inline-size: 380px;
}

.msg-search-input {
  flex: 1;
  min-inline-size: 140px;
}

.msg-split {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--space-3);
  align-items: start;
}

@media (max-width: 859px) {
  .msg-split:not(.msg-split--detail-open) .msg-detail-pane {
    display: none;
  }

  .msg-split--detail-open .msg-list-pane {
    display: none;
  }
}

@media (min-width: 860px) {
  .msg-split {
    grid-template-columns: 340px minmax(0, 1fr);
  }

  .msg-mobile-back {
    display: none;
  }
}

.msg-list-pane {
  padding: var(--space-2);
  max-block-size: 72dvh;
  overflow-y: auto;
}

.msg-thread-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.msg-thread-item {
  width: 100%;
  text-align: start;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-3);
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-subtle);
  color: var(--text-primary);
  cursor: pointer;
  transition: border-color 0.15s ease, background-color 0.15s ease;
}

.msg-thread-item:hover {
  border-color: var(--accent-border);
  background: var(--accent-soft);
}

.msg-thread-item--unread {
  border-inline-start: 3px solid var(--accent);
  background: var(--bg-surface);
}

.msg-thread-item--active {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.msg-thread-item__top {
  gap: var(--space-2);
}

.msg-thread-item__sender {
  font-size: 0.9rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.msg-thread-item__date,
.msg-thread-item__count {
  font-size: 0.74rem;
  flex-shrink: 0;
}

.msg-thread-item__subject {
  font-size: 0.86rem;
  font-weight: 600;
  color: var(--text-primary);
}

.msg-thread-item__preview {
  margin: 0;
  font-size: 0.8rem;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.msg-thread-item__meta {
  margin-block-start: var(--space-1);
  align-items: center;
}

.msg-badge--unread {
  background: var(--accent);
  color: var(--text-on-accent);
  border-color: var(--accent);
}

.msg-badge--open {
  background: var(--warning-bg);
  color: var(--warning-text);
}

.msg-badge--replied {
  background: var(--success-bg);
  color: var(--success-text);
}

.msg-badge--closed {
  background: var(--bg-elevated);
  color: var(--text-muted);
}

.msg-detail-pane {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  min-block-size: 420px;
}

.msg-placeholder,
.msg-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  gap: var(--space-2);
  padding: var(--space-6) var(--space-4);
}

.msg-detail-head {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding-block-end: var(--space-3);
  border-bottom: 1px solid var(--border-subtle);
}

.msg-detail-head__top {
  flex-wrap: wrap;
  align-items: flex-start;
  gap: var(--space-3);
}

.msg-detail-head__title {
  flex: 1;
  min-inline-size: 220px;
}

.msg-detail-head__title h3 {
  margin: 0;
}

.msg-detail-actions {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.msg-origin-page {
  font-size: 0.78rem;
}

.msg-bubbles {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  max-block-size: 48dvh;
  overflow-y: auto;
  padding-inline-end: var(--space-1);
}

.msg-bubble {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-4);
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  max-inline-size: 92%;
}

.msg-bubble--user {
  align-self: flex-start;
  background: var(--bg-subtle);
  border-color: var(--border-subtle);
}

.msg-bubble--admin {
  align-self: flex-end;
  background: var(--accent-soft);
  border-color: var(--accent-border);
}

.msg-bubble__head {
  gap: var(--space-3);
  flex-wrap: wrap;
  font-size: 0.82rem;
}

.msg-bubble__meta {
  gap: var(--space-2);
  font-size: 0.76rem;
}

.msg-mail-chip {
  font-size: 0.7rem;
  padding-block: 1px;
}

.msg-bubble__body {
  white-space: pre-wrap;
  word-break: break-word;
  line-height: 1.55;
  font-size: 0.92rem;
  color: var(--text-primary);
}

.msg-reply-form {
  padding-block-start: var(--space-3);
  border-top: 1px solid var(--border-subtle);
}

.msg-reply-footer {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.msg-sender-hint {
  font-size: 0.78rem;
  flex: 1;
  min-inline-size: 200px;
}
</style>
