<!-- src/client/components/modals/InviteWelcomeModal.vue -->
<!-- Modale d'accueil personnalisée (DRY) pour toute invitation Ami ou Foyer :
     explique clairement MaBiblioCloud et le lien d'invitation aux nouveaux arrivants + propose l'installation PWA. -->
<script setup lang="ts">
import { computed } from 'vue';
import { BookOpen, Download, Users } from '@lucide/vue';
import BaseModal from '../base/BaseModal.vue';
import { useUiStore } from '../../stores/ui.store';
import { t } from '../../../shared/locales';

const props = withDefaults(
  defineProps<{
    open: boolean;
    kind: 'family' | 'friend';
    inviterName: string;
    libraryName?: string;
    showBrowseAction?: boolean;
  }>(),
  {
    libraryName: '',
    showBrowseAction: false
  }
);

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'primary'): void;
}>();

const uiStore = useUiStore();

const modalTitle = computed(() =>
  props.kind === 'family' ? t('auth.inviteWelcomeFamilyTitle') : t('auth.inviteWelcomeFriendTitle')
);

const greetingText = computed(() =>
  props.kind === 'family'
    ? t('auth.inviteWelcomeFamilyGreeting', {
        name: props.inviterName,
        library: props.libraryName || props.inviterName
      })
    : t('auth.inviteWelcomeFriendGreeting', { name: props.inviterName })
);

const descriptionText = computed(() =>
  props.kind === 'family' ? t('auth.inviteWelcomeFamilyDesc') : t('auth.inviteWelcomeFriendDesc')
);
</script>

<template>
  <BaseModal :open="open" :title="modalTitle" max-width="520px" @close="emit('close')">
    <div class="ds-stack invite-welcome">
      <div class="invite-welcome__hero">
        <span class="invite-welcome__icon" aria-hidden="true">
          <Users v-if="kind === 'family'" :size="24" />
          <BookOpen v-else :size="24" />
        </span>
        <p class="invite-welcome__greeting">{{ greetingText }}</p>
      </div>

      <p class="invite-welcome__desc">{{ descriptionText }}</p>

      <div v-if="kind === 'friend'" class="ds-panel invite-welcome__note">
        <p class="ds-text-muted invite-welcome__note-text">
          {{ t('auth.inviteWelcomeFriendReciprocalNote', { name: inviterName }) }}
        </p>
      </div>

      <div v-if="uiStore.canInstallPwa" class="ds-panel ds-row ds-row--between invite-welcome__install">
        <span class="ds-text-muted invite-welcome__install-text">{{ t('auth.inviteWelcomeInstallHint') }}</span>
        <button type="button" class="ds-btn ds-btn--soft ds-btn--sm" @click="uiStore.triggerPwaInstall()">
          <Download :size="15" aria-hidden="true" />
          <span>{{ t('auth.installPwaBtn') }}</span>
        </button>
      </div>

      <p v-else-if="uiStore.isIosStandaloneNeeded" class="ds-text-muted invite-welcome__ios-tip">
        {{ t('auth.iosInstallTip') }}
      </p>
    </div>

    <template #footer>
      <button v-if="showBrowseAction" type="button" class="ds-btn" @click="emit('close')">
        {{ t('auth.inviteWelcomeBrowseSharedBtn') }}
      </button>
      <button type="button" class="ds-btn ds-btn--primary" autofocus @click="emit('primary')">
        {{ showBrowseAction ? t('auth.inviteWelcomeCreateAccountBtn') : t('auth.inviteWelcomeContinueBtn') }}
      </button>
    </template>
  </BaseModal>
</template>

<style scoped>
.invite-welcome__hero {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
}

.invite-welcome__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  flex-shrink: 0;
  border-radius: var(--radius-md);
  background: var(--accent-soft);
  color: var(--accent);
}

.invite-welcome__greeting {
  margin: 0;
  font-weight: 700;
  font-size: 1rem;
  color: var(--text-primary);
}

.invite-welcome__desc {
  margin: 0;
  color: var(--text-secondary);
}

.invite-welcome__note {
  background: var(--bg-elevated);
}

.invite-welcome__note-text,
.invite-welcome__install-text,
.invite-welcome__ios-tip {
  margin: 0;
  font-size: 0.88rem;
}

.invite-welcome__install {
  flex-wrap: wrap;
  gap: var(--space-2);
}
</style>
