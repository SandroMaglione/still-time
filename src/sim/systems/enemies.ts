/**
 * The enemies, in world time (slowed with the world):
 * - shooters reload, sidestep an ally in their line of fire, creep toward
 *   where they last saw you, and fire only with sight and a clear line;
 * - the melee family (brute, shield-bearer) chases you round its allies,
 *   winds up (tracking, then committed), swings a wedge, and recovers;
 * - runners flee while they can see you, toward the way out that keeps
 *   them furthest from you;
 * - every enemy is solid: overlaps are pushed apart.
 * Closed doors are walls to all of them.
 */
import { Ops } from "@typeonce/ritmo"

import { angleDiff, canSee, clearLine, distanceTo, segmentDistance, settle, turnToward } from "../geometry.ts"
import { Body, Bomb, Doors, Flow, Game, Pace, PlayerHit, RoomScope, Run, Shot, Time, Wear } from "../schema.ts"
import { BOMB, CROWD, GIVE, MELEE, RUNNER, STALKER, SHOOTER_MOVE, SHOOTERS, SHOTS, TUNING, isMelee, isShooter, radiusOf } from "../tuning.ts"
import { MeleeQuery, MeleeRead, PlayerRead, RunnerQuery, RunnerRead, ShooterQuery, ShooterRead, StalkerQuery, StalkerRead, roomOf, sightWalls, wallsOf } from "./queries.ts"

const playing = [Game.Condition.inState(Flow, "Playing")] as const

/** Seconds of world time this step: real seconds times the world speed. */
const worldDt = (time: { readonly dt: number }, pace: { readonly scale: number }): number => time.dt * pace.scale

const fightResources = {
  time: Game.System.readResource(Time),
  pace: Game.System.readResource(Pace),
  run: Game.System.readResource(Run),
  doors: Game.System.readResource(Doors),
  wear: Game.System.readResource(Wear)
} as const

