/**
 * The world: bodies on the floor (the player, enemies, shots), the run's
 * place through the rooms, the world speed, the thumb, and the events
 * between systems. Every saved value is an Effect schema (through `codec`),
 * so the world can be saved, restored, replayed and fuzzed.
 */
import type { InputCapture } from "@typeonce/ritmo-browser"
import { Clock, Descriptor, Schema } from "@typeonce/ritmo"
import { Schema as S } from "effect"

import { codec } from "./codec.ts"
import { ENEMY_KINDS, SHOT_KINDS, TUNING } from "./tuning.ts"

export const Root = Schema.defineRoot("Slap")

export const STEP = Clock.hz(60)
export const Time = Clock.resource("Slap/Time", STEP)

const point = S.Struct({ x: S.Number, y: S.Number })
/** A step deadline: saved as a whole step count, refined from the integer so the save-schema fingerprint sees it. */
const deadline = S.Int.pipe(S.check(S.isGreaterThanOrEqualTo(0)), S.annotate({ description: "ritmo/Clock.Deadline" }), S.refine(Clock.isDeadline(STEP)))
/** A count: a whole number, zero or more. */
const count = S.Int.check(S.isGreaterThanOrEqualTo(0))
/** World seconds left in a phase. */
const left = S.Struct({ left: S.Number })

/** Where something stands, in room metres from the top-left. */
export const Body = Descriptor.ConstructedComponent(codec(point))("Slap/Body", {
  meta: { x: { unit: "m", hint: "Room metres from the left wall." }, y: { unit: "m", hint: "Room metres from the top wall." } }
})

/**
 * Plus or minus the top speed, written out: `meta` ranges take literal numbers, and `-TUNING.player.speed` is typed
 * `number`. The `satisfies` ties the top to `TUNING.player.speed`, so changing it fails to compile here.
 */
const PLAYER_SPEED_RANGE = [-5, 5] as const satisfies readonly [number, typeof TUNING.player.speed]

/** The player's velocity this step, in real time (the world is what slows, not you). */
export const Player = Descriptor.ConstructedComponent(codec(S.Struct({ vx: S.Number, vy: S.Number })))("Slap/Player", {
  meta: {
    vx: { unit: "m/s", range: PLAYER_SPEED_RANGE },
    vy: { unit: "m/s", range: PLAYER_SPEED_RANGE }
  }
})

/** What an enemy is, which chamber of the room it guards, and whether it wears a crown: fixed for its life. */
export const Enemy = Descriptor.ConstructedComponent(codec(S.Struct({ kind: S.Literals(ENEMY_KINDS), chamber: count, captain: S.Boolean, quiet: S.Boolean })))("Slap/Enemy", { immutable: true })

/** A stalker: it moves only while you are still. */
export const Stalk = Descriptor.ConstructedComponent(codec(S.Struct({})))("Slap/Stalk", { immutable: true })

/** A runner's key, which it drops wherever it falls. */
export const Carry = Descriptor.ConstructedComponent(codec(S.Struct({ key: count })))("Slap/Carry", { immutable: true })

/**
 * A shooter's reload: world seconds until it may fire, and where it aims
 * (a scoped shooter stops turning it once locked).
 */
export const Reload = Descriptor.ConstructedComponent(codec(S.Struct({ left: S.Number, aim: S.Number })))("Slap/Reload", {
  meta: { left: { unit: "s", range: [0, 3], hint: "World seconds (slowed with the world) until the next shot." }, aim: { unit: "rad" } }
})

/** A shooter's footing: its post, where it last saw you (once it has), which way it sidesteps, and whether it is still walking in to its post. */
export const Post = Descriptor.ConstructedComponent(codec(S.Struct({
  hx: S.Number,
  hy: S.Number,
  seen: S.NullOr(point),
  strafe: S.Literals([1, -1]),
  arriving: S.Boolean
})))("Slap/Post", { meta: { hx: { unit: "m" }, hy: { unit: "m" } } })

/** A melee enemy's body: where its blade faces, and its walking pace as a share of top speed. */
export const Melee = Descriptor.ConstructedComponent(codec(S.Struct({ facing: S.Number, pace: S.Number })))("Slap/Melee", {
  meta: {
    facing: { unit: "rad" },
    pace: { unit: "share", range: [0.5, 1], hint: "Share of its kind's top speed." }
  }
})

/**
 * What a melee enemy is doing: waiting to see you, chasing (toward where it
 * last saw you), winding up, swinging, or recovering. `left` is world
 * seconds left in the phase.
 */
export const Blade = Descriptor.EntityState("Slap/Blade", {
  idle: {},
  chase: codec(point),
  windup: codec(left),
  swing: codec(left),
  recover: codec(left)
}, {
  transitions: { idle: ["chase", "windup"], chase: ["windup"], windup: ["swing"], swing: ["recover"], recover: ["chase"] }
})

/**
 * A grenadier's bomb: flying (in world time) toward where you stood, then
 * lying lit, its fuse burning down (`left` world seconds).
 */
export const Bomb = Descriptor.EntityState("Slap/Bomb", {
  flying: codec(S.Struct({ tx: S.Number, ty: S.Number })),
  lit: codec(left)
}, { transitions: { flying: ["lit"], lit: [] } })

/** Blast marks for the page to draw, with the step each went off on. */
export const Blasts = Descriptor.ConstructedResource(codec(S.Array(S.Struct({ x: S.Number, y: S.Number, born: S.Int }))))("Slap/Blasts")

/** Something flying: its kind and velocity in metres per world second. */
export const Shot = Descriptor.ConstructedComponent(codec(S.Struct({ kind: S.Literals(SHOT_KINDS), vx: S.Number, vy: S.Number })))("Slap/Shot", {
  meta: { vx: { unit: "m/s" }, vy: { unit: "m/s" } }
})

