// src/client/stores/jobs.store.test.ts
// Tests unitaires du store Pinia `jobs.store.ts` (transitions SSE / relance Photo IA `error` -> `pending`/`running`).

import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackgroundJobView } from '../../shared/types/domain.types';

vi.mock('./library.store', () => ({
  useLibraryStore: () => ({
    syncNow: vi.fn()
  })
}));

import { useJobsStore } from './jobs.store';

function makePhotoJob(overrides: Partial<BackgroundJobView> = {}): BackgroundJobView {
  return {
    id: 'pjob_test_1',
    type: 'photo_ocr',
    status: 'error',
    progressDone: 0,
    progressTotal: 1,
    errorMessage: 'Le service d’analyse photo (IA Gemini) est momentanément surchargé.',
    result: { mode: 'auto', previewCoverKey: 'prv_abc', items: [] },
    archivedAt: null,
    createdAt: '2026-12-02T16:00:00.000Z',
    updatedAt: '2026-12-02T16:01:00.000Z',
    ...overrides
  };
}

describe('useJobsStore — upsertJob (transitions relance Photo IA v1.3.1)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('autorise la transition error -> pending sur relance explicite (`allowRetryTransition`) et synchronise photoHistory', () => {
    const store = useJobsStore();
    store.upsertJob(makePhotoJob({ status: 'error', updatedAt: '2026-12-02T16:01:00.000Z' }));
    expect(store.jobs[0].status).toBe('error');
    expect(store.photoHistory[0].status).toBe('error');

    store.upsertJob(
      makePhotoJob({
        status: 'pending',
        errorMessage: null,
        updatedAt: '2026-12-02T16:01:00.000Z'
      }),
      { allowRetryTransition: true }
    );

    expect(store.jobs[0].status).toBe('pending');
    expect(store.jobs[0].errorMessage).toBeNull();
    expect(store.photoHistory[0].status).toBe('pending');
  });

  it('autorise une transition SSE error -> running si updatedAt est plus récent, mais bloque un ancien pending en retard', () => {
    const store = useJobsStore();
    store.upsertJob(makePhotoJob({ status: 'error', updatedAt: '2026-12-02T16:01:00.000Z' }));

    // Réponse HTTP 201 en retard avec un updatedAt antérieur -> doit être ignorée
    store.upsertJob(
      makePhotoJob({
        status: 'pending',
        errorMessage: null,
        updatedAt: '2026-12-02T16:00:05.000Z'
      })
    );
    expect(store.jobs[0].status).toBe('error');

    // Événement SSE d'une vraie relance (`updatedAt` plus récent) -> accepté
    store.upsertJob(
      makePhotoJob({
        status: 'running',
        errorMessage: null,
        updatedAt: '2026-12-02T16:02:00.000Z'
      })
    );
    expect(store.jobs[0].status).toBe('running');
    expect(store.jobs[0].errorMessage).toBeNull();

    // Réponse HTTP de relance `pending` arrivée après le SSE `running` -> ne doit pas régresser
    store.upsertJob(
      makePhotoJob({
        status: 'pending',
        errorMessage: null,
        updatedAt: '2026-12-02T16:01:59.000Z'
      }),
      { allowRetryTransition: true }
    );
    expect(store.jobs[0].status).toBe('running');
  });

  it('continue de bloquer toute régression depuis un état final done ou cancelled vers pending/running', () => {
    const store = useJobsStore();
    store.upsertJob(
      makePhotoJob({
        status: 'done',
        errorMessage: null,
        updatedAt: '2026-12-02T16:05:00.000Z'
      })
    );

    store.upsertJob(
      makePhotoJob({
        status: 'running',
        errorMessage: null,
        updatedAt: '2026-12-02T16:06:00.000Z'
      }),
      { allowRetryTransition: true }
    );
    expect(store.jobs[0].status).toBe('done');
  });
});
