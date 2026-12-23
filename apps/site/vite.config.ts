import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

/** The security headers that the host sends (vercel.json), so that `npm run preview` runs the page under the same rules. */
const { headers } = JSON.parse(readFileSync(new URL('../../vercel.json', import.meta.url), 'utf8')) as { headers: { headers: { key: string; value: string }[] }[] }

export default defineConfig({
  plugins: [react()],
  define: { global: 'globalThis' },
  resolve: { alias: { buffer: 'buffer/' } },
  build: { target: 'es2022', chunkSizeWarningLimit: 2000 },
  preview: { headers: Object.fromEntries(headers.flatMap((rule) => rule.headers.map((h) => [h.key, h.value]))) },
})
