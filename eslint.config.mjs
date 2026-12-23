import { defineConfig, globalIgnores } from "eslint/config";
import tsParser from "@typescript-eslint/parser";
import tsPlugin from "@typescript-eslint/eslint-plugin";
import js from "@eslint/js";

export default defineConfig([globalIgnores(["lib/"]), {
  extends: [ js.configs.recommended, tsPlugin.configs["flat/recommended"] ],

  languageOptions: {
    parser: tsParser,
    ecmaVersion: 2024,
    sourceType: "module",
  },

  rules: {
    quotes: ["error", "double"],
    indent: ["error", 2, {
      SwitchCase: 1,
    }],
    "linebreak-style": ["error", "unix"],
    semi: ["error", "always"],
    "comma-dangle": ["error", "always-multiline"],
    "dot-notation": "error",
    eqeqeq: "error",
    curly: ["error", "all"],
    "brace-style": ["error"],
    "prefer-arrow-callback": "warn",
    "max-len": ["warn", 180],
    "@typescript-eslint/no-unused-vars": ["error", {
      caughtErrors: "none",
    }],
    "@typescript-eslint/no-non-null-assertion": "off",
    "@typescript-eslint/no-use-before-define": ["error", {
      classes: false,
    }],
  },
}, {
  // Node loads a source file by erasing its types, without reading the modules it imports, so an import that brings only types has to say so.
  files: ["src/**/*.ts"],

  rules: {
    "@typescript-eslint/consistent-type-imports": ["error", {
      fixStyle: "separate-type-imports",
    }],
    "@typescript-eslint/no-import-type-side-effects": "error",
  },
}]);
