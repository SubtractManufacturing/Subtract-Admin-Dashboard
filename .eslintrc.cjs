/**
 * This is intended to be a basic starting point for linting in your app.
 * It relies on recommended configs out of the box for simplicity, but you can
 * and should modify this configuration to best suit your team's needs.
 */

/** @type {import('eslint').Linter.Config} */
module.exports = {
  root: true,
  parserOptions: {
    ecmaVersion: "latest",
    sourceType: "module",
    ecmaFeatures: {
      jsx: true,
    },
  },
  env: {
    browser: true,
    commonjs: true,
    es6: true,
  },
  ignorePatterns: ["!**/.server", "!**/.client"],

  // Base config
  extends: ["eslint:recommended"],

  overrides: [
    // React
    {
      files: ["**/*.{js,jsx,ts,tsx}"],
      plugins: ["react", "jsx-a11y"],
      extends: [
        "plugin:react/recommended",
        "plugin:react/jsx-runtime",
        "plugin:react-hooks/recommended",
        "plugin:jsx-a11y/recommended",
      ],
      rules: {
        // Disabled: eslint-plugin-jsx-a11y uses minimatch v3 internals that
        // crash with the minimatch v10 override required by Trivy CVE-2026-26996.
        // Re-enable once the plugin ships a compatible release.
        "jsx-a11y/label-has-associated-control": "off",
      },
      settings: {
        react: {
          version: "detect",
        },
        formComponents: ["Form"],
        linkComponents: [
          { name: "Link", linkAttribute: "to" },
          { name: "NavLink", linkAttribute: "to" },
        ],
        "import/resolver": {
          typescript: {},
        },
      },
    },

    // Typescript
    {
      files: ["**/*.{ts,tsx}"],
      plugins: ["@typescript-eslint", "import"],
      parser: "@typescript-eslint/parser",
      settings: {
        "import/internal-regex": "^~/",
        "import/resolver": {
          node: {
            extensions: [".ts", ".tsx"],
          },
          typescript: {
            alwaysTryTypes: true,
          },
        },
      },
      extends: [
        "plugin:@typescript-eslint/recommended",
        "plugin:import/recommended",
        "plugin:import/typescript",
      ],
    },

    // Node
    {
      files: [".eslintrc.js"],
      env: {
        node: true,
      },
    },

    // Test files — silence no-undef for Vitest globals (describe, it, expect, vi, etc.)
    {
      files: ["**/*.test.{ts,tsx}"],
      env: { node: true },
      globals: {
        describe: "readonly",
        it: "readonly",
        test: "readonly",
        expect: "readonly",
        vi: "readonly",
        beforeAll: "readonly",
        afterAll: "readonly",
        beforeEach: "readonly",
        afterEach: "readonly",
      },
      rules: {
        "no-restricted-syntax": [
          "error",
          {
            selector:
              "ExpressionStatement > CallExpression[callee.object.name='fc'][callee.property.name='assert']",
            message: "fc.assert is async: without `await` a failing property passes silently.",
          },
          {
            selector: "CallExpression[callee.property.name='only'][callee.object.name=/^(it|test|describe)$/]",
            message: "A focused test silently skips the rest of the suite.",
          },
        ],
      },
    },

    // Playwright fixtures receive a `use` callback that is not a React hook
    {
      files: ["e2e/**/*.ts"],
      env: { node: true },
      rules: { "react-hooks/rules-of-hooks": "off" },
    },
  ],
};
