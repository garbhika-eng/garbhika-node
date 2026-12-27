// Finds real mistakes (undefined names, unused code); style is left to the author.
import js from '@eslint/js'
import globals from 'globals'
export default [js.configs.recommended, { files: ['**/*.{js,mjs}'], languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: { ...globals.node } }, rules: { 'no-empty': ['error', { allowEmptyCatch: true }], 'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', ignoreRestSiblings: true }] } },
  // Load test scripts run inside k6, which provides these names.
  { files: ['audit/load/{mixed,booking-race,login}.js'], languageOptions: { globals: { __ENV: 'readonly', __VU: 'readonly', __ITER: 'readonly', open: 'readonly' } } }]
