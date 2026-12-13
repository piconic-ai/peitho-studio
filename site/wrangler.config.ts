import { defineWranglerConfig } from 'wrangler/experimental-config'

// Read only by `bun run preview` (`cf-wrangler dev`), which serves the built
// `dist/` the way production does. Deploys pass the directory to cf directly.
export default defineWranglerConfig({
  assetsDirectory: './dist',
  types: {
    generate: false,
  },
})
