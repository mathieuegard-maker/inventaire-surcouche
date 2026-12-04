<!-- src/client/components/modals/BookCreateModal.vue -->
<!-- Modale réutilisable (DRY) de création manuelle d'un livre en superposition (ex. depuis Photo IA — Option A). -->
<script setup lang="ts">
import BaseModal from '../base/BaseModal.vue';
import BookCreateForm, { type BookCreateFormInitial } from '../books/BookCreateForm.vue';
import type { BookView } from '../../../shared/types/domain.types';
import { t } from '../../../shared/locales';

withDefaults(
  defineProps<{
    open: boolean;
    title?: string;
    hint?: string;
    initial?: BookCreateFormInitial;
    idPrefix?: string;
  }>(),
  {
    title: undefined,
    hint: undefined,
    initial: undefined,
    idPrefix: 'modal-create'
  }
);

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'created', book: BookView): void;
}>();
</script>

<template>
  <BaseModal
    :open="open"
    :title="title || t('book.manualCreateBtn')"
    max-width="640px"
    @close="emit('close')"
  >
    <div v-if="open" class="ds-stack">
      <p v-if="hint" class="ds-text-muted book-create-modal__hint">{{ hint }}</p>
      <BookCreateForm
        :initial="initial"
        :id-prefix="idPrefix"
        embedded
        @created="(book) => emit('created', book)"
        @cancel="emit('close')"
      />
    </div>
  </BaseModal>
</template>

<style scoped>
.book-create-modal__hint {
  margin: 0;
  font-size: 0.9rem;
}
</style>
