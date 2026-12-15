import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

// Shared baseline: @cloudflare/oxlint-config (pins in AGENTS.md, "Tooling"); type-aware rules run on tsrs.
// Rules the preset enables that this repo does not pass yet are listed below with their finding counts.
// Turn one on by deleting its line and fixing what it reports; the list only shrinks.
const baselineOff = {
  // baseline:begin
  curly: "off", // 2695
  "typescript/array-type": "off", // 849
  "typescript/no-unsafe-member-access": "off", // 474
  "no-console": "off", // 345
  "no-var": "off", // 260
  "import/consistent-type-specifier-style": "off", // 241
  "typescript/no-unsafe-call": "off", // 239
  "unicorn/numeric-separators-style": "off", // 222
  "typescript/no-floating-promises": "off", // 170
  "typescript/no-non-null-assertion": "off", // 168
  "typescript/no-unnecessary-type-assertion": "off", // 161
  "typescript/no-unsafe-assignment": "off", // 159
  "typescript/await-thenable": "off", // 119
  "typescript/no-unsafe-argument": "off", // 108
  "unicorn/consistent-function-scoping": "off", // 90
  "typescript/no-unsafe-type-assertion": "off", // 88
  "unicorn/prefer-dom-node-append": "off", // 86
  "typescript/no-explicit-any": "off", // 75
  "prefer-arrow-callback": "off", // 71
  "typescript/no-unsafe-return": "off", // 63
  "unicorn/prefer-string-replace-all": "off", // 54
  "unicorn/catch-error-name": "off", // 47
  "object-shorthand": "off", // 42
  "@nkzw/no-instanceof": "off", // 32
  "typescript/use-unknown-in-catch-callback-variable": "off", // 31
  "no-empty": "off", // 30
  "no-promise-executor-return": "off", // 26
  "unicorn/prefer-string-raw": "off", // 24
  "no-undef": "off", // 16
  "typescript/no-misused-promises": "off", // 14
  "unicorn/prefer-number-properties": "off", // 12
  "quality/no-array-filter-map": "off", // 9
  "unicorn/no-hex-escape": "off", // 9
  "unicorn/prefer-at": "off", // 8
  "import/export": "off", // 8
  "typescript/unbound-method": "off", // 8
  "preserve-caught-error": "off", // 6
  "no-useless-assignment": "off", // 6
  "typescript/consistent-type-imports": "off", // 5
  "prefer-object-has-own": "off", // 4
  "quality/no-unsafe-dictionary-type": "off", // 4
  "no-control-regex": "off", // 4
  "quality/no-chained-type-assertions": "off", // 3
  "import/no-namespace": "off", // 3
  "unicorn/prefer-set-has": "off", // 3
  eqeqeq: "off", // 2
  "quality/no-conditional-empty-object-spread": "off", // 2
  "unicorn/prefer-structured-clone": "off", // 2
  "typescript/no-misused-spread": "off", // 2
  "unicorn/prefer-single-call": "off", // 1
  "prefer-const": "off", // 1
  "no-regex-spaces": "off", // 1
  "no-unused-vars": "off", // 1
  "typescript/no-require-imports": "off", // 1
  "array-callback-return": "off", // 1
  "typescript/no-import-type-side-effects": "off", // 1
  "react-hooks/rules-of-hooks": "off", // 1
  "typescript/require-array-sort-compare": "off", // 1
  // baseline:end
};

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  options: { typeCheck: false },
  ignorePatterns: [
    ...cloudflare.ignorePatterns,
    ".agent/**",
    ".agents/**",
    ".claude/**",
    ".codex/**",
    ".continue/**",
    ".cursor/**",
    ".gemini/**",
    ".opencode/**",
    ".pi/**",
    ".roo/**",
    ".windsurf/**",
    "tools/oxlint/anti-slop/**",
    "types/**",
    "**/worker-configuration.d.ts",
    "vendor/**",
    "packages/dev/vendor/**",
    "src/templates-embedded.ts",
  ],
  jsPlugins: [
    { name: "anti-slop", specifier: "./tools/oxlint/anti-slop/index.ts" },
    { name: "sproutboat", specifier: "./.oxlint/sproutboat/index.ts" },
  ],
  overrides: [
    {
      // Comments here are bytes that matter, so they are left as they are: an edit changes a build or generation
      // identity, or the file is code someone copies, or it has to stay verbatim. Trim them in a change that accepts that.
      files: [
        // Hashed by integrationIdentity() (build.ts) into the compile key.
        "src/build.ts",
        "src/sqlite.ts",
        "packages/dev/src/compile.ts",
        "packages/dev/src/bearssl.ts",
        "packages/dev/src/toolchain.ts",
        // Shim sources and stubs injected into the app bundle, which is hashed and compiled.
        "src/node-shims.ts",
        "src/bundle.ts",
        // Copied into user projects and embedded verbatim in src/templates-embedded.ts.
        "templates/**",
        // Apps the benchmarks and conformance runs build and compare.
        "examples/*/**",
        "dogfood/**",
        "bench/**",
        "test/fixtures/*/src/**",
        "test/fixtures/workers-verbatim/**",
        "test/fixtures/runtime-comparison/**",
      ],
      rules: { "sproutboat/max-comment-lines": "off" },
    },
    {
      files: ["examples/*/src/**", "examples/*/*/src/**", "dogfood/*/src/**", "test/fixtures/*/src/**"],
      rules: { "anti-slop/require-safety-comment-for-type-assertion": "off" },
    },
    {
      // The starters are code for people to copy into their own projects, so they are written as standard Workers
      // TypeScript (typeof checks on a parsed body, a Record for a JSON object), not in this repository's dialect.
      files: ["templates/**"],
      rules: {
        "anti-slop/no-chained-type-assertions": "off",
        "anti-slop/no-conditional-empty-object-spread": "off",
        "anti-slop/no-known-value-widening": "off",
        "anti-slop/no-module-mocking": "off",
        "anti-slop/no-object-parameters": "off",
        "anti-slop/no-reflect-apply": "off",
        "anti-slop/no-reflect-get": "off",
        "anti-slop/no-runtime-typeof": "off",
        "anti-slop/no-shape-in-symbol-names": "off",
        "anti-slop/no-unknown-parameters": "off",
        "anti-slop/no-unknown-returns": "off",
        "anti-slop/no-unknown-type-aliases": "off",
        "anti-slop/no-unsafe-dictionary-type": "off",
        "anti-slop/no-widen-then-assert": "off",
        "anti-slop/require-safety-comment-for-type-assertion": "off",
      },
    },
    // Last, so the preset's own overrides (some use the @typescript-eslint/ alias) can't re-enable a baselined rule.
    { files: ["**/*"], rules: baselineOff },
  ],
  rules: {
    "sproutboat/max-comment-lines": "error",
    "anti-slop/no-chained-type-assertions": "error",
    "anti-slop/no-conditional-empty-object-spread": "error",
    "anti-slop/no-known-value-widening": "error",
    "anti-slop/no-module-mocking": "error",
    "anti-slop/no-object-parameters": "error",
    "anti-slop/no-reflect-apply": "error",
    "anti-slop/no-reflect-get": "error",
    "anti-slop/no-runtime-typeof": "error",
    "anti-slop/no-shape-in-symbol-names": "error",
    "anti-slop/no-unknown-parameters": "error",
    "anti-slop/no-unknown-returns": "error",
    "anti-slop/no-unknown-type-aliases": "error",
    "anti-slop/no-unsafe-dictionary-type": "error",
    "anti-slop/no-widen-then-assert": "error",
    "anti-slop/require-safety-comment-for-type-assertion": "error",
  },
});
