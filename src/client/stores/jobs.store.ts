// src/client/stores/jobs.store.ts
// Store Pinia global unique pour le suivi temps réel des tâches longues serveur (`background_jobs`) via SSE
// + gestion de l'historique Photo IA (30 jours glissants).

import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { apiRequest } from '../api/client';
import { useLibraryStore } from './library.store';
import type { BackgroundJobView, JobCancelMode } from '../../shared/types/domain.types';

export const useJobsStore = defineStore('jobs', () => {
  const jobs = ref<BackgroundJobView[]>([]);
  const photoHistory = ref<BackgroundJobView[]>([]);
  const photoHistoryRetentionDays = ref<number>(30);
  const voiceHistory = ref<BackgroundJobView[]>([]);
  const isStreamConnected = ref(false);

  let eventSource: EventSource | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const activeJobs = computed(() =>
    jobs.value.filter((j) => j.status === 'pending' || j.status === 'running')
  );

  const hasRunningJobs = computed(() => activeJobs.value.length > 0);

  /** Lots Photo IA non archivés (en attente, en cours ou terminés en attente de validation). */
  const activePhotoJobs = computed(() =>
    jobs.value.filter((j) => j.type === 'photo_ocr' && !j.archivedAt && j.status !== 'cancelled')
  );

  /** Dernier lot Photo IA non archivé (disparaît automatiquement dès validation / archivage / annulation). */
  const latestPhotoJob = computed(() => {
    const running = activePhotoJobs.value.find((j) => j.status === 'running' || j.status === 'pending');
    if (running) return running;
    return activePhotoJobs.value[0] ?? null;
  });

  const activePhotoCommitJob = computed(() =>
    jobs.value.find((j) => j.type === 'photo_commit' && (j.status === 'pending' || j.status === 'running')) ?? null
  );

  const activeVoiceJobs = computed(() =>
    jobs.value.filter((j) => j.type === 'voice_ai' && !j.archivedAt && j.status !== 'cancelled')
  );

  const latestVoiceJob = computed(() => {
    const running = activeVoiceJobs.value.find((j) => j.status === 'running' || j.status === 'pending');
    if (running) return running;
    return activeVoiceJobs.value[0] ?? null;
  });

  const activeVoiceCommitJob = computed(() =>
    jobs.value.find((j) => j.type === 'voice_commit' && (j.status === 'pending' || j.status === 'running')) ?? null
  );

  const activeSeriesBatchCommitJob = computed(() =>
    jobs.value.find((j) => j.type === 'series_batch_commit' && (j.status === 'pending' || j.status === 'running')) ??
    null
  );

  const latestCollectionImportJob = computed(() =>
    jobs.value.find((j) => j.type === 'collection_import') ?? null
  );

  const activeCollectionImportJob = computed(() =>
    jobs.value.find((j) => j.type === 'collection_import' && (j.status === 'pending' || j.status === 'running')) ?? null
  );

  const activeImportAiRescueJob = computed(() =>
    jobs.value.find(
      (j) => j.type === 'collection_import_ai_rescue' && (j.status === 'pending' || j.status === 'running')
    ) ?? null
  );

  const latestImportAiRescueJob = computed(() =>
    jobs.value.find((j) => j.type === 'collection_import_ai_rescue') ?? null
  );

  const latestReleasesCheckJob = computed(() =>
    jobs.value.find((j) => j.type === 'releases_check') ?? null
  );

  const activeReleasesCheckJob = computed(() =>
    jobs.value.find((j) => j.type === 'releases_check' && (j.status === 'pending' || j.status === 'running')) ?? null
  );

  // Priorise TOUJOURS un job réellement en cours (`running`) avant un job en attente (`pending` à 0/N)
  const activeSeriesEnrichJob = computed(() => {
    const running = jobs.value.find(
      (j) =>
        (j.type === 'series_enrich_volumes' || j.type === 'series_apply_edition_covers' || j.type === 'series_expand') &&
        j.status === 'running'
    );
    if (running) return running;
    return (
      jobs.value.find(
        (j) =>
          (j.type === 'series_enrich_volumes' || j.type === 'series_apply_edition_covers' || j.type === 'series_expand') &&
          j.status === 'pending'
      ) ?? null
    );
  });

  function upsertJob(incoming: BackgroundJobView, options?: { allowRetryTransition?: boolean }): void {
    const idx = jobs.value.findIndex((j) => j.id === incoming.id);
    const prevJob = idx >= 0 ? jobs.value[idx] : null;
    const prevStatus = prevJob ? prevJob.status : null;
    const prevDone = prevJob ? prevJob.progressDone : 0;

    // Évite qu'une réponse HTTP 202 légèrement en retard n'écrase un état plus avancé déjà reçu via SSE,
    // tout en autorisant explicitement une vraie relance (`error` -> `pending`/`running`) dont `updatedAt` est plus récent.
    const isTerminal = (s: BackgroundJobView['status']) => s === 'done' || s === 'error' || s === 'cancelled';
    const isNewerRetryFromError =
      prevJob?.status === 'error' &&
      (incoming.status === 'pending' || incoming.status === 'running') &&
      (Boolean(options?.allowRetryTransition) || incoming.updatedAt > prevJob.updatedAt);

    if (
      prevJob &&
      !isNewerRetryFromError &&
      ((isTerminal(prevJob.status) && !isTerminal(incoming.status)) ||
        (prevJob.status === 'running' && incoming.status === 'pending' && incoming.updatedAt <= prevJob.updatedAt))
    ) {
      return;
    }

    if (idx >= 0) {
      jobs.value[idx] = incoming;
    } else {
      jobs.value.unshift(incoming);
    }

    if (incoming.type === 'photo_ocr') {
      const hIdx = photoHistory.value.findIndex((j) => j.id === incoming.id);
      if (hIdx >= 0) {
        photoHistory.value[hIdx] = incoming;
      } else {
        photoHistory.value.unshift(incoming);
      }
    }

    if (incoming.type === 'voice_ai') {
      const vIdx = voiceHistory.value.findIndex((j) => j.id === incoming.id);
      if (vIdx >= 0) {
        voiceHistory.value[vIdx] = incoming;
      } else {
        voiceHistory.value.unshift(incoming);
      }
    }

    if (
      (incoming.type === 'photo_commit' ||
        incoming.type === 'voice_commit' ||
        incoming.type === 'series_batch_commit' ||
        incoming.type === 'collection_import' ||
        incoming.type === 'collection_import_ai_rescue') &&
      incoming.status === 'done' &&
      prevStatus !== 'done'
    ) {
      void useLibraryStore().syncNow({ forceFullPull: true });
    } else if (
      (incoming.type === 'series_expand' ||
        incoming.type === 'series_enrich_volumes' ||
        incoming.type === 'series_apply_edition_covers' ||
        incoming.type === 'releases_check') &&
      incoming.status === 'done' &&
      prevStatus !== 'done'
    ) {
      void useLibraryStore().syncNow();
    } else if (
      (incoming.type === 'series_enrich_volumes' || incoming.type === 'series_apply_edition_covers') &&
      incoming.status === 'running' &&
      incoming.progressDone > prevDone &&
      incoming.progressDone % (incoming.type === 'series_apply_edition_covers' ? 4 : 8) === 0
    ) {
      void useLibraryStore().syncNow();
    }
  }

  async function cancelJob(jobId: string, mode: JobCancelMode): Promise<BackgroundJobView | null> {
    const res = await apiRequest<{ ok: true; mode: JobCancelMode; job: BackgroundJobView | null }>(
      `/api/jobs/${encodeURIComponent(jobId)}/cancel`,
      {
        method: 'POST',
        body: { mode }
      }
    );
    if (res.job) {
      upsertJob(res.job);
    }
    return res.job;
  }

  async function refreshJobs(): Promise<void> {
    try {
      const res = await apiRequest<{ ok: true; jobs: BackgroundJobView[] }>('/api/jobs');
      jobs.value = res.jobs;
    } catch {
      // ignore si offline ou non connecté
    }
  }

  async function refreshPhotoHistory(): Promise<void> {
    try {
      const res = await apiRequest<{ ok: true; retentionDays: number; jobs: BackgroundJobView[] }>('/api/jobs/photo/history');
      photoHistory.value = res.jobs;
      photoHistoryRetentionDays.value = res.retentionDays ?? 30;
    } catch {
      // ignore si offline
    }
  }

  async function refreshVoiceHistory(): Promise<void> {
    try {
      const res = await apiRequest<{ ok: true; retentionDays: number; jobs: BackgroundJobView[] }>('/api/jobs/voice/history');
      voiceHistory.value = res.jobs;
    } catch {
      // ignore si offline
    }
  }

  function connectStream(): void {
    if (typeof window === 'undefined' || typeof EventSource === 'undefined') return;
    if (eventSource) return;

    const es = new EventSource('/api/jobs/stream', { withCredentials: true });
    eventSource = es;

    es.onopen = () => {
      isStreamConnected.value = true;
    };

    es.addEventListener('snapshot', (event) => {
      try {
        const parsed = JSON.parse((event as MessageEvent<string>).data) as { jobs: BackgroundJobView[] };
        if (Array.isArray(parsed.jobs)) {
          const prevActiveIds = new Set(
            jobs.value
              .filter(
                (j) =>
                  (j.status === 'pending' || j.status === 'running') &&
                  (j.type === 'photo_commit' ||
                    j.type === 'voice_commit' ||
                    j.type === 'series_batch_commit' ||
                    j.type === 'series_expand' ||
                    j.type === 'series_enrich_volumes' ||
                    j.type === 'series_apply_edition_covers' ||
                    j.type === 'collection_import' ||
                    j.type === 'collection_import_ai_rescue' ||
                    j.type === 'releases_check')
              )
              .map((j) => j.id)
          );
          jobs.value = parsed.jobs;
          const anyCompletedWhileDisconnected = Array.from(prevActiveIds).some((id) => {
            const after = parsed.jobs.find((j) => j.id === id);
            return !after || after.status === 'done';
          });
          if (anyCompletedWhileDisconnected) {
            void useLibraryStore().syncNow();
          }
        }
      } catch {
        // ignore
      }
    });

    es.addEventListener('job', (event) => {
      try {
        const job = JSON.parse((event as MessageEvent<string>).data) as BackgroundJobView;
        if (job?.id) upsertJob(job);
      } catch {
        // ignore
      }
    });

    es.onerror = () => {
      isStreamConnected.value = false;
      es.close();
      eventSource = null;
      if (!reconnectTimer) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connectStream();
        }, 5000);
      }
    };
  }

  function disconnectStream(): void {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    isStreamConnected.value = false;
  }

  function resetState(): void {
    disconnectStream();
    jobs.value = [];
    photoHistory.value = [];
    voiceHistory.value = [];
  }

  return {
    jobs,
    photoHistory,
    photoHistoryRetentionDays,
    voiceHistory,
    activeJobs,
    activePhotoJobs,
    hasRunningJobs,
    latestPhotoJob,
    activePhotoCommitJob,
    activeVoiceJobs,
    latestVoiceJob,
    activeVoiceCommitJob,
    activeSeriesBatchCommitJob,
    latestCollectionImportJob,
    activeCollectionImportJob,
    activeImportAiRescueJob,
    latestImportAiRescueJob,
    latestReleasesCheckJob,
    activeReleasesCheckJob,
    activeSeriesEnrichJob,
    isStreamConnected,
    upsertJob,
    cancelJob,
    refreshJobs,
    refreshPhotoHistory,
    refreshVoiceHistory,
    connectStream,
    disconnectStream,
    resetState
  };
});
