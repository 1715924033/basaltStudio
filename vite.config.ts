import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Tauri 桌面壳：构建产物在 dist/，由 src-tauri 在编译期嵌入（frontendDist）。
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
  },
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 1200,
  },
});