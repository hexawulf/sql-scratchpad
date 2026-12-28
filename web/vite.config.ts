import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

function readAppVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(resolve(import.meta.dirname, '..', 'package.json'), 'utf8'),
    ) as { version?: string };
    return pkg.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

function readGitSha(): string {
  const fromEnv = process.env.GIT_SHA?.trim();
  if (fromEnv) return fromEnv;
  try {
    return execSync('git rev-parse --short HEAD', {
      cwd: resolve(import.meta.dirname, '..'),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return 'dev';
  }
}

export default defineConfig({
  plugins: [
    vue(),
    {
      // Every browser that the app supports reads woff2.
      name: 'woff2-only',
      enforce: 'pre',
      transform: (code, id) =>
        id.includes('/@fontsource/')
          ? code.replace(/, url\([^)]+\.woff\) format\('woff'\)/g, '')
          : null,
    },
  ],
  define: {
    __APP_VERSION__: JSON.stringify(readAppVersion()),
    __GIT_SHA__: JSON.stringify(readGitSha()),
  },
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, 'src'),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:5051',
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    // The CSP (server/src/static.ts) has no data: in font-src, so small font
    // subsets must ship as files instead of being inlined as data: URIs.
    assetsInlineLimit: (filePath) => (/\.woff2$/.test(filePath) ? false : undefined),
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'editor',
              test: /node_modules[\\/](?:@codemirror|@lezer|style-mod|w3c-keyname|crelt)[\\/]/,
            },
            {
              name: 'sql-prefix',
              test: /explain-prefix\.ts$/,
            },
          ],
        },
      },
    },
  },
});
