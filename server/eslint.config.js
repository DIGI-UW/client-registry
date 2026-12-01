const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  { ignores: ['node_modules/', 'gui/', 'coverage/'] },
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
    rules: {
      semi: ['error', 'always'],
    },
  },
  {
    files: ['__tests__/**', '**/__mocks__/**'],
    languageOptions: {
      globals: { ...globals.jest },
    },
  },
];
