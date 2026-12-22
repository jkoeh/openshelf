import { defineConfig } from "vite";

// Keep Expo's deployment redirects and article-capture assets out of the story catalog.
export default defineConfig({ publicDir: false });