export const ShootersSystem = Game.System(
  "Slap/Shooters",
  {
    when: playing,
    queries: { players: PlayerRead, shooters: ShooterQuery, melee: MeleeRead, runners: RunnerRead, stalkers: StalkerRead },
    resources: fightResources,
    commands: Game.System.commands(Game.System.spawns(Body, Shot, Bomb))
  },
  ({ queries, resources, commands }) => {
    const player = queries.players.each()[0]
    if (player === undefined) return
    const me = queries.players.data.body.get(player)
    // Your walk (real m/s) and the world's speed: a grenadier leads you by them.
    const vel = queries.players.data.player.get(player)
    const pace = resources.pace.get().scale
    const room = roomOf(resources.run.get().room)
    const walls = wallsOf(room, resources.doors.get(), resources.wear.get())
    const eye = sightWalls(walls)
    const dt = worldDt(resources.time.get(), resources.pace.get())
    // Everyone's place at the start of the step, to keep lines of fire clear of allies.
    const shooters = queries.shooters.data, melee = queries.melee.data, runners = queries.runners.data, stalkers = queries.stalkers.data
    const allies = [
      ...queries.shooters.each().map((e) => ({ id: e.id, at: shooters.body.get(e), radius: radiusOf(shooters.enemy.get(e).kind) })),
      ...queries.melee.each().map((e) => ({ id: e.id, at: melee.body.get(e), radius: radiusOf(melee.enemy.get(e).kind) })),
      ...queries.runners.each().map((e) => ({ id: e.id, at: runners.body.get(e), radius: RUNNER.radius })),
      ...queries.stalkers.each().map((e) => ({ id: e.id, at: stalkers.body.get(e), radius: STALKER.radius }))
    ]
    const data = shooters
    for (const entity of queries.shooters.each()) {
      const kind = data.enemy.get(entity).kind
      // A quiet shooter never aims, moves or fires: a target, not a threat.
      if (!isShooter(kind) || data.enemy.get(entity).quiet) continue
      const spec = SHOOTERS[kind]
      // A bomb is lobbed over allies (whoever its blast takes); every other shot keeps its line clear of them.
      const fires = spec.shot
      const shot = fires === "bomb" ? null : SHOTS[fires]
      const at = data.body.get(entity)
      const post = data.post.get(entity)
      // Still walking in: straight to its post, nothing else (its reload waits).
      if (post.arriving) {
        const dx = post.hx - at.x, dy = post.hy - at.y, d = Ops.hypot(dx, dy), step = SHOOTER_MOVE.enter * dt
        if (d <= step) { data.body.set(entity, { x: post.hx, y: post.hy }); data.post.set(entity, { ...post, arriving: false }) }
        else data.body.set(entity, { x: at.x + (dx / d) * step, y: at.y + (dy / d) * step })
        continue
      }
      const sees = canSee(at.x, at.y, me.x, me.y, spec.sight, eye)
      const reload = data.reload.get(entity)
      // A scoped shooter's aim stops following you for the last `lock` of its charge.
      // (A blind shooter does not aim: its ring turns by itself, see below.)
      const aim = spec.blind || (spec.scoped && reload.left <= spec.lock) ? reload.aim : Ops.atan2(me.y - at.y, me.x - at.x)
      // Would any of its shots (each knife of a fan) pass through an ally first?
      const reach = Ops.hypot(me.x - at.x, me.y - at.y)
      // (A blind shooter sprays: it never minds an ally in the way.)
      const blocked = !spec.blind && sees && shot !== null && spec.spread.some((offset) => {
        const ex = at.x + Ops.cos(aim + offset) * reach, ey = at.y + Ops.sin(aim + offset) * reach
        return allies.some((a) => a.id !== entity.id && segmentDistance(a.at.x, a.at.y, at.x, at.y, ex, ey) < a.radius + shot.radius + SHOOTER_MOVE.allyGap)
      })
      const seen = sees ? { x: me.x, y: me.y } : post.seen
      // Footwork: sidestep a blocked line, creep toward where it last saw you, on a leash from its post.
      let strafe = post.strafe
      let to = at
      const stepLen = SHOOTER_MOVE.speed * dt
      if (blocked) {
        const side = aim + (Math.PI / 2) * strafe
        to = settle(at.x + Ops.cos(side) * stepLen, at.y + Ops.sin(side) * stepLen, spec.radius, room.w, room.h, walls)
      } else if (spec.creeps && !sees && seen !== null && Ops.hypot(seen.x - at.x, seen.y - at.y) > 1) {
        const d = Ops.hypot(seen.x - at.x, seen.y - at.y)
        to = settle(at.x + ((seen.x - at.x) / d) * stepLen, at.y + ((seen.y - at.y) / d) * stepLen, spec.radius, room.w, room.h, walls)
      }
      if (Ops.hypot(to.x - post.hx, to.y - post.hy) > SHOOTER_MOVE.leash) {
        to = at
        if (blocked) strafe = strafe === 1 ? -1 : 1
      } else if (blocked && Ops.hypot(to.x - at.x, to.y - at.y) < stepLen * 0.3) strafe = strafe === 1 ? -1 : 1
      if (to !== at) data.body.set(entity, to)
      data.post.set(entity, { hx: post.hx, hy: post.hy, seen, strafe, arriving: false })
      // Reload runs always; a shot needs sight and a clear line, and a short reaction after you step out of cover.
      // A scoped shooter charges only while it sees you with a clear line (an ally in the way holds it): losing sight of you starts it over.
      // A blind shooter fires on its clock alone, and a real-time clock does not stop with the world.
      // oxlint-disable-next-line ritmo/no-float-timers -- world time, scaled by the slow motion: no whole step to end on
      const counted = reload.left - (spec.clock === "real" ? resources.time.get().dt : dt)
      const left = spec.blind || (sees && !blocked) ? counted
        : spec.scoped ? (sees ? reload.left : spec.period)
        : Math.max(TUNING.reaction, counted)
      if (left > 0) {
        data.reload.set(entity, { left, aim })
        continue
      }
      // A blind shooter's ring turns half a step each burst: bursts you wait through fill each other's gaps.
      const gap = spec.spread.length > 1 ? (Math.PI * 2) / spec.spread.length / 2 : 0
      data.reload.set(entity, { left: left + spec.period, aim: spec.blind ? aim + gap : aim })
      if (fires === "bomb" || shot === null) {
        // Where you will be when it goes off: your heading, walked on through its flight and half its fuse (in world
        // time, which runs as you walk: any walk covers about your top speed per world second), `BOMB.lead` at most;
        // standing still, at your feet. Within the room, and as far as it can see.
        const walk = vel === undefined ? { x: 0, y: 0 } : { x: vel.vx / Math.max(pace, 0.05), y: vel.vy / Math.max(pace, 0.05) }
        const ahead = Math.min(BOMB.lead, Ops.hypot(walk.x, walk.y) * (reach / BOMB.speed + BOMB.fuse / 2))
        const heading = Ops.hypot(walk.x, walk.y) > 0.01 ? Ops.atan2(walk.y, walk.x) : 0
        const mark = { x: me.x + Ops.cos(heading) * ahead, y: me.y + Ops.sin(heading) * ahead }
        const tx = Math.max(0.5, Math.min(room.w - 0.5, mark.x)), ty = Math.max(0.5, Math.min(room.h - 0.5, mark.y))
        const d = Math.min(Ops.hypot(tx - to.x, ty - to.y), spec.sight), throwAt = Ops.atan2(ty - to.y, tx - to.x)
        commands.spawnIn(RoomScope, Game.Command.spawn([Body, { x: to.x, y: to.y }], [Bomb, { _tag: "flying", tx: to.x + Ops.cos(throwAt) * d, ty: to.y + Ops.sin(throwAt) * d }]))
        continue
      }
      for (const offset of spec.spread) {
        const a = aim + offset
        const ux = Ops.cos(a), uy = Ops.sin(a)
        const start = spec.radius + shot.radius + 0.05
        commands.spawnIn(RoomScope, Game.Command.spawn([Body, { x: to.x + ux * start, y: to.y + uy * start }], [Shot, { kind: fires, vx: ux * shot.speed, vy: uy * shot.speed }]))
      }
    }
  }
)

