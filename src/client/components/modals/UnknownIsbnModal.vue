<!-- src/client/components/modals/UnknownIsbnModal.vue -->
<!-- Modale unique (DRY) déclenchée dès qu'un ISBN direct (scan simple, rafale, vérification rapide ou saisie)
     n'est pas trouvé dans les catalogues : explique le rattrapage CRON nocturne et propose la création avec l'ISBN pré-rempli. -->
<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import BaseModal from '../base/BaseModal.vue';
import BookCreateForm, { type BookCreateFormInitial } from '../books/BookCreateForm.vue';
import { isbnUtil } from '../../../shared/bibliographic/isbn.util';
import type { BookView, OwnershipStatus } from '../../../shared/types/domain.types';
import { t } from '../../../shared/locales';

const props = withDefaults(
  defineProps<{
    open: boolean;
    isbn: string;
    defaultOwnershipStatus?: OwnershipStatus;
  }>(),
  {
    defaultOwnershipStatus: 'owned'
  }
);

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'created', book: BookView): void;
}>();

const step = ref<'prompt' | 'create'>('prompt');

const displayIsbn = computed(() => {
  const raw = props.isbn.trim();
  if (!raw) return '';
  return isbnUtil.normalizeToIsbn13(raw) ?? raw;
});

const modalTitle = computed(() =>
  step.value === 'create'
    ? t('scan.unknownIsbnCreateTitle', { isbn: displayIsbn.value })
    : t('scan.unknownIsbnTitle')
);

const formInitial = computed<BookCreateFormInitial>(() => ({
  isbn13: displayIsbn.value,
  ownershipStatus: props.defaultOwnershipStatus
}));

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      step.value = 'prompt';
    }
  }
);

function handleCreated(book: BookView): void {
  emit('created', book);
}
</script>

<template>
  <BaseModal
    :open="open"
    :title="modalTitle"
    :max-width="step === 'create' ? '640px' : '500px'"
    @close="emit('close')"
  >
    <div v-if="open && step === 'prompt'" class="ds-stack">
      <p class="unknown-isbn__lead">
        {{ t('scan.unknownIsbnLead', { isbn: displayIsbn }) }}
      </p>
      <div class="ds-panel unknown-isbn__cron-box">
        <p class="ds-text-muted unknown-isbn__cron-text">
          {{ t('scan.unknownIsbnCronNote') }}
        </p>
      </div>
    </div>

    <BookCreateForm
      v-else-if="open && step === 'create'"
      :initial="formInitial"
      id-prefix="unknown-isbn"
      embedded
      @created="handleCreated"
      @cancel="emit('close')"
    />

    <template v-if="step === 'prompt'" #footer>
      <button type="button" class="ds-btn" autofocus @click="emit('close')">
        {{ t('app.cancel') }}
      </button>
      <button type="button" class="ds-btn ds-btn--primary" @click="step = 'create'">
        {{ t('scan.unknownIsbnCreateBtn') }}
      </button>
    </template>
  </BaseModal>
</template>

<style scoped>
.unknown-isbn__lead {
  margin: 0;
  font-weight: 600;
  color: var(--text-primary);
}

.unknown-isbn__cron-box {
  background: var(--bg-elevated);
}

.unknown-isbn__cron-text {
  margin: 0;
  font-size: 0.9rem;
}
</style>
