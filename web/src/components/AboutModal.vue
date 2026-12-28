<script setup lang="ts">
import { ABOUT_INFO } from '../about';
import ModalDialog from './ModalDialog.vue';

withDefaults(
  defineProps<{
    open?: boolean;
  }>(),
  { open: true },
);

const emit = defineEmits<{
  close: [];
}>();
</script>

<template>
  <ModalDialog
    v-if="open"
    title="About SQL Scratchpad"
    close-label="Close About dialog"
    close-test-id="about-close-btn"
    width="480px"
    data-testid="about-modal"
    @close="emit('close')"
  >
    <p class="about-tagline">{{ ABOUT_INFO.tagline }}</p>
    <p class="about-version" data-testid="about-version">
      Version {{ ABOUT_INFO.version }} · build {{ ABOUT_INFO.gitSha }}
    </p>

    <dl class="about-meta">
      <div class="about-row">
        <dt>Developer</dt>
        <dd>
          {{ ABOUT_INFO.developerName }} ·
          <a
            :href="`mailto:${ABOUT_INFO.developerEmail}`"
            target="_blank"
            rel="noopener noreferrer"
            data-testid="about-email-link"
          >
            {{ ABOUT_INFO.developerEmail }}
          </a>
        </dd>
      </div>
      <div class="about-row">
        <dt>Source</dt>
        <dd>
          <a
            :href="ABOUT_INFO.sourceUrl"
            target="_blank"
            rel="noopener noreferrer"
            data-testid="about-source-link"
          >
            {{ ABOUT_INFO.sourceUrl }}
          </a>
        </dd>
      </div>
      <div class="about-row">
        <dt>Sister project</dt>
        <dd>
          <a
            :href="ABOUT_INFO.sisterProjectUrl"
            target="_blank"
            rel="noopener noreferrer"
            data-testid="about-sister-link"
          >
            {{ ABOUT_INFO.sisterProjectName }}
          </a>
        </dd>
      </div>
      <div class="about-row">
        <dt>Built with</dt>
        <dd>{{ ABOUT_INFO.builtWith }}</dd>
      </div>
      <div class="about-row">
        <dt>Privacy</dt>
        <dd data-testid="about-privacy">{{ ABOUT_INFO.privacy }}</dd>
      </div>
    </dl>

    <p class="about-disclaimer">{{ ABOUT_INFO.disclaimer }}</p>
  </ModalDialog>
</template>

<style scoped>
.about-tagline {
  font-weight: 600;
}

.about-version {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-secondary);
}

.about-meta {
  margin: 4px 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  border-top: 1px solid var(--border);
  border-bottom: 1px solid var(--border);
  padding: 10px 0;
}

.about-row {
  display: grid;
  grid-template-columns: 100px 1fr;
  gap: 8px;
}

.about-row dt {
  font-weight: 600;
  color: var(--text-secondary);
}

.about-row dd {
  margin: 0;
  word-break: break-word;
}

.about-row a {
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.about-row a:hover {
  text-decoration-thickness: 2px;
}

.about-disclaimer {
  font-size: 12px;
  color: var(--text-muted);
}
</style>
