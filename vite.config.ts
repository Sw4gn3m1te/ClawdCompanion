import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  server: { port: 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
  build: {
    target: "es2022",
    // two windows: Clawd (index.html) and the chat next to him (chat.html)
    rollupOptions: { input: { main: "index.html", chat: "chat.html" } },
  },
});
