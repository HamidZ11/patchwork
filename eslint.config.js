import js from '@eslint/js';
import tseslint from 'typescript-eslint';

// Each rule below stands for a bug this repository has already had, named by
// the commit that fixed it. ESLint keeps only the last `no-restricted-syntax`
// options that match a file, so every block lists everything it needs.

const ROUTE_CHECKS_REPOSITORY_ACCESS = {
  selector:
    'CallExpression[callee.object.name="app"][callee.property.name=/^(get|post|put|patch|delete)$/]' +
    ':has(> Literal[value=/:/])' +
    ':not(:has(Property[key.name="preHandler"] CallExpression[callee.property.name="requireRepositoryAccess"]))',
  message:
    'A route that takes an id must have deps.requireRepositoryAccess(...) in its preHandler, or it answers people who cannot access the repository (4d44749).',
};

// These two see only *persistence.ts files. A route that selects a JSON column
// itself, or the web app casting an API answer, is still up to the reviewer.
// This one covers `row.x as T`, and the same behind `?.`, `!`, `??` or `||`.
const STORED_JSON_IS_PARSED = {
  selector: 'TSAsExpression[expression.type=/^(Member|Chain|TSNonNull|Logical)Expression$/]',
  message:
    'A stored JSON column can hold an older shape than the current type. Parse it with its zod schema; a cast hides the mismatch until the page crashes (29fb6a6).',
};

const STORED_JSON_IS_NOT_PASSED_ON = {
  selector: 'TSPropertySignature > TSTypeAnnotation > TSUnknownKeyword',
  message:
    'An `unknown` field here is a stored JSON column handed on without being parsed, and whoever reads it next crashes on it. Parse it with its zod schema and give the field that type.',
};

const STUB_MATCH_NAMES_ITS_INTERFACE = {
  selector: 'ImportSpecifier[imported.name="STRIPE_TYPE_STUB_PATH"]',
  message:
    'Being declared somewhere in the stub is not proof: it declares the old field and its replacement under the same name. Use isDeclaredOnStubInterface (70f3962).',
};

const TEMPLATE_COMMAND_NAMES_ITS_USER = {
  selector: 'CallExpression[callee.property.name="runCmd"][arguments.length<2]',
  message:
    'Say which user this runs as, e.g. { user: "root" }. The base image is not root by default, so installing packages fails (d8b1e10).',
};

const TEST_IDS_ARE_NOT_CLOCK_BASED = {
  selector:
    'BinaryExpression[operator=/^[*+]$/] CallExpression[callee.object.name="Date"][callee.property.name="now"]' +
    ':not(NewExpression[callee.name="Date"] CallExpression)',
  message:
    'Test files run at the same time against one database, so ids made from the clock collide. Use uniqueGithubId() from fixtures.ts (e62d9f1).',
};

const TESTS_DO_NOT_LIST_THE_SHARED_TMPDIR = {
  selector: 'CallExpression[callee.name=/^readdir/] > CallExpression[callee.name="tmpdir"]',
  message:
    'Other tests write to the shared temp directory at the same time. Give this test its own TMPDIR and list that (663ac28).',
};

const TESTS = ['**/__tests__/**', '**/*.test.ts'];

function restrict(...rules) {
  return { rules: { 'no-restricted-syntax': ['error', ...rules] } };
}

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/.next/**',
      '**/.turbo/**',
      '**/node_modules/**',
      '**/migrations/**',
      'apps/web/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    files: ['apps/api/src/**/*.ts'],
    ignores: TESTS,
    ...restrict(ROUTE_CHECKS_REPOSITORY_ACCESS),
  },
  {
    files: ['apps/api/src/analysis/impact/predicates/*.ts', 'apps/api/src/remediation/**/*.ts'],
    ignores: [...TESTS, '**/predicates/engine.ts'],
    ...restrict(ROUTE_CHECKS_REPOSITORY_ACCESS, STUB_MATCH_NAMES_ITS_INTERFACE),
  },
  {
    // After the remediation block, which would otherwise replace these rules
    // for apps/api/src/remediation/persistence.ts.
    files: ['apps/*/src/**/*persistence.ts'],
    ...restrict(
      ROUTE_CHECKS_REPOSITORY_ACCESS,
      STORED_JSON_IS_PARSED,
      STORED_JSON_IS_NOT_PASSED_ON,
      STUB_MATCH_NAMES_ITS_INTERFACE,
    ),
  },
  {
    files: ['apps/worker/src/verification/e2b-template.ts'],
    ...restrict(TEMPLATE_COMMAND_NAMES_ITS_USER),
  },
  {
    files: TESTS,
    ...restrict(TEST_IDS_ARE_NOT_CLOCK_BASED, TESTS_DO_NOT_LIST_THE_SHARED_TMPDIR),
  },
);
