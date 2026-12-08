import { defineConfig } from "vite-plus";

export default defineConfig({
  // The CLI ships as one minified ESM file with its dependencies inlined, so an install
  // downloads a single module and startup does not resolve hundreds of files.
  pack: {
    entry: { cli: "src/cli.ts" },
    format: "esm",
    platform: "node",
    target: "node26",
    outDir: "dist",
    clean: true,
    minify: true,
    sourcemap: false,
    dts: false,
    // Runtime packages are devDependencies: they are bundled, so users install nothing.
    deps: { alwaysBundle: [/./] },
    // jsonc-parser's default entry is a UMD build that require()s its own files at runtime.
    inputOptions: { resolve: { mainFields: ["module", "main"] } },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    globals: true,
    environment: "node",
    fileParallelism: false,
    setupFiles: ["tests/setup.ts"],
  },
  // Oxfmt defaults. Skipped: build output, generated and fixture files whose bytes tests
  // compare, scaffold templates users receive as written, and files npm or the agents CLI
  // rewrite themselves (formatting them would be undone on the next install or sync).
  fmt: {
    ignorePatterns: [
      "dist/**",
      "src/generated/**",
      "fixtures/**",
      "templates/**",
      "package.json",
      "package-lock.json",
      ".agents/**",
    ],
  },
  // Oxlint defaults, with type-aware rules and type checking (tests included).
  lint: {
    // cli.ts is the JSR entry: it only imports dist/cli.mjs, which does not exist until
    // `vp run build`, so type-checking it would make `vp check` depend on a build.
    ignorePatterns: ["dist/**", "cli.ts"],
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
});
