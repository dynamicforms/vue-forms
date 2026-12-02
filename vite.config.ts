/// <reference types="vitest/config" />
import { readdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import { defineConfig } from 'vite';
import dts from 'vite-plugin-dts';
import { visualizer } from 'rollup-plugin-visualizer';

/** @type {import('vite').UserConfig} */
export default defineConfig({
  plugins: [
    dts({
      tsconfigPath: './tsconfig.build.json',
      bundleTypes: {
        // api-extractor resolves the package's own name as an installed package, which the repository does not
        // contain, so a plugin entry's declarations keep importing it instead of inlining a copy of its types
        extractorConfig: {
          compiler: {
            overrideTsconfig: {
              compilerOptions: { paths: { '@dynamicforms/vue-forms': ['./node_modules/@dynamicforms/vue-forms'] } },
            },
          },
        },
      },
      // a plugin entry imports the package by its name, so its declarations refer to the package's, not a copy
      aliasesExclude: ['@dynamicforms/vue-forms'],
      // the bundled declarations are named after each entry; the main entry's are moved to the `types` path.
      // The build fails when the declarations import a type by a node_modules path, which does not resolve in a
      // consumer's installation.
      afterBuild() {
        const dist = resolve(import.meta.dirname, 'dist');
        renameSync(resolve(dist, 'dynamicforms-vue-forms.d.ts'), resolve(dist, 'index.d.ts'));
        // the plugin appends the sources' module augmentations to every bundle; a plugin entry's bundle does not
        // declare the types they name, and the package it imports carries them
        const tracking = resolve(dist, 'plugins/tracking.d.ts');
        const content = readFileSync(tracking, 'utf-8');
        const augmentations = content.indexOf("\ndeclare module '");
        const eol = content.includes('\r\n') ? '\r\n' : '\n';
        if (augmentations >= 0) writeFileSync(tracking, `${content.slice(0, augmentations).trimEnd()}${eol}`);
        const nodeModulesImport = /(?:from |import\()['"][^'"]*node_modules[^'"]*['"]/g;
        const paths = readdirSync(dist, { recursive: true, encoding: 'utf-8' })
          .filter((file) => file.endsWith('.d.ts'))
          .flatMap((file) => readFileSync(resolve(dist, file), 'utf-8').match(nodeModulesImport) ?? []);
        if (paths.length) throw new Error(`declarations import from node_modules paths: ${paths.join(', ')}`);
      },
    }),
    visualizer({
      open: false,
      filename: 'coverage/stats.html',
      gzipSize: true,
      brotliSize: true,
    }),
  ],
  resolve: {
    alias: {
      // a plugin entry imports the package by its name; the build keeps it external, so the entry uses the same
      // module instance as the application
      '@dynamicforms/vue-forms': resolve(import.meta.dirname, './src/index.ts'),
      '@': resolve(import.meta.dirname, './src'),
      '~': resolve(import.meta.dirname, '../../node_modules'),
    },
    extensions: [
      '.js',
      '.mjs',
      '.ts',
    ],
  },
  build: {
    // The target is the syntax a consumer's toolchain must parse, not the runtime: a consuming bundler transpiles
    // the chunk to its own target. es2022 is the minimum that `engines.node >= 22` and ESM-only already require.
    // field-base.ts's private class fields are the only construct a lower target would change: it would lower them
    // to a WeakMap with an access check, adding bytes for consumers these settings already exclude.
    target: 'es2022',
    sourcemap: true,
    lib: {
      entry: {
        'dynamicforms-vue-forms': resolve(import.meta.dirname, 'src/index.ts'),
        'plugins/tracking': resolve(import.meta.dirname, 'src/plugins/tracking.ts'),
      },
    },
    rollupOptions: {
      external: [
        '@dynamicforms/vue-forms',
        'lodash-es',
        'vue',
      ],
      // The published file keeps its whitespace: Vite's format:'es' library build always keeps it
      // (resolveEsbuildTranspileOptions forces minifyWhitespace: false regardless of esbuild options), and a
      // consumer's bundler minifies its own output, so the file size on disk is not the size an application ships.
      // ESM only: a second build would duplicate the classes and symbols instanceof relies on (rationale, "One build")
      output: [
        {
          format: 'es',
          entryFileNames: '[name].js',
          chunkFileNames: 'chunks/[name]-[hash].js',
        },
      ],
    },
  },
  test: {
    coverage: {
      provider: 'v8',
      include: [
        'src/**/*'
      ],
      exclude: [
        '**/index.ts',
        'src/tests/**',
        'src/test-setup.ts',
        'src/test-utils/**',
      ],
    },
    server: {
      deps: {
        // inline: ['vuetify']
      },
    },
    globals: true,
    environment: 'jsdom',
    setupFiles: ['src/test-setup.ts'],
  },
});
