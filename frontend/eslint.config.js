import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import { reactRefresh } from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite(),
    ],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
    rules: {
      // React Compiler compatibility rules introduced in eslint-plugin-react-hooks@7.1.x.
      // These enforce patterns required for the React Compiler (still experimental).
      // Set to warn so existing code compiles while we adopt patterns incrementally.
      'react-hooks/set-state-in-effect': 'warn',
      'react-hooks/refs': 'warn',
      'react-hooks/purity': 'warn',
      'react-hooks/preserve-manual-memoization': 'warn',
      'react-hooks/use-memo': 'warn',
      'react-hooks/immutability': 'warn',
      'react-hooks/globals': 'warn',
      'react-hooks/static-components': 'warn',
      'react-hooks/set-state-in-render': 'warn',
      'react-hooks/error-boundaries': 'warn',
      'react-hooks/config': 'warn',
      'react-hooks/gating': 'warn',
    },
  },
  {
    // Vendored shadcn/ui components; these export a helper constant (e.g.
    // buttonVariants) alongside the component, which eslint-plugin-react-refresh
    // 0.5.5 now correctly flags. Downgrade to warn rather than restructure
    // generated files.
    files: ['src/components/ui/**/*.{ts,tsx}'],
    rules: {
      'react-refresh/only-export-components': 'warn',
    },
  },
  {
    // Early tripwire for the phone 44px hit target. It only flags a short size
    // class written as a plain string on a button or link in the covered
    // phone surface; the browser measurement in e2e/hit-target.spec.ts is the
    // real check. Size such controls with hitTarget() from @/lib/hit-target.
    files: [
      'src/components/sidebar/**/*.tsx',
      'src/components/MobileMoreMenu.tsx',
      'src/components/NotificationPanel.tsx',
      'src/components/ui/checkbox.tsx',
    ],
    ignores: ['**/*.test.tsx', '**/__tests__/**'],
    rules: {
      'no-restricted-syntax': [
        'warn',
        {
          selector:
            "JSXOpeningElement[name.name=/^(button|Button|a)$/]:not(:has(JSXAttribute[name.name='phoneTarget'][value.value='extend'])) > JSXAttribute[name.name='className'] > Literal[value=/(^|\\s)(h|w|size)-([0-9]|10)(\\s|$)/]:not([value=/max-md:(min-h|h|size)-11/])",
          message:
            'Short fixed size on a tappable control. Use hitTarget() from @/lib/hit-target so phones get a 44px hit area.',
        },
      ],
    },
  },
])
