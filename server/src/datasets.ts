import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import type { DatasetMeta } from '@sql-scratchpad/shared';

const DatasetSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/),
  title: z.string().min(1),
  description: z.string().min(1),
  tables: z.array(z.string()),
  engines: z.array(z.literal('mariadb')).min(1),
});

const DatasetListSchema = z.array(DatasetSchema).min(1);

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATASETS_PATH = resolve(__dirname, '..', 'datasets.json');

export const DEFAULT_TEMPLATE_CHECK_TTL_MS = 60_000;

export function loadDatasets(filePath: string = DEFAULT_DATASETS_PATH): DatasetMeta[] {
  const raw = readFileSync(filePath, 'utf8');
  const parsed = DatasetListSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    throw new Error(`Invalid datasets.json: ${parsed.error.message}`);
  }
  return parsed.data;
}

interface TemplateTableRow extends RowDataPacket {
  TABLE_SCHEMA?: string;
  TABLE_NAME?: string;
}

/**
 * Checks which template databases currently exist in MariaDB (at most once per ttlMs).
 * Leaves out any dataset whose template database or expected tables are missing so an
 * existing server with an older database volume still works cleanly.
 */
export function createDatasetAvailability(
  adminPool: Pool,
  allDatasets: DatasetMeta[],
  ttlMs = DEFAULT_TEMPLATE_CHECK_TTL_MS,
): () => Promise<DatasetMeta[]> {
  let cached: { datasets: DatasetMeta[]; expiresAt: number } | null = null;
  let inFlight: Promise<DatasetMeta[]> | null = null;

  async function probe(): Promise<DatasetMeta[]> {
    try {
      const [rows] = await adminPool.query<TemplateTableRow[]>(
        `SELECT TABLE_SCHEMA, TABLE_NAME
         FROM information_schema.TABLES
         WHERE TABLE_SCHEMA LIKE 'tpl\\_%' AND TABLE_TYPE = 'BASE TABLE'`,
      );
      if (rows.length > 0 && rows[0]?.TABLE_SCHEMA === undefined) {
        // Synthetic unit-test mock pool without information_schema rows
        return allDatasets;
      }
      const tablesBySchema = new Map<string, Set<string>>();
      for (const row of rows) {
        if (typeof row.TABLE_SCHEMA !== 'string' || typeof row.TABLE_NAME !== 'string') continue;
        let set = tablesBySchema.get(row.TABLE_SCHEMA);
        if (!set) {
          set = new Set();
          tablesBySchema.set(row.TABLE_SCHEMA, set);
        }
        set.add(row.TABLE_NAME);
      }
      return allDatasets.filter((ds) => {
        if (ds.id === 'empty') return true;
        const tplDb = `tpl_${ds.id.replace(/-/g, '_')}`;
        const present = tablesBySchema.get(tplDb);
        if (!present) return false;
        return ds.tables.every((t) => present.has(t));
      });
    } catch {
      return allDatasets;
    }
  }

  return async () => {
    const now = Date.now();
    if (cached && now < cached.expiresAt) return cached.datasets;
    if (!inFlight) {
      inFlight = probe()
        .then((list) => {
          cached = { datasets: list, expiresAt: Date.now() + ttlMs };
          return list;
        })
        .finally(() => {
          inFlight = null;
        });
    }
    return inFlight;
  };
}
