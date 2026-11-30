import parser from '@typescript-eslint/parser';
import typescript from '@typescript-eslint/eslint-plugin';

const files = ['src/**/*.{js,jsx,ts,tsx}', 'desktop/**/*.{mjs,cjs}', 'server/**/*.mjs'];

export default [
  { ignores: ['dist/**', 'release/**', 'node_modules/**'] },
  {
    files,
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', parserOptions: { ecmaFeatures: { jsx: true } } },
    rules: {
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-duplicate-imports': 'error',
      'no-console': ['error', { allow: ['warn', 'error'] }]
    }
  },
  {
    files: ['desktop/**/*.{mjs,cjs}', 'server/**/*.mjs'],
    languageOptions: { globals: Object.fromEntries([
      'process', 'Buffer', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
      'URL', 'URLSearchParams', 'fetch', 'AbortSignal', 'AbortController', 'TextEncoder', 'TextDecoder',
      'FormData', 'Blob', 'WebSocket', 'require', 'module', 'exports'
    ].map(name => [name, 'readonly'])) },
    rules: { 'no-undef': 'error' }
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: { parser },
    plugins: { '@typescript-eslint': typescript },
    rules: {
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }]
    }
  },
  { files: ['server/index.mjs'], rules: { 'no-console': 'off' } }
];
