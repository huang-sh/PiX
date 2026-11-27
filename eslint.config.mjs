import { builtinModules } from "node:module";
import tsParser from "@typescript-eslint/parser";
import vueParser from "vue-eslint-parser";

const platformLayers = "cli|core|electron|host|installer|preload|server";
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

function importRestrictions({ paths = [], patterns = [] }) {
  const dynamic = (condition, message) => ({
    // Select string literals and templates whose full specifier is known.
    selector: `ImportExpression:matches([source.value${condition}], [source.expressions.length=0][source.quasis.0.value.cooked${condition}])`,
    message,
  });
  return {
    "no-restricted-imports": ["error", { paths, patterns }],
    "no-restricted-syntax": [
      "error",
      ...paths.map(({ name, message }) => dynamic(`=${JSON.stringify(name)}`, message)),
      ...patterns.map(({ regex, message }) =>
        dynamic(`=/${regex.replaceAll("/", "\\u002f")}/iu`, message),
      ),
    ],
  };
}

const electronPackage = { name: "electron", message: electronMessage };
const electronSubpaths = { regex: "^electron/", message: electronMessage };
const nodeHostRestrictions = (layers, message) =>
  importRestrictions({
    paths: [electronPackage],
    patterns: [electronSubpaths, outsideLayer(layers, message)],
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
    rules: importRestrictions({
      paths: [{ name: "electron", message: rendererMessage }, ...nodeBuiltins(rendererMessage)],
      patterns: [
        { regex: "^(?:node:|electron/|@earendil-works/)", message: rendererMessage },
        outsideLayer(
          platformLayers,
          "The renderer may import shared contracts and renderer modules.",
        ),
      ],
    }),
  },
  {
    files: ["src/{cli,host,installer,server}/**/*.ts"],
    rules: nodeHostRestrictions(
      "electron|preload|renderer",
      "Keep plain Node hosts independent of desktop and renderer modules.",
    ),
  },
  {
    files: ["src/core/**/*.ts"],
    rules: nodeHostRestrictions(
      "cli|electron|host|installer|preload|renderer|server",
      "The core may import shared contracts and core modules.",
    ),
  },
  {
    files: ["src/shared/**/*.ts"],
    rules: importRestrictions({
      paths: [electronPackage, ...nodeBuiltins(sharedNodeMessage)],
      patterns: [
        electronSubpaths,
        { regex: "^node:", message: sharedNodeMessage },
        outsideLayer(
          `${platformLayers}|renderer`,
          "Shared modules cannot depend on an application layer.",
        ),
      ],
    }),
  },
  {
    files: ["src/preload/**/*.ts"],
    rules: importRestrictions({
      patterns: [
        outsideLayer(
          "cli|core|electron|host|installer|renderer|server",
          "Preload uses shared IPC contracts.",
        ),
      ],
    }),
  },
];
