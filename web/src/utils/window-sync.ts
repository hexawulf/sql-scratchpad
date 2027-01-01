import type { EditorTab, HistoryEntry } from '../types/state';
import { MAX_HISTORY_ENTRIES } from './storage';

const MAX_CLOSED_TABS = 100;

/**
 * The part of the saved state that two windows both change. Either one can be late and save
 * something old, so the state says when a tab was edited and which tabs were closed.
 */
export interface Shared {
  tabs: EditorTab[];
  closedTabs: string[];
  history: HistoryEntry[];
  historyClearedAt: string;
}

export interface Merged extends Shared {
  /** The tab in use here was changed in the other window. The text of this window is in `to`. */
  moved?: { from: string; to: string };
  /** The same for the tabs in the background. */
  copied: { from: string; to: string }[];
}

const historyKey = (entry: HistoryEntry): string => `${entry.ts} ${entry.sql}`;

export function mergeWindows(
  mine: Shared,
  stored: Shared,
  /** The tab that is shown, if the visitor has typed in it in this window. */
  typedIn: string | null,
  newId: () => string,
  /** Every tab in which the visitor has typed in this window. */
  typedTabs: ReadonlySet<string> = new Set(),
): Merged {
  const closedTabs = [...new Set([...stored.closedTabs, ...mine.closedTabs])].slice(
    -MAX_CLOSED_TABS,
  );
  const closed = new Set(closedTabs);
  const theirs = new Map(stored.tabs.map((tab) => [tab.id, tab]));
  const own = new Set(mine.tabs.map((tab) => tab.id));
  const tabs: EditorTab[] = [];
  let moved: Merged['moved'];
  const copied: Merged['copied'] = [];

  for (const tab of mine.tabs) {
    const other = theirs.get(tab.id);
    if (!other || other.edited <= tab.edited) {
      tabs.push(tab);
      continue;
    }
    tabs.push({ ...other, cursor: Math.min(tab.cursor, other.sql.length) });
    if ((tab.id === typedIn || typedTabs.has(tab.id)) && tab.sql !== other.sql) {
      const copy = { ...tab, id: newId(), title: tab.title.replace(/(\.sql)?$/i, ' (2)$1') };
      tabs.push(copy);
      if (tab.id === typedIn) moved = { from: tab.id, to: copy.id };
      else copied.push({ from: tab.id, to: copy.id });
    }
  }
  tabs.push(...stored.tabs.filter((tab) => !own.has(tab.id)));
  const open = tabs.filter((tab) => !closed.has(tab.id));

  const historyClearedAt =
    mine.historyClearedAt > stored.historyClearedAt
      ? mine.historyClearedAt
      : stored.historyClearedAt;
  const runs = new Map([...stored.history, ...mine.history].map((e) => [historyKey(e), e]));
  const history = [...runs.values()]
    .filter((entry) => entry.ts > historyClearedAt)
    .sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0))
    .slice(0, MAX_HISTORY_ENTRIES);

  return {
    tabs: open.length > 0 ? open : mine.tabs,
    closedTabs,
    history,
    historyClearedAt,
    copied,
    ...(moved ? { moved } : {}),
  };
}
