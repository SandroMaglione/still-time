import { fileURLToPath } from "node:url"

import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import { Stage } from "alchemy/Stage"
import * as Effect from "effect/Effect"

// Keep deployment dependencies separate from the browser game.
const rootDir = fileURLToPath(new URL("..", import.meta.url))

// Only production claims the custom domain; previews stay on workers.dev.
const productionDomain = "still-time.typeonce.games"

// The game has no server: saves stay in the player's browser, so every stage
// is the Vite build served as static files.
export default Alchemy.Stack(
  "still-time",
  {
    providers: Cloudflare.providers(),
    // Share deployment state across checkouts through the Cloudflare account.
    state: Cloudflare.state()
  },
  Effect.gen(function* () {
    const stage = yield* Stage
    const game = yield* Cloudflare.Website.Vite("Game", {
      rootDir,
      ...(stage === "prod" ? { domain: productionDomain } : {})
    })
    return { url: game.url }
  })
)
