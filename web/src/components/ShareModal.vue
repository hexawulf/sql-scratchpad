<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { formatApiErrorForUser } from '../utils/status-format';
import { MAX_LINK_CHARS, createShareLink, type SharedQuery } from '../utils/share-link';
import ModalDialog from './ModalDialog.vue';

const props = defineProps<{
  query: SharedQuery;
  datasetTitle: string;
  dbChanged: boolean;
  txOpen: boolean;
  exportSql: () => Promise<string>;
}>();
const emit = defineEmits<{ close: []; export: [] }>();

const include = ref(props.dbChanged);
const link = ref<string | null>(null);
const length = ref(0);
const error = ref<string | null>(null);
const copied = ref('');
const linkEl = ref<HTMLTextAreaElement | null>(null);
let setup: string | undefined;

const tooLong = computed(() => link.value === null && length.value > 0);

watch(
  include,
  async (withTables) => {
    link.value = null;
    length.value = 0;
    error.value = null;
    copied.value = '';
    try {
      if (withTables) setup ??= await props.exportSql();
      const base = window.location.origin + window.location.pathname;
      const made = await createShareLink(base, {
        ...props.query,
        ...(withTables ? { setup } : {}),
      });
      if (include.value !== withTables) return;
      link.value = made.link;
      length.value = made.length;
    } catch (err) {
      if (include.value === withTables) error.value = formatApiErrorForUser(err).message;
    }
  },
  { immediate: true },
);

async function copy(): Promise<void> {
  if (!link.value) return;
  try {
    await navigator.clipboard.writeText(link.value);
    copied.value = 'Link copied.';
  } catch {
    // Not allowed, or no HTTPS
    linkEl.value?.select();
    copied.value = 'The link is selected. Copy it.';
  }
}
</script>

<template>
  <ModalDialog title="Share this query" data-testid="share-modal" @close="emit('close')">
    <p>
      The link opens <strong>{{ query.title }}</strong> with the
      {{ include ? 'tables and data of your database' : `dataset “${datasetTitle}”` }}.
    </p>
    <label class="include">
      <input v-model="include" type="checkbox" data-testid="share-include" />
      Include my tables and data
    </label>
    <p v-if="include && txOpen" class="warning">
      A transaction is open: uncommitted changes are not included.
    </p>
    <p v-if="!include && dbChanged" class="warning">
      You have changed the database. The other person gets the original dataset.
    </p>

    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-else-if="tooLong" class="error" role="alert" data-testid="share-too-long">
      {{ include ? 'Your tables and data are' : 'This query is' }} too large for a link, which can
      have {{ MAX_LINK_CHARS.toLocaleString('en') }} characters.
      {{
        include
          ? 'Share the query alone, or send the file from Export .sql.'
          : 'Use Save and send the file.'
      }}
    </p>
    <textarea
      v-else
      ref="linkEl"
      class="link"
      rows="4"
      readonly
      aria-label="Link"
      data-testid="share-link"
      :value="link ?? 'Making the link…'"
      @focus="linkEl?.select()"
    />
    <p class="note">
      Everything is in the link itself, nothing is stored on the server. Everyone who has the link
      can read it.
    </p>

    <template #footer>
      <span role="status" class="copied">{{ copied }}</span>
      <template v-if="tooLong && include">
        <button type="button" @click="emit('export')">Export .sql</button>
        <button type="button" class="primary" @click="include = false">
          Share the query alone
        </button>
      </template>
      <button
        v-else
        type="button"
        class="primary"
        data-testid="share-copy"
        :disabled="!link"
        @click="copy"
      >
        Copy link
      </button>
    </template>
  </ModalDialog>
</template>

<style scoped>
.include {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
}

.link {
  width: 100%;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-subtle);
  color: var(--text-primary);
  font-family: var(--font-mono);
  font-size: 12px;
  word-break: break-all;
  resize: vertical;
}

.copied {
  margin-right: auto;
  color: var(--success);
}
</style>
