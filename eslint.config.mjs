// Finds real mistakes (undefined names, unused code); style is left to the author.
import js from '@eslint/js'
import globals from 'globals'
export default [js.configs.recommended, { files: ['**/*.{js,mjs}'], languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: { ...globals.node } }, rules: { 'no-empty': ['error', { allowEmptyCatch: true }], 'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', ignoreRestSiblings: true }] } }]
