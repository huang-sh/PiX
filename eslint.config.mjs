import { builtinModules } from "node:module";
import tsParser from "@typescript-eslint/parser";
import vueParser from "vue-eslint-parser";

const platformLayers = "cli|core|electron|host|installer|preload|server";
/** Layers that also run on a plain Node host: the standalone host and the CLI. */
const nodeLayers = "cli|core|host|installer|server|shared";
const outsideLayer = (layers, message) => ({
  regex: `^(?:\\.\\./)+(?:${layers})(?:/|$)`,
  message,
});
const nodeBuiltins = (message) => [...new Set(builtinModules)].map((name) => ({ name, message }));
const rendererMessage = "Use the typed preload bridge for host operations.";
const electronMessage =
  "Only the desktop shell and its preload import Electron; this source also runs on a plain Node host.";
const sharedNodeMessage =
  "Shared modules also load in the renderer; Node builtins belong to a host layer.";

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
          paths: [{ name: "electron", message: rendererMessage }, ...nodeBuiltins(rendererMessage)],
          patterns: [
            {
              regex: "^(?:node:|electron/|@earendil-works/)",
              message: rendererMessage,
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
    files: [`src/{${nodeLayers.split("|").join(",")}}/**/*.ts`],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [{ name: "electron", message: electronMessage }],
          patterns: [{ regex: "^electron/", message: electronMessage }],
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
          paths: nodeBuiltins(sharedNodeMessage),
          patterns: [
            { regex: "^node:", message: sharedNodeMessage },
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
