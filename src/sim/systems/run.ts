/**
 * The run: page commands and taps, entering a room (spawning its player and
 * enemies), its locks (keys dropped, picked up and used; doors opening), and
 * the outcome of each step (hit, cleared, all done) with its score.
 */
import { Clock, Ops } from "@typeonce/ritmo"

import { distanceTo } from "../geometry.ts"
import { unlocked } from "../progress.ts"
import { ROOMS, roomAt, type Lock, type Pillar } from "../rooms.ts"
import { Blade, Blasts, Body, Carry, Doors, Enemy, EnterRoom, Flow, Game, Input, IntentEvent, Keys, Melee, Pace, Player, PlayerHit, Post, Reload, RoomScope, Run, Shot, Slashes, Stalk, STEP, Time, type Key, type RoomResult, Plates, Wear } from "../schema.ts"
import { BOMB, COVER, CROWD, LOCKS, SHOOTERS, TUNING, isMelee } from "../tuning.ts"
import { EnemyRead, PlayerRead, RunnerRead, freshWear, roomOf } from "./queries.ts"

/** The first room of the run: built once by the setup schedule. */
export const OpenRunSystem = Game.System(
  "Slap/OpenRun",
  { resources: { run: Game.System.readResource(Run) }, events: { enter: Game.System.writeEvent(EnterRoom) } },
  ({ resources, events }) => {
    events.enter.emit({ room: resources.run.get().room, fresh: true })
  }
)

/** Taps and page commands: retry after a hit, next room after a clear, restart, jump to an open room. */
export const ApplyIntentSystem = Game.System(
  "Slap/ApplyIntent",
  {
    resources: { run: Game.System.readResource(Run), input: Game.System.readResource(Input), time: Game.System.readResource(Time) },
    machines: { flow: Game.System.machine(Flow) },
    events: { intents: Game.System.readEvent(IntentEvent), enter: Game.System.writeEvent(EnterRoom) }
  },
  ({ resources, machines, events }) => {
    const flow = machines.flow.get()
    const run = resources.run.get()
    const room = run.room
    if (resources.input.get().tap) {
      if (flow._tag === "Dead" && Clock.reached(resources.time.get(), flow.retryAt)) events.enter.emit({ room, fresh: false })
      else if (flow._tag === "Cleared") events.enter.emit({ room: room + 1, fresh: true })
      else if (flow._tag === "Won") events.enter.emit({ room: 0, fresh: true })
    }
    for (const intent of events.intents.all()) {
      // A restart mid-room counts as a retry; after a clear it is a fresh go at the room.
      if (intent.kind === "restart") events.enter.emit({ room, fresh: flow._tag === "Cleared" || flow._tag === "Won" })
      else if (intent.room >= 0 && intent.room < ROOMS.length && (run.open || unlocked(run.best, intent.room))) events.enter.emit({ room: intent.room, fresh: true })
    }
  }
)

/**
 * Builds the room asked for: clears the old one, spawns the player, the enemies and any shot already in the air,
 * shuts its doors, back to Playing.
 */
