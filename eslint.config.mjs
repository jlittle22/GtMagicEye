import globals from "globals";

const SECRET_LOG_RESTRICTION = {
  selector:
    "CallExpression[callee.object.name='console'] Identifier[name=/^(token|jwt|password|passwordHash|JWT_SECRET|secret)$/i]",
  message: "Never log auth tokens, passwords, or secrets to console.",
};

const BASE_RULES = {
  "no-undef": "error",
  "no-unused-vars": [
    "error",
    {
      argsIgnorePattern: "^_",
      varsIgnorePattern: "^_",
      caughtErrorsIgnorePattern: "^_",
    },
  ],
  "no-const-assign": "error",
  "no-dupe-keys": "error",
  "no-duplicate-case": "error",
  "no-unreachable": "error",
  "no-async-promise-executor": "error",
  "no-self-assign": "error",
  "no-self-compare": "error",
  "no-loss-of-precision": "error",
  "eqeqeq": ["error", "always", { null: "ignore" }],
  "no-var": "error",
  "prefer-const": "error",
  "require-await": "error",
  "no-restricted-syntax": ["error", SECRET_LOG_RESTRICTION],
};

export default [
  {
    ignores: [
      "node_modules/**",
      "dist/**",
      ".agents/worktrees/**",
    ],
  },
  {
    files: ["src/**/*.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        ...globals.browser,
        __API_BASE__: "readonly",
        __STALE_AFTER_DAYS__: "readonly",
      },
    },
    rules: BASE_RULES,
  },
  {
    files: ["shared/**/*.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        ...globals.es2022,
      },
    },
    rules: BASE_RULES,
  },
  {
    files: ["server/**/*.js", "scripts/**/*.js", "scripts/**/*.mjs"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        ...globals.node,
      },
    },
    rules: BASE_RULES,
  },
  {
    files: ["build.cjs", "build-shell.cjs", "build-privacy.cjs", "config.cjs"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "commonjs",
      globals: {
        ...globals.node,
      },
    },
    rules: BASE_RULES,
  },
];
