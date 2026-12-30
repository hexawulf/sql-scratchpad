import { computed, type Ref } from 'vue';
import type { ActionGroup, AppAction } from '../components/MobileMenu.vue';
import { adaptShortcuts } from '../utils/platform';

export interface AppMenusOptions {
  running: Ref<boolean>;
  importing: Ref<boolean>;
  exporting: Ref<boolean>;
  theme: () => 'light' | 'dark';
  shareDisabled: () => boolean;
  onFormat: () => void;
  onExplain: () => void;
  onOpenLocal: () => void;
  onSaveLocal: () => void;
  onImportPick: () => void;
  onExport: () => void;
  onReset: () => void;
  onShare: () => void;
  onToggleTheme: () => void;
  onOpenSettings: () => void;
  onOpenAbout: () => void;
}

export function useAppMenus(opts: AppMenusOptions) {
  const formatAction: AppAction = {
    id: 'format',
    label: 'Format',
    title: adaptShortcuts('Format SQL (Ctrl+Shift+F)'),
    run: opts.onFormat,
  };

  const resetAction = computed<AppAction>(() => ({
    id: 'reset',
    label: 'Reset DB',
    title: 'Reset the database to the selected dataset',
    disabled: opts.running.value,
    run: opts.onReset,
  }));

  const topMobileActions = computed<AppAction[]>(() => [
    {
      id: 'explain',
      label: 'Explain',
      title: 'Show execution plan for current statement',
      disabled: opts.running.value,
      run: opts.onExplain,
    },
    formatAction,
  ]);

  const fileMenuGroups = computed<ActionGroup[]>(() => [
    {
      id: 'query',
      label: 'Query',
      actions: [
        {
          id: 'open',
          label: 'Open .sql…',
          title: 'Open .sql file in editor tab',
          run: opts.onOpenLocal,
        },
        {
          id: 'save',
          label: 'Save .sql',
          title: 'Save .sql file',
          run: opts.onSaveLocal,
        },
      ],
    },
    {
      id: 'database',
      label: 'Database',
      actions: [
        {
          id: 'import',
          label: 'Import .sql…',
          title: 'Import .sql file into workspace database',
          disabled: opts.running.value || opts.importing.value,
          run: opts.onImportPick,
        },
        {
          id: 'export',
          label: opts.exporting.value ? 'Exporting…' : 'Export .sql',
          title: 'Download the whole workspace database as a .sql file',
          disabled: opts.exporting.value || opts.importing.value,
          run: opts.onExport,
        },
      ],
    },
  ]);

  const mobileMenuGroups = computed<ActionGroup[]>(() => {
    const dark = opts.theme() === 'dark';
    return [
      {
        id: 'query',
        label: 'Query',
        actions: [
          ...fileMenuGroups.value[0]!.actions,
          {
            id: 'share',
            label: 'Share',
            title: 'Make a link to this query',
            disabled: opts.shareDisabled(),
            run: opts.onShare,
          },
        ],
      },
      {
        ...fileMenuGroups.value[1]!,
        actions: [...fileMenuGroups.value[1]!.actions, resetAction.value],
      },
      {
        id: 'app',
        actions: [
          {
            id: 'theme',
            label: dark ? 'Light theme' : 'Dark theme',
            title: 'Toggle light/dark theme',
            run: opts.onToggleTheme,
          },
          {
            id: 'settings',
            label: 'Session',
            title: 'Session settings',
            run: opts.onOpenSettings,
          },
          { id: 'about', label: 'About', title: 'About SQL Scratchpad', run: opts.onOpenAbout },
        ],
      },
    ];
  });

  return { formatAction, resetAction, topMobileActions, fileMenuGroups, mobileMenuGroups };
}