export const BuildRoomSystem = Game.System(
  "Slap/BuildRoom",
  {
    resources: {
      run: Game.System.writeResource(Run),
      pace: Game.System.writeResource(Pace),
      slashes: Game.System.writeResource(Slashes),
      blasts: Game.System.writeResource(Blasts),
      doors: Game.System.writeResource(Doors),
      plates: Game.System.writeResource(Plates),
      wear: Game.System.writeResource(Wear),
      keys: Game.System.writeResource(Keys)
    },
    nextMachines: { flow: Game.System.nextState(Flow) },
    events: { enter: Game.System.readEvent(EnterRoom) },
    commands: Game.System.commands(Game.System.spawns(Body, Player, Enemy, Carry, Stalk, Reload, Post, Melee, Blade, Shot), Game.System.despawnsScope(RoomScope))
  },
  ({ resources, nextMachines, events, commands }) => {
    // Several requests in one step: the last one wins.
    const asked = events.enter.all().at(-1)
    if (asked === undefined) return
    const room = roomAt(asked.room)
    if (room === undefined) return
    commands.despawnScope(RoomScope)
    commands.spawnIn(RoomScope, Game.Command.spawn([Body, { x: room.start.x, y: room.start.y }], [Player, { vx: 0, vy: 0 }]))
    let walkers = 0
    const keys: Array<Key> = []
    for (const e of room.enemies) {
      const enemy = { kind: e.kind, chamber: e.chamber ?? 0, captain: e.captain ?? false, quiet: e.quiet ?? false }
      const kind = e.kind
      const toStart = Ops.atan2(room.start.y - e.y, room.start.x - e.x)
      if (isMelee(kind)) {
        const pace = CROWD.paces[walkers++ % CROWD.paces.length] ?? 1
        const melee = { facing: toStart, pace }
        commands.spawnIn(RoomScope, Game.Command.spawn([Body, { x: e.x, y: e.y }], [Enemy, enemy], [Melee, melee], [Blade, { _tag: "idle" }]))
      } else if (kind === "runner") {
        const key = e.key ?? 0
        commands.spawnIn(RoomScope, Game.Command.spawn([Body, { x: e.x, y: e.y }], [Enemy, enemy], [Carry, { key }]))
        keys.push({ key, state: "carried", x: e.x, y: e.y })
      } else if (kind === "stalker") {
        commands.spawnIn(RoomScope, Game.Command.spawn([Body, { x: e.x, y: e.y }], [Enemy, enemy], [Stalk, {}]))
      } else {
        const post = { hx: e.x, hy: e.y, seen: null, strafe: e.x < room.w / 2 ? 1 : -1, arriving: e.from !== undefined } as const
        const at = e.from ?? { x: e.x, y: e.y }
        // A scoped shooter starts uncharged: it must see you for a whole charge before its first shot.
        const spec = SHOOTERS[kind]
        const left = spec.scoped ? spec.period + e.delay : e.delay
        commands.spawnIn(RoomScope, Game.Command.spawn([Body, { x: at.x, y: at.y }], [Enemy, enemy], [Reload, { left, aim: toStart }], [Post, post]))
      }
    }
    // Shots already in flight as you come in (the Prologue opens on one, frozen): they hang until you move.
    for (const s of room.shots ?? []) commands.spawnIn(RoomScope, Game.Command.spawn([Body, { x: s.x, y: s.y }], [Shot, { kind: s.kind, vx: s.vx, vy: s.vy }]))
    const run = resources.run.get()
    resources.run.set({ room: asked.room, deaths: run.deaths, hits: asked.fresh ? 0 : run.hits, world: 0, best: run.best, open: run.open })
    resources.doors.set(room.doors.map(() => false))
    resources.plates.set({ down: (room.plates ?? []).map(() => false), on: null, missed: null })
    resources.wear.set(freshWear(room, COVER.crateHits))
    resources.blasts.set([])
    resources.keys.set(keys)
    resources.pace.set({ scale: TUNING.slow })
    resources.slashes.set([])
    nextMachines.flow.set({ _tag: "Playing" })
  }
)

/** Cut and blast marks fade out after their time. */
export const FadeSlashesSystem = Game.System(
  "Slap/FadeSlashes",
  { resources: { time: Game.System.readResource(Time), slashes: Game.System.writeResource(Slashes), blasts: Game.System.writeResource(Blasts) } },
  ({ resources }) => {
    const now = resources.time.get().step
    const slashes = resources.slashes.get()
    if (slashes.some((s) => now - s.born >= TUNING.slashSteps)) resources.slashes.set(slashes.filter((s) => now - s.born < TUNING.slashSteps))
    const blasts = resources.blasts.get()
    if (blasts.some((b) => now - b.born >= BOMB.showSteps)) resources.blasts.set(blasts.filter((b) => now - b.born < BOMB.showSteps))
  }
)

/**
 * Keys follow their runner; a runner gone (cut or shot) leaves its key on
 * the floor where it last stood; you pick up a key you walk over. A plate
 * presses as you step onto it; an ordered lock's wrong plate pops all its
 * plates back up. A door opens once its lock is met: its chamber's enemies
 * (or captains) all down, you standing at it with its key (which it keeps),
 * or its plates all down.
 */
