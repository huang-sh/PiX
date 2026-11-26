import { builtinModules } from "node:module";
import tsParser from "@typescript-eslint/parser";
import vueParser from "vue-eslint-parser";

const platformLayers = "cli|core|electron|host|installer|preload|server";
const outsideLayer = (layers, message) => ({
  regex: `^(?:\\.\\./)+(?:${layers})(?:/|$)`,
  message,
});

export default [
  {
    ignores: ["test/workspace/**"],
  },
  {
    files: ["**/*.{js,mjs,ts,vue}"],
    rules: {
      "no-constant-binary-expression": "error",
      "no-debugger": "error",
      "no-dupe-keys": "error",
      "no-unreachable": "error",
      "no-unused-labels": "error",
    },
  },
  {
    files: ["**/*.{js,mjs}"],
    rules: {
      "no-unused-vars": ["error", { args: "none", caughtErrors: "none", varsIgnorePattern: "^_" }],
    },
  },
  {
    files: ["**/*.ts"],
    languageOptions: { parser: tsParser },
  },
  {
    files: ["**/*.vue"],
    languageOptions: { parser: vueParser, parserOptions: { parser: tsParser } },
  },
  {
    files: ["src/renderer/**/*.{ts,vue}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [...new Set(["electron", ...builtinModules])].map((name) => ({
            name,
            message: "Use the typed preload bridge for host operations.",
          })),
          patterns: [
            {
              regex: "^(?:node:|electron/|@earendil-works/)",
              message: "Use the typed preload bridge for host operations.",
            },
            outsideLayer(
              platformLayers,
              "The renderer may import shared contracts and renderer modules.",
            ),
          ],
        },
      ],
    },
  },
  {
    files: ["src/shared/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            outsideLayer(
              `${platformLayers}|renderer`,
              "Shared modules cannot depend on an application layer.",
            ),
          ],
        },
      ],
    },
  },
  {
    files: ["src/preload/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            outsideLayer(
              "cli|core|electron|host|installer|renderer|server",
              "Preload uses shared IPC contracts.",
            ),
          ],
        },
      ],
    },
  },
];
