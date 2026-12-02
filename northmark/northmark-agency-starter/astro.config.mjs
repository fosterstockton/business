import { defineConfig } from "astro/config";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  compressHTML: true,
  vite: {
    plugins: [tailwindcss()]
  },
  site: process.env.SITE_URL || undefined
});