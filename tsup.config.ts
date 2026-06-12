export default {
  entry: { index: "src/index.ts" },
  format: ["cjs"],
  target: "node18",
  dts: true,
  clean: true,
  sourcemap: true,
  shims: false,
  banner: {
    js: "#!/usr/bin/env node",
  },
};
