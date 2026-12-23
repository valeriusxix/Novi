import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * The security headers that the host sends (vercel.json), so that `npm run preview` runs the page
 * under the same rules. They also let it reach the servers that are set for this build only.
 */
const { headers } = JSON.parse(readFileSync(new URL('../../vercel.json', import.meta.url), 'utf8')) as { headers: { headers: { key: string; value: string }[] }[] }
const beacon = JSON.parse(process.env.VITE_MARKET_BEACON ?? '{"urls":[]}') as { urls: string[] }
const servers = [...['OPERATOR', 'RPC', 'FRIENDBOT'].flatMap((s) => process.env[`VITE_MARKET_${s}_URL`] ?? []), ...beacon.urls].map((url) => new URL(url).origin)
const forPreview = (value: string) => value.replace('connect-src ', () => ['connect-src', ...servers, ''].join(' '))

export default defineConfig({
  plugins: [react()],
  define: { global: 'globalThis' },
  resolve: { alias: { buffer: 'buffer/' } },
  build: { target: 'es2022', chunkSizeWarningLimit: 2000 },
  preview: { headers: Object.fromEntries(headers.flatMap((rule) => rule.headers.map((h) => [h.key, forPreview(h.value)]))) },
})