export const MeleeSystem = Game.System(
  "Slap/Blades",
  {
    when: playing,
    queries: { players: PlayerRead, shooters: ShooterRead, melee: MeleeQuery, runners: RunnerRead, stalkers: StalkerRead },
    resources: fightResources,
    events: { hit: Game.System.writeEvent(PlayerHit) }
  },
  ({ queries, resources, events }) => {
    const player = queries.players.each()[0]
    if (player === undefined) return
    const me = queries.players.data.body.get(player)
    const room = roomOf(resources.run.get().room)
    const walls = wallsOf(room, resources.doors.get(), resources.wear.get())
    const dt = worldDt(resources.time.get(), resources.pace.get())
    const r = TUNING.player.radius
    const shooters = queries.shooters.data, melee = queries.melee.data, runners = queries.runners.data, stalkers = queries.stalkers.data
    const allies = [
      ...queries.shooters.each().map((e) => ({ id: e.id, at: shooters.body.get(e), radius: radiusOf(shooters.enemy.get(e).kind) })),
      ...queries.melee.each().map((e) => ({ id: e.id, at: melee.body.get(e), radius: radiusOf(melee.enemy.get(e).kind) })),
      ...queries.runners.each().map((e) => ({ id: e.id, at: runners.body.get(e), radius: RUNNER.radius })),
      ...queries.stalkers.each().map((e) => ({ id: e.id, at: stalkers.body.get(e), radius: STALKER.radius }))
    ]
    const data = melee
    for (const entity of queries.melee.each()) {
      const kind = data.enemy.get(entity).kind
      if (!isMelee(kind)) continue
      const spec = MELEE[kind]
      const at = data.body.get(entity)
      const { facing, pace } = data.melee.get(entity)
      const blade = data.blade.get(entity)
      const toYou = Ops.atan2(me.y - at.y, me.x - at.x)
      const dist = Ops.hypot(me.x - at.x, me.y - at.y)
      const sees = canSee(at.x, at.y, me.x, me.y, TUNING.sight, walls)
      switch (blade._tag) {
        case "idle":
        case "chase": {
          if (blade._tag === "idle" && !sees) break
          if (sees && dist <= spec.trigger) {
            if (blade._tag === "idle") data.blade.transition(entity, { from: "idle", to: "windup", data: { left: spec.windup } })
            else data.blade.transition(entity, { from: "chase", to: "windup", data: { left: spec.windup } })
            break
          }
          const target = sees ? { x: me.x, y: me.y } : blade._tag === "chase" ? { x: blade.x, y: blade.y } : at
          // Face you at a limited rate; walk toward you, keeping room from allies and steering round any in the way.
          const want = Ops.atan2(target.y - at.y, target.x - at.x)
          const ux = Ops.cos(want), uy = Ops.sin(want)
          let mx = ux, my = uy
          for (const a of allies) {
            if (a.id === entity.id) continue
            const ox = at.x - a.at.x, oy = at.y - a.at.y
            const od = Ops.hypot(ox, oy)
            if (od === 0) { mx += Ops.cos(facing + Math.PI / 2); my += Ops.sin(facing + Math.PI / 2); continue }
            const space = spec.radius + a.radius + CROWD.space
            if (od < space) { mx += (ox / od) * ((space - od) / space) * CROWD.push; my += (oy / od) * ((space - od) / space) * CROWD.push }
            // An ally ahead on the path: step to whichever side it is not on.
            const ahead = -(ox * ux + oy * uy)
            const lateral = -(ox * -uy + oy * ux)
            if (ahead > 0 && ahead < CROWD.look && Math.abs(lateral) < spec.radius + a.radius + 0.3) {
              const k = CROWD.round * (1 - ahead / CROWD.look) * (lateral > 0 ? -1 : 1)
              mx += -uy * k; my += ux * k
            }
          }
          const ml = Ops.hypot(mx, my) || 1
          const step = Ops.hypot(target.x - at.x, target.y - at.y) > 0.3 ? spec.speed * pace * dt : 0
          data.body.set(entity, settle(at.x + (mx / ml) * step, at.y + (my / ml) * step, spec.radius, room.w, room.h, walls))
          data.melee.set(entity, { facing: turnToward(facing, want, spec.turn * dt), pace })
          if (blade._tag === "idle") data.blade.transition(entity, { from: "idle", to: "chase", data: target })
          else data.blade.update(entity, { state: "chase", data: () => target })
          break
        }
        case "windup": {
          // Tracks you and steps in until the last `lock` seconds, then commits to its facing.
          const tracking = blade.left > spec.lock
          if (tracking) {
            data.melee.set(entity, { facing: turnToward(facing, toYou, spec.turn * dt), pace })
            if (dist > spec.close) {
              const step = Math.min(dist - spec.close, spec.speed * spec.step * dt)
              data.body.set(entity, settle(at.x + Ops.cos(toYou) * step, at.y + Ops.sin(toYou) * step, spec.radius, room.w, room.h, walls))
            }
          }
          // oxlint-disable-next-line ritmo/no-float-timers -- world time, scaled by the slow motion
          const left = blade.left - dt
          if (left > 0) data.blade.update(entity, { state: "windup", data: () => ({ left }) })
          else {
            data.blade.transition(entity, { from: "windup", to: "swing", data: { left: spec.swing } })
            // The strike lands the step it starts: a rush that would reach your cut this step meets the blade first.
            if (dist <= spec.reach + r && Math.abs(angleDiff(toYou, facing)) <= spec.arc) events.hit.emit({ by: "swing" })
          }
          break
        }
        case "swing": {
          if (dist <= spec.reach + r && Math.abs(angleDiff(toYou, facing)) <= spec.arc) events.hit.emit({ by: "swing" })
          // oxlint-disable-next-line ritmo/no-float-timers -- world time, scaled by the slow motion
          const left = blade.left - dt
          if (left > 0) data.blade.update(entity, { state: "swing", data: () => ({ left }) })
          else data.blade.transition(entity, { from: "swing", to: "recover", data: { left: spec.recover } })
          break
        }
        case "recover": {
          // oxlint-disable-next-line ritmo/no-float-timers -- world time, scaled by the slow motion
          const left = blade.left - dt
          if (left > 0) data.blade.update(entity, { state: "recover", data: () => ({ left }) })
          else data.blade.transition(entity, { from: "recover", to: "chase", data: { x: me.x, y: me.y } })
          break
        }
      }
    }
  }
)

