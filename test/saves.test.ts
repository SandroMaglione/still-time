/**
 * What a build on Ritmo 0.19.1 saved still loads, and plays on the same.
 *
 * `fixtures/saves-ritmo-0.19.1.json` was written by `origin/main` at 5113871 (the deployed build, Ritmo 0.19.1),
 * before the upgrade to 0.28. It holds:
 * - the device's progress, as the page's `Progress` layer wrote it under its storage key: the save that lives in a
 *   player's browser;
 * - runtime snapshots taken mid-fight in every room after a fixed walk, and one taken just after a hit (the `Dead`
 *   state and its retry deadline), each with the view at that moment, the thumbs fed after it (run-length
 *   `[steps, x, y, tap]`), and the view those thumbs led to. The page keeps these only in memory (the clear replay),
 *   but they are the world's whole saved shape.
 *
 * Views leave out the room's fixed layout (it comes from `rooms.ts`, not the save).
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

import { Effect } from "effect"
import * as KeyValueStore from "effect/persistence/KeyValueStore"

import { Progress, layer as progressLayer, progressKey, storagePrefix } from "../src/host/progress.ts"
import type { Best } from "../src/sim/progress.ts"
import { createFight, type Thumb } from "../src/sim/simulation.ts"
import type { FightView } from "../src/sim/view.ts"

interface SavedFight {
  readonly room: number
  readonly name: string
  readonly flow: string
  readonly snapshot: unknown
  readonly view: unknown
  readonly inputs: ReadonlyArray<readonly [number, number, number, 0 | 1]>
  readonly viewAfter: unknown
}

interface Saves {
  readonly ritmo: string
  readonly progress: { readonly key: string; readonly value: string; readonly best: Best }
  readonly fights: ReadonlyArray<SavedFight>
}

const saves: Saves = JSON.parse(readFileSync(new URL("./fixtures/saves-ritmo-0.19.1.json", import.meta.url), "utf8"))

/** The room's fixed layout is left out, as when the fixture was written. */
const STATIC = new Set(["cover", "hazards", "belts", "roomNames"])
const dynamic = (view: FightView): unknown => {
  const kept: Record<string, unknown> = Object.fromEntries(Object.entries(JSON.parse(JSON.stringify(view))).filter(([k]) => !STATIC.has(k)))
  return { ...kept, room: { index: view.room.index, name: view.room.name } }
}

test("the device's progress saved by the 0.19.1 build loads with every room's best", async () => {
  assert.equal(saves.progress.key, `${storagePrefix}${progressKey}`)
  const best = await Effect.runPromise(Effect.gen(function*() {
    const store = yield* KeyValueStore.KeyValueStore
    yield* store.set(saves.progress.key, saves.progress.value)
    const progress = yield* Effect.provide(Effect.gen(function*() { return yield* Progress }), progressLayer)
    return [yield* progress.best, yield* store.get(`${saves.progress.key}.unreadable`)] as const
  }).pipe(Effect.provide(KeyValueStore.layerMemory)))
  assert.deepEqual(best[0], saves.progress.best)
  assert.equal(best[1], undefined, "nothing was kept aside as unreadable")
})

test("the fixture covers every room, mid-fight, and a hit", () => {
  assert.equal(saves.ritmo, "0.19.1")
  assert.equal(new Set(saves.fights.map((f) => f.room)).size, 30)
  assert.ok(saves.fights.some((f) => f.flow === "dead"))
})

for (const saved of saves.fights) {
  test(`a 0.19.1 snapshot restores in ${saved.name} (${saved.flow}): the same view, and the same view after the same thumbs`, () => {
    const thumbs: Array<Thumb> = saved.inputs.flatMap(([steps, x, y, tap]) => Array.from({ length: steps }, () => ({ x, y, tap: tap === 1 })))
    let next = 0
    const fight = createFight(saved.room, { snapshot: () => thumbs[next++] ?? { x: 0, y: 0, tap: false } }, { open: true })
    const restored = fight.runtime.restore(saved.snapshot)
    assert.ok(restored.ok, `restore failed: ${JSON.stringify(restored.ok ? null : restored.error)}`)
    assert.deepEqual(dynamic(fight.view()), saved.view)
    // The world saved again holds what was loaded: every entity, value, scope and machine state. Ritmo 0.28 adds two
    // fields a 0.19.1 save does not have: the pinned schema stamp, and the queued next states (none, after a load
    // of a save that has none).
    const again = fight.runtime.snapshot()
    assert.ok(again.ok)
    const { version, gameVersion, schema, nextStates, ...world } = again.value
    assert.match(schema ?? "", /^[0-9a-f]{16}$/)
    assert.deepEqual(nextStates, {})
    const { version: savedVersion, gameVersion: savedGameVersion, ...savedWorld } = saved.snapshot as Record<string, unknown>
    assert.deepEqual([version, gameVersion], [savedVersion, savedGameVersion])
    assert.deepEqual(world, savedWorld)
    for (let i = 0; i < thumbs.length; i++) fight.tick()
    assert.deepEqual(dynamic(fight.view()), saved.viewAfter)
  })
}