/** A room's best result this run: stars (1 to 3) and its fastest clear in world seconds. */
export const RoomResult = S.Struct({ stars: S.Int.check(S.isBetween({ minimum: 1, maximum: 3 })), world: S.Number.check(S.isGreaterThanOrEqualTo(0)) })
export type RoomResult = typeof RoomResult.Type

/**
 * Which room; how many times you were hit this run (`deaths`) and in this
 * room since you came into it (`hits`); the world seconds of this attempt;
 * each room's best result, by room index (loaded from the device's save at
 * the start of a run); and whether every room is open regardless (testing).
 */
export const Run = Descriptor.ConstructedResource(codec(S.Struct({
  room: count,
  deaths: count,
  hits: count,
  world: S.Number.check(S.isGreaterThanOrEqualTo(0)),
  best: S.Array(S.NullOr(RoomResult)),
  open: S.Boolean
})))("Slap/Run", { meta: { world: { unit: "s", hint: "World seconds (slowed with the world) of this attempt." } } })

/**
 * The room's cover that can break, by pillar index: hits a crate can still
 * take, 0 once broken; null for cover that never breaks. A new attempt mends it all.
 */
export const Wear = Descriptor.ConstructedResource(codec(S.Array(S.NullOr(count))))("Slap/Wear")

/**
 * The room's pressure plates: which are down (by plate index), which one you
 * stand on (a plate presses as you step onto it), and the step a wrong plate
 * of an ordered lock was pressed on (it pops that lock's plates back up).
 */
export const Plates = Descriptor.ConstructedResource(codec(S.Struct({ down: S.Array(S.Boolean), on: S.NullOr(count), missed: S.NullOr(S.Int) })))("Slap/Plates")

/** Which of the room's doors are open, by door index. Doors only open; a new attempt shuts them. */
export const Doors = Descriptor.ConstructedResource(codec(S.Array(S.Boolean)))("Slap/Doors")

/**
 * The room's keys: carried by their runner (at its last place), dropped on
 * the floor, held by you, or used on their door.
 */
const key = S.Union([
  S.Struct({ key: count, state: S.Literal("carried"), x: S.Number, y: S.Number }),
  S.Struct({ key: count, state: S.Literal("floor"), x: S.Number, y: S.Number }),
  S.Struct({ key: count, state: S.Literal("held") }),
  S.Struct({ key: count, state: S.Literal("used") })
])
export type Key = typeof key.Type
export const Keys = Descriptor.ConstructedResource(codec(S.Array(key)))("Slap/Keys")

/** World speed: 1 is real time, `TUNING.slow` when you are still. */
export const Pace = Descriptor.ConstructedResource(codec(S.Struct({ scale: S.Number })))("Slap/Pace", {
  meta: { scale: { unit: "share", range: [TUNING.slow, 1], hint: "World seconds per real second." } }
})

/** Cut marks for the page to draw, with the step each was made on; `blocked` marks a blow a guarded front stopped. */
export const Slashes = Descriptor.ConstructedResource(codec(S.Array(S.Struct({ x: S.Number, y: S.Number, angle: S.Number, born: S.Int, blocked: S.Boolean }))))("Slap/Slashes")

/**
 * The thumb, once per step: its push in world directions (length 0 at the
 * press point, 1 at full reach) and whether it tapped to continue.
 */
export interface Thumb {
  readonly x: number
  readonly y: number
  readonly tap: boolean
}

/** Where the thumb comes from: the page, a test script, a replay, or the fuzzer. */
export const ThumbInput = Descriptor.Service<InputCapture.Source<Thumb>>()("Slap/ThumbInput")
/** The thumb this step, captured once at the start of the schedule. */
export const Input = Descriptor.TransientResource<InputCapture.SnapshotOf<typeof ThumbInput>>()("Slap/Input")

/** Page commands that are not the thumb. */
export type Intent =
  | { readonly kind: "restart" }
  | { readonly kind: "goToRoom"; readonly room: number }

export const IntentEvent = Descriptor.Event<Intent>()("Slap/Intent")
/** A room to (re)build this step; `fresh` when you come into it anew (not a retry), which resets its hit count. */
export const EnterRoom = Descriptor.Event<{ readonly room: number; readonly fresh: boolean }>()("Slap/EnterRoom")
/** What can touch you: a shot, a swing, a blast, a hazard, or a stalker. */
export const HIT_BY = ["shot", "swing", "blast", "hazard", "touch"] as const
export type HitBy = (typeof HIT_BY)[number]
/** Something touched you. */
export const PlayerHit = Descriptor.Event<{ readonly by: HitBy }>()("Slap/PlayerHit")

export const Game = Schema.bind(
  Schema.fragment({
    components: { Body, Player, Enemy, Carry, Stalk, Reload, Post, Melee, Blade, Shot, Bomb },
    resources: { Time, Run, Pace, Slashes, Blasts, Doors, Wear, Plates, Keys, Input },
    events: { IntentEvent, EnterRoom, PlayerHit }
  }),
  Root
)

/**
 * Fighting, hit (by what, so the page can say what the rule was; a tap retries once `retryAt` is reached), room
 * cleared, or all rooms done; a clear carries its result.
 */
export const Flow = Game.StateMachine("Slap/Flow", {
  Playing: {},
  Dead: codec(S.Struct({ retryAt: deadline, by: S.Literals(HIT_BY) })),
  Cleared: codec(RoomResult),
  Won: codec(RoomResult)
})

/** Everything in the current room: cleared together when a room is (re)built. */
export const RoomScope = Game.EntityScope("Slap/Room")
