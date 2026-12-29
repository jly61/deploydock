import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      'docs/**',
      '.idea/**',
      'packages/queue-poc/src/generated/**',
    ],
  },
  {
    files: ['apps/api/**/*.ts', 'apps/worker/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            '@deploydock/docker-poc',
            '@deploydock/auth-poc',
            '**/auth-poc/**',
            '@deploydock/queue-poc',
            '**/queue-poc/**',
            '**/docker-poc/**',
          ],
        },
      ],
    },
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  { languageOptions: { globals: globals.node } },
  {
    files: ['apps/web/src/**/*.{ts,tsx}'],
    languageOptions: { globals: globals.browser },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            '@nestjs/*',
            'pg',
            '**/api/**',
            '**/worker/**',
            '@deploydock/docker-poc',
            '@deploydock/auth-poc',
            '**/auth-poc/**',
            '@deploydock/queue-poc',
            '**/queue-poc/**',
            '**/docker-poc/**',
          ],
        },
      ],
    },
  },
);
