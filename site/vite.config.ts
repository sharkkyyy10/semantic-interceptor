import { defineConfig } from "vite";

export default defineConfig({
  resolve: { conditions: ["source"] },
  define: { __MOONSHOT__: JSON.stringify(process.env.MOONSHOT !== "0") },
  build: { target: "es2022", sourcemap: false },
});
