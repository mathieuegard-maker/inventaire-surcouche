<!-- src/client/views/BookCreateView.vue -->
<!-- Page dédiée de création manuelle d'un livre (/books/new), réutilisant BookCreateForm (DRY). -->
<script setup lang="ts">
import { computed } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import BookCreateForm, { type BookCreateFormInitial } from '../components/books/BookCreateForm.vue';
import type { BookView } from '../../shared/types/domain.types';
import { t } from '../../shared/locales';

const route = useRoute();
const router = useRouter();

const initial = computed<BookCreateFormInitial>(() => ({
  isbn13: typeof route.query.isbn === 'string' ? route.query.isbn : ''
}));

async function handleCreated(book: BookView): Promise<void> {
  await router.replace(`/book/${encodeURIComponent(book.id)}`);
}
</script>

<template>
  <section class="ds-stack">
    <h1>{{ t('book.createUnknownTitle') }}</h1>
    <BookCreateForm :initial="initial" @created="handleCreated" @cancel="router.back()" />
  </section>
</template>
