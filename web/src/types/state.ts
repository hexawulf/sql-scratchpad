import type { EngineId, IsolationLevel, SessionSettings } from '@sql-scratchpad/shared';

export type { IsolationLevel };

export interface EditorTab {
  id: string;
  title: string;
  sql: string;
  cursor: number;
  /** Time of the last change, so that the newer text wins when two windows are open. */
  edited: number;
  /** The app wrote this text and nobody has changed it, so the app may replace it. */
  origin?: 'preview' | 'history';
}

export interface HistoryEntry {
  ts: string;
  engine: EngineId;
  dataset: string;
  sql: string;
  summary: string;
}

export interface AppSettings extends SessionSettings {
  stopOnError: boolean;
  theme: 'light' | 'dark';
}

export interface PersistedStateV1 {
  wsId: string | null;
  engine: EngineId;
  dataset: string;
  /** The database is no longer what the dataset gives. */
  dbChanged: boolean;
  tabs: EditorTab[];
  activeTab: string;
  closedTabs: string[];
  history: HistoryEntry[];
  historyClearedAt: string;
  settings: AppSettings;
}

export interface StatusLogEntry {
  id: number;
  timestamp: string;
  level: 'info' | 'error' | 'warning' | 'notice';
  message: string;
}
