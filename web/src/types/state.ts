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
  /** Raw `#q=2.…` exercise fragment (<= 8,000 chars); re-validated on every read. */
  exercise?: string;
}

export interface HistoryEntry {
  ts: string;
  engine: EngineId;
  dataset: string;
  sql: string;
  summary: string;
}

export type TextSize = 'normal' | 'large' | 'presentation';

export interface AppSettings extends SessionSettings {
  stopOnError: boolean;
  theme: 'light' | 'dark';
  statusExpanded?: boolean;
  textSize?: TextSize;
}

export interface PersistedStateV1 {
  wsId: string | null;
  engine: EngineId;
  dataset: string;
  /** The database is no longer what the dataset gives. */
  dbChanged: boolean;
  txOpen: boolean;
  /** Time of the last change of one of the four above, or of the tables. The newest one wins. */
  dbEdited: number;
  /** Time of the last change of the tables, so that other windows read them again. */
  schemaEdited: number;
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
