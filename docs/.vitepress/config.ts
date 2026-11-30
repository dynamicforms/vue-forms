import { defineConfig } from 'vitepress';
import { resolve } from 'node:path';
import vuetify from 'vite-plugin-vuetify';

export default defineConfig({
  title: 'Vue Forms',
  description: 'UI-agnostic Vue 3 forms and application state: rules between fields, transactional changes, composable validation and lists of thousands of rows.',
  srcExclude: ['readme.md'],
  transformHead({ pageData, siteConfig }) {
    const path = pageData.relativePath.replace(/(^|\/)index\.md$/, '$1').replace(/\.md$/, '.html');
    return [['link', { rel: 'canonical', href: `https://docs.velis.si${siteConfig.site.base}${path}` }]];
  },
  ignoreDeadLinks: [
    /^https?:\/\/localhost/
  ],
  themeConfig: {
    logo: '/logo.png',
    nav: [
      { text: 'Home', link: '/' },
      { text: 'Guide', link: '/guide/getting-started' },
      { text: 'API', link: '/api/field-base' },
      { text: 'Examples', link: '/examples/basic-form' },
    ],
    sidebar: {
      '/guide/': [
        {
          text: 'Introduction',
          items: [
            { text: 'Getting Started', link: '/guide/getting-started' },
            { text: 'Rationale', link: '/guide/rationale' },
            { text: 'The model', link: '/guide/model' },
            { text: 'Cookbook', link: '/guide/cookbook' },
            { text: 'Bindings and records', link: '/guide/bindings' },
          ]
        },
        {
          text: 'Upgrading',
          items: [
            { text: 'Changelog', link: '/guide/changelog' },
            { text: 'Migration guide', link: '/guide/migration' },
          ]
        }
      ],
      '/api/': [
        {
          text: 'API Reference',
          items: [
            { text: 'FieldBase', link: '/api/field-base' },
            { text: 'Field', link: '/api/field' },
            { text: 'Action', link: '/api/action' },
            { text: 'Group', link: '/api/group' },
            { text: 'List', link: '/api/list' },
            { text: 'Container', link: '/api/container' },
            { text: 'view()', link: '/api/view' },
            { text: 'Validators', link: '/api/validators' },
            { text: 'Actions', link: '/api/actions' },
            { text: 'Transactions', link: '/api/transactions' },
            { text: 'Devtools', link: '/api/devtools' },
            { text: 'Plugins', link: '/api/plugins' },
          ]
        }
      ],
      '/examples/': [
        {
          text: 'Examples',
          items: [
            { text: 'Basic Form', link: '/examples/basic-form' },
            { text: 'List', link: '/examples/list' },
            { text: 'Validators', link: '/examples/validators' },
            { text: 'Conditional statements', link: '/examples/conditional-statement' },
            { text: 'Action', link: '/examples/action' },
            { text: 'Transactions', link: '/examples/transactions' },
            { text: 'Extended properties', link: '/examples/extended-properties' },
          ]
        }
      ]
    },
    socialLinks: [
      { icon: 'github', link: 'https://github.com/dynamicforms/vue-forms' }
    ],
    footer: {
      message: 'Released under the MIT License.',
      copyright: 'Copyright © 2025 Jure Erznožnik'
    }
  },
  vite: {
    plugins: [vuetify()],
    resolve: {
      alias: {
        '@': resolve(import.meta.dirname, '../../src'),
      },
    },
    optimizeDeps: {
      // overlays stack correctly only when every Vuetify module comes from the same pre-bundle
      include: [
        'vuetify',
        'vuetify/components',
        'vuetify/directives',
        ...[
          'VAlert', 'VBtn', 'VCard', 'VCheckbox', 'VChip', 'VChipGroup', 'VForm', 'VGrid', 'VIcon', 'VLocaleProvider',
          'VMenu', 'VOverlay', 'VSelect', 'VSwitch', 'VTextarea', 'VTextField', 'VTooltip',
        ].map((name) => `vuetify/components/${name}`),
      ],
    },
    ssr: {
      noExternal: ['vuetify'],
    }
  },
});