export const LocksSystem = Game.System(
  "Slap/Locks",
  {
    when: [Game.Condition.inState(Flow, "Playing")],
    queries: { players: PlayerRead, enemies: EnemyRead, runners: RunnerRead },
    resources: {
      run: Game.System.readResource(Run),
      time: Game.System.readResource(Time),
      doors: Game.System.writeResource(Doors),
      keys: Game.System.writeResource(Keys),
      plates: Game.System.writeResource(Plates)
    }
  },
  ({ queries, resources }) => {
    const player = queries.players.each()[0]
    if (player === undefined) return
    const me = queries.players.data.body.get(player)
    const room = roomOf(resources.run.get().room)
    const runnerData = queries.runners.data
    const runners = queries.runners.each().map((e) => ({ key: runnerData.carry.get(e).key, at: runnerData.body.get(e) }))
    let changed = false
    let keys = resources.keys.get().map((k): Key => {
      if (k.state === "carried") {
        changed = true
        const runner = runners.find((r) => r.key === k.key)
        return runner === undefined ? { key: k.key, state: "floor", x: k.x, y: k.y } : { key: k.key, state: "carried", x: runner.at.x, y: runner.at.y }
      }
      if (k.state === "floor" && Ops.hypot(k.x - me.x, k.y - me.y) <= LOCKS.pickup) {
        changed = true
        return { key: k.key, state: "held" }
      }
      return k
    })
    // Plates: the one you stand on, pressed as you step onto it.
    const plates = resources.plates.get()
    const on = (room.plates ?? []).findIndex((p) => Ops.hypot(p.x - me.x, p.y - me.y) <= LOCKS.plate)
    const standing = on === -1 ? null : on
    let down = plates.down
    let missed = plates.missed
    if (standing !== null && standing !== plates.on && down[standing] !== true) {
      const lock = room.doors.map((d) => d.lock).find((l) => l.kind === "plates" && l.plates.includes(standing))
      if (lock !== undefined && lock.kind === "plates") {
        const next = lock.plates.find((p) => down[p] !== true)
        if (!lock.ordered || next === standing) down = down.map((d, i) => d || i === standing)
        else {
          down = down.map((d, i) => d && !lock.plates.includes(i))
          missed = resources.time.get().step
        }
      }
    }
    if (standing !== plates.on || down !== plates.down || missed !== plates.missed) resources.plates.set({ down, on: standing, missed })
    const enemies = queries.enemies.each().map((e) => queries.enemies.data.enemy.get(e))
    const open = resources.doors.get()
    const met = (lock: Lock, door: Pillar): boolean => {
      switch (lock.kind) {
        case "clear": return !enemies.some((e) => e.chamber === lock.chamber)
        case "captain": return !enemies.some((e) => e.chamber === lock.chamber && e.captain)
        case "key": return keys.some((k) => k.key === lock.key && k.state === "held") && distanceTo(me.x, me.y, door) <= TUNING.player.radius + LOCKS.reach
        case "plates": return lock.plates.every((p) => down[p] === true)
        case "time": return resources.run.get().world >= lock.seconds
      }
    }
    const next = room.doors.map((door, i) => open[i] === true || met(door.lock, door))
    for (const [i, door] of room.doors.entries()) {
      if (open[i] === true || next[i] !== true || door.lock.kind !== "key") continue
      const used = door.lock.key
      keys = keys.map((k): Key => (k.key === used && k.state === "held" ? { key: k.key, state: "used" } : k))
      changed = true
    }
    if (next.some((o, i) => o !== open[i])) resources.doors.set(next)
    if (changed) resources.keys.set(keys)
  }
)

/**
 * Stars for a clear, by time alone (world seconds against the room's `par`): three at par or under, two within twice
 * par, one for any clear. (One for no hit in the room was tried: a hit before a retry kept the third star out of reach
 * however fast the retry, and read as broken.)
 */
export const starsFor = (world: number, par: number): number => (world <= par ? 3 : world <= par * TWO_STARS ? 2 : 1)
/** Within this many times par, a clear earns two stars. */
export const TWO_STARS = 2

/**
 * The clock of the attempt runs in world seconds, so it only moves while you
 * do. A hit ends the attempt (remembering what hit you, for the page to name the rule); the room's goal (every
 * enemy down, or you on its exit) clears it, scores it, and keeps the room's best.
 */
export const OutcomeSystem = Game.System(
  "Slap/Outcome",
  {
    when: [Game.Condition.inState(Flow, "Playing")],
    queries: { players: PlayerRead, enemies: EnemyRead },
    resources: { run: Game.System.writeResource(Run), time: Game.System.readResource(Time), pace: Game.System.readResource(Pace) },
    nextMachines: { flow: Game.System.nextState(Flow) },
    events: { hits: Game.System.readEvent(PlayerHit) }
  },
  ({ queries, resources, nextMachines, events }) => {
    const run = resources.run.get()
    const time = resources.time.get()
    const room = roomOf(run.room)
    // oxlint-disable-next-line ritmo/no-float-timers -- a score in world time, scaled by the slow motion: no whole step to end on
    const world = run.world + time.dt * resources.pace.get().scale
    const hit = events.hits.all()[0]
    if (hit !== undefined) {
      resources.run.set({ ...run, deaths: run.deaths + 1, hits: run.hits + 1, world })
      nextMachines.flow.set({ _tag: "Dead", retryAt: Clock.deadline(time, Clock.durationOfSteps(STEP, TUNING.deadLockSteps)), by: hit.by })
      return
    }
    const player = queries.players.each()[0]
    const me = player === undefined ? undefined : queries.players.data.body.get(player)
    const goal = room.goal
    const done = goal.kind === "clear" ? queries.enemies.each().length === 0
      : me !== undefined && me.x >= goal.x && me.x <= goal.x + goal.w && me.y >= goal.y && me.y <= goal.y + goal.h
    if (!done) {
      resources.run.set({ ...run, world })
      return
    }
    const scored = world
    const result: RoomResult = { stars: starsFor(scored, room.par), world: scored }
    const was = run.best[run.room] ?? null
    const best = was === null ? result : { stars: Math.max(was.stars, result.stars), world: Math.min(was.world, result.world) }
    resources.run.set({ ...run, world, best: run.best.map((b, i) => (i === run.room ? best : b)) })
    nextMachines.flow.set(run.room + 1 >= ROOMS.length ? { _tag: "Won", ...result } : { _tag: "Cleared", ...result })
  }
)
