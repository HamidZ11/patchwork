import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    '.next/**',
    'out/**',
    'build/**',
    'next-env.d.ts',
  ]),
  {
    // Each of these stands for a bug this app has already had, named by the
    // commit that fixed it.
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['**/__tests__/**'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'ExpressionStatement > :matches(CallExpression[callee.name="apiFetch"], AwaitExpression[argument.callee.name="apiFetch"])',
          message:
            'apiFetch does not throw when the API refuses. Check the response, or the person sees nothing happen (663ac28).',
        },
        {
          selector:
            ':matches(JSXText[value=/—/], Literal[value=/—/], TemplateElement[value.cooked=/—/])',
          message: 'No em dashes in UI copy, see DESIGN.md (ea5eda4).',
        },
        {
          selector:
            'BinaryExpression:has(> MemberExpression[property.name="workspacePath"]):has(> Literal)',
          message:
            "Use isRootWorkspace(). The API sends '' for the repository root, not '.' (f0ca111).",
        },
        {
          selector:
            'JSXExpressionContainer > MemberExpression[object.name="assessment"][property.name="reason"]',
          message:
            'Use reasonText(). The stored reason starts with an internal "[workspace] STATUS:" prefix (468f762).',
        },
      ],
    },
  },
]);

export default eslintConfig;