/**
 * Runners: while one sees you it weighs `RUNNER.ways` directions, each by where a run that way lands
 * (`RUNNER.look` ahead, and `RUNNER.plan` further, to see a dead end coming): far from you, out in the open
 * (walls and corners cost it), and best of all out of your sight, behind cover. It will not run past close to
 * you, and it breaks to one side of straight-away, a side that changes every few world seconds, so it zig-zags
 * instead of backing into a corner. Out of sight it stands still: you sneak up round the cover.
 */
export const RunnersSystem = Game.System(
  "Slap/Runners",
  {
    when: playing,
    queries: { players: PlayerRead, runners: RunnerQuery },
    resources: fightResources
  },
  ({ queries, resources }) => {
    const player = queries.players.each()[0]
    if (player === undefined) return
    const me = queries.players.data.body.get(player)
    const room = roomOf(resources.run.get().room)
    const walls = wallsOf(room, resources.doors.get(), resources.wear.get())
    const step = RUNNER.speed * worldDt(resources.time.get(), resources.pace.get())
    const world = resources.run.get().world
    /** How much open floor round a point: its distance to the nearest wall or cover, up to `RUNNER.open`. */
    const open = (x: number, y: number): number =>
      Math.min(RUNNER.open, x, room.w - x, y, room.h - y, ...walls.map((p) => distanceTo(x, y, p)))
    const { data } = queries.runners
    for (const entity of queries.runners.each()) {
      const at = data.body.get(entity)
      if (!canSee(at.x, at.y, me.x, me.y, TUNING.sight, walls)) continue
      const away = Ops.atan2(at.y - me.y, at.x - me.x)
      const side = Ops.sin(world * RUNNER.sway + entity.id) >= 0 ? 1 : -1
      let best = away, score = -Infinity
      for (let i = 0; i < RUNNER.ways; i++) {
        const a = away + (i / RUNNER.ways) * Math.PI * 2
        const land = settle(at.x + Ops.cos(a) * RUNNER.look, at.y + Ops.sin(a) * RUNNER.look, RUNNER.radius, room.w, room.h, walls)
        const far = settle(at.x + Ops.cos(a) * RUNNER.plan, at.y + Ops.sin(a) * RUNNER.plan, RUNNER.radius, room.w, room.h, walls)
        // (A way it cannot take now, into a wall's face, is no way out, however open it looks beyond.)
        const free = Ops.hypot(land.x - at.x, land.y - at.y) / RUNNER.look
        const s = Ops.hypot(land.x - me.x, land.y - me.y)
          + 0.5 * Ops.hypot(far.x - at.x, far.y - at.y)
          - (free < 0.6 ? RUNNER.hide * 2 : 0)
          + open(far.x, far.y)
          + (canSee(far.x, far.y, me.x, me.y, TUNING.sight, walls) ? 0 : RUNNER.hide)
          + (segmentDistance(me.x, me.y, at.x, at.y, far.x, far.y) < RUNNER.past ? -RUNNER.hide : 0)
          + 0.6 * side * Ops.sin(angleDiff(a, away))
        if (s > score) { score = s; best = a }
      }
      data.body.set(entity, settle(at.x + Ops.cos(best) * step, at.y + Ops.sin(best) * step, RUNNER.radius, room.w, room.h, walls))
    }
  }
)

