import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/node_modules/**", "**/dist/**", "apps/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      // Money is bigint; a stray Number() or parseFloat on an amount is a bug.
      "no-restricted-globals": ["error", { name: "parseFloat", message: "Money is bigint minor units (LED-9)." }],
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
);
