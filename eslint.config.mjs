import js from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";

export default tseslint.config(
  {
    ignores: ["**/node_modules/**", "**/.next/**", "**/next-env.d.ts", "**/.venv/**", "preview/**", "test-results*/**", "playwright-report/**", "coverage/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  // Extend this list as each component finishes moving to message catalogs.
  {
    files: [
      "apps/web/src/components/workspace/{settings,hide-rules-settings,skill-studio,create-workspace,workspace-switcher,inventory,chat-pane,chat-answer,chat-history,chat-composer,chat-model,question-card,agent-steps-view,paper-cards}.tsx",
      "apps/web/src/app/w/*/{page,no-workspace}.tsx",
    ],
    rules: {
      "no-restricted-syntax": ["error", {
        selector: "JSXText[value=/[a-zA-Z一-龥]/], JSXAttribute[name.name=/^(aria-label|title|placeholder)$/] > Literal",
        message: "Use the locale catalog for visible text and accessible labels.",
      }],
    },
  },
  {
    languageOptions: { globals: { ...globals.browser, ...globals.node } },
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" }],
    },
  },
  {
    files: ["apps/web/src/**/*.{ts,tsx}"],
    plugins: { "react-hooks": reactHooks },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "error",
    },
  },
);