/**
 * Stalkers: each creeps straight at you in real time, as fast as you are
 * still (frozen you, full speed; a full push, none), sliding along walls.
 * While you are still enough, it strikes when you are within its reach.
 */
export const StalkersSystem = Game.System(
  "Slap/Stalkers",
  {
    when: playing,
    queries: { players: PlayerRead, stalkers: StalkerQuery },
    resources: fightResources,
    events: { hit: Game.System.writeEvent(PlayerHit) }
  },
  ({ queries, resources, events }) => {
    const player = queries.players.each()[0]
    if (player === undefined) return
    const me = queries.players.data.body.get(player)
    const room = roomOf(resources.run.get().room)
    const walls = wallsOf(room, resources.doors.get(), resources.wear.get())
    const still = 1 - Math.max(0, Math.min(1, (resources.pace.get().scale - TUNING.slow) / (1 - TUNING.slow)))
    const step = STALKER.speed * still * resources.time.get().dt
    const { data } = queries.stalkers
    for (const entity of queries.stalkers.each()) {
      const at = data.body.get(entity)
      const d = Ops.hypot(me.x - at.x, me.y - at.y)
      if (still >= STALKER.wakes && d <= STALKER.reach) { events.hit.emit({ by: "touch" }); continue }
      if (step === 0 || d === 0) continue
      const move = Math.min(step, d - TUNING.player.radius - STALKER.radius)
      // Round cover, not into it: of `STALKER.ways` directions, the one whose landing `STALKER.look` ahead is nearest
      // you, a clear line from there to you counting for much (so a crate between you sends it round its edge).
      const toYou = Ops.atan2(me.y - at.y, me.x - at.x)
      let best = toYou, score = Infinity
      for (let i = 0; i < STALKER.ways; i++) {
        const a = toYou + (i % 2 === 0 ? 1 : -1) * Math.ceil(i / 2) * (Math.PI * 2 / STALKER.ways)
        // (Walked there in short steps, so it cannot tunnel through a crate to its far side.)
        let land = at
        for (let k = 0; k < 5; k++) land = settle(land.x + Ops.cos(a) * STALKER.look / 5, land.y + Ops.sin(a) * STALKER.look / 5, STALKER.radius, room.w, room.h, walls)
        const s = Ops.hypot(me.x - land.x, me.y - land.y) - (clearLine(land.x, land.y, me.x, me.y, walls) ? STALKER.look * 2 : 0)
        if (s < score - 1e-6) { score = s; best = a }
      }
      data.body.set(entity, settle(at.x + Ops.cos(best) * move, at.y + Ops.sin(best) * move, STALKER.radius, room.w, room.h, walls))
    }
  }
)

