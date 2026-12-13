import { defineConfig } from 'cf/config'

// Deployed with `cf deploy ./dist`: an assets-only Worker built from the
// directory `vite build` emits. No `entrypoint`, nothing runs on the Worker.
export default defineConfig({
  // Not a secret. Pinned so a deploy never lands in another account.
  accountId: 'e680616185a3b617a32987a6571991b7',
  worker: {
    name: 'peitho-studio-site',
    compatibilityDate: '2026-08-15',
    assets: {
      notFoundHandling: '404-page',
    },
    // A deploy creates the DNS record and certificate on the piconic.ai zone
    // itself; nothing to set up in the dashboard.
    domains: ['peitho-studio.piconic.ai'],
    // No `*.workers.dev` copy of the production page. Per-version preview URLs
    // stay on: a deploy syncs this flag to the dashboard, and it defaults to
    // `workersDev`, so leaving it out would switch them off again.
    workersDev: false,
    previewUrls: true,
  },
})