/** Solid bodies: overlapping enemies are pushed apart (each kind gives way by its share), then out of walls. */
export const CrowdSystem = Game.System(
  "Slap/Crowd",
  {
    when: playing,
    queries: { shooters: ShooterQuery, melee: MeleeQuery, runners: RunnerQuery, stalkers: StalkerQuery },
    resources: { run: Game.System.readResource(Run), doors: Game.System.readResource(Doors), wear: Game.System.readResource(Wear) }
  },
  ({ queries, resources }) => {
    const room = roomOf(resources.run.get().room)
    const walls = wallsOf(room, resources.doors.get(), resources.wear.get())
    // Each body's place, read and written through its own query (each query's slots take only its own entities).
    const shooters = queries.shooters.data, melee = queries.melee.data, runners = queries.runners.data, stalkers = queries.stalkers.data
    type Place = { readonly x: number; readonly y: number }
    const bodies = [
      ...queries.shooters.each().map((e) => ({ get: () => shooters.body.get(e), set: (to: Place) => shooters.body.set(e, to), radius: radiusOf(shooters.enemy.get(e).kind), give: GIVE[shooters.enemy.get(e).kind] })),
      ...queries.melee.each().map((e) => ({ get: () => melee.body.get(e), set: (to: Place) => melee.body.set(e, to), radius: radiusOf(melee.enemy.get(e).kind), give: GIVE[melee.enemy.get(e).kind] })),
      ...queries.runners.each().map((e) => ({ get: () => runners.body.get(e), set: (to: Place) => runners.body.set(e, to), radius: RUNNER.radius, give: GIVE.runner })),
      ...queries.stalkers.each().map((e) => ({ get: () => stalkers.body.get(e), set: (to: Place) => stalkers.body.set(e, to), radius: STALKER.radius, give: GIVE.stalker }))
    ]
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < bodies.length; i++) {
        for (let j = i + 1; j < bodies.length; j++) {
          const a = bodies[i], b = bodies[j]
          if (a === undefined || b === undefined) continue
          const pa = a.get(), pb = b.get()
          const d = Ops.hypot(pb.x - pa.x, pb.y - pa.y)
          const overlap = a.radius + b.radius - d
          if (overlap <= 0) continue
          const nx = d === 0 ? 1 : (pb.x - pa.x) / d, ny = d === 0 ? 0 : (pb.y - pa.y) / d
          const share = a.give / (a.give + b.give)
          a.set(settle(pa.x - nx * overlap * share, pa.y - ny * overlap * share, a.radius, room.w, room.h, walls))
          b.set(settle(pb.x + nx * overlap * (1 - share), pb.y + ny * overlap * (1 - share), b.radius, room.w, room.h, walls))
        }
      }
    }
  }
)
