import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateTerrain, carveCircle, surfaceY, isSolid, findSpawn, makeRng, planetGeometry, columnAngle, WORLD_W, WORLD_H } from '../js/terrain.js';
import { stepProjectile, stepPlane, explode, settleTanks, checkFallout, damageAt, TANK_HALF_W, TANK_HALF_H, PLANE_SPEED, PLANE_ASCEND_SPEED, PLANE_CRUISE_ALT } from '../js/physics.js';
import { createGame, fire, update, selectWeapon, advanceTurn, forceSkip, chargePower, flipFacing, drainEvents, TANK_HP } from '../js/game.js';
import { WEAPONS, getWeapon, fireWeapon, launchDirection, tankUp } from '../js/weapons.js';
import { chooseShot } from '../js/ai.js';

// The tank hull bottom is a tilted line (radial angle at the tank); after settling
// it must sit flush on the terrain: not buried anywhere under the footprint and
// touching the ground at the support point.
function assertHullFlush(state, t) {
  const g = planetGeometry(state.width, state.height);
  const tan = Math.tan(columnAngle(t.x, g));
  let touches = false;
  const halfW = Math.round(TANK_HALF_W);
  for (let c = Math.max(0, Math.round(t.x) - halfW); c <= Math.min(state.width - 1, Math.round(t.x) + halfW); c++) {
    const hullY = t.y + (c - t.x) * tan;
    assert.ok(hullY <= state.heights[c] + 0.01, `column ${c}: hull buried (${hullY.toFixed(2)} > ${state.heights[c]})`);
    if (Math.abs(hullY - state.heights[c]) <= 0.01) touches = true;
  }
  assert.ok(touches, 'hull touches the ground at the support point');
}

test('planet geometry: 1/3-sphere arc spans the world, edges at the bottom corners', () => {
  const g = planetGeometry(WORLD_W, WORLD_H);
  assert.ok(Math.abs(g.arc - (2 * Math.PI) / 3) < 1e-12, 'arc is one third of a full circle');
  assert.ok(Math.abs(g.cx - WORLD_W / 2) < 1e-9);
  assert.ok(g.cy > WORLD_H, 'planet center is below the visible world');
  // the 120-degree arc spans the full world width
  assert.ok(Math.abs(2 * g.R * Math.sin(g.arc / 2) - WORLD_W) < 1e-9);
  // the arc endpoints (at +/- 60 degrees from the top) land exactly on the
  // bottom-left and bottom-right corners of the screen
  const edgeY = g.cy - g.R * Math.cos(g.arc / 2);
  assert.ok(Math.abs(edgeY - WORLD_H) < 1e-9, `edge y ${edgeY} == screen bottom ${WORLD_H}`);
  assert.ok(Math.abs(g.cx + g.R * Math.sin(g.arc / 2) - WORLD_W) < 1e-9, 'right endpoint at right edge');
  assert.ok(Math.abs(g.cx - g.R * Math.sin(g.arc / 2)) < 1e-9, 'left endpoint at left edge');
});

test('terrain follows the sphere arc: center high, edges curve down to the corners', () => {
  for (const seed of [1, 7, 42, 99]) {
    const h = generateTerrain(seed);
    const mid = surfaceY(h, WORLD_W / 2, WORLD_W);
    // mountains are big, so allow noise on top of the base curvature
    assert.ok(surfaceY(h, 0, WORLD_W) - mid > 40, `seed ${seed}: left edge lower than center`);
    assert.ok(surfaceY(h, WORLD_W - 1, WORLD_W) - mid > 40, `seed ${seed}: right edge lower than center`);
    // the base sphere edges sit at the bottom corners; terrain never goes below the screen
    for (const x of [0, 1, WORLD_W - 2, WORLD_W - 1]) assert.ok(h[x] <= WORLD_H, `seed ${seed}: column ${x} inside screen`);
  }
});

test('gravity pulls projectiles toward the planet center (radial, not straight down)', () => {
  const h = generateTerrain(3, WORLD_W, WORLD_H);
  // drop a projectile on the left side of the planet: it must be pulled right (toward center)
  const p = { x: 120, y: surfaceY(h, 120, WORLD_W) - 120, vx: 0, vy: 0, age: 0 };
  for (let i = 0; i < 30; i++) stepProjectile(p, h, WORLD_W, WORLD_H, 0, 1 / 60);
  assert.ok(p.vx > 1, `left-side projectile pulled toward center (vx=${p.vx.toFixed(2)} > 0)`);
  assert.ok(p.vy > 1, 'and downward');
  // at the very top of the planet, radial gravity is straight down
  const q = { x: WORLD_W / 2, y: surfaceY(h, WORLD_W / 2, WORLD_W) - 120, vx: 0, vy: 0, age: 0 };
  for (let i = 0; i < 30; i++) stepProjectile(q, h, WORLD_W, WORLD_H, 0, 1 / 60);
  assert.ok(Math.abs(q.vx) < 0.5, 'top-center projectile has no horizontal pull');
  assert.ok(q.vy > 1, 'top-center projectile falls straight down');
});

test('terrain generation is deterministic per seed', () => {
  const a = generateTerrain(42);
  const b = generateTerrain(42);
  const c = generateTerrain(43);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
  for (const h of a) {
    assert.ok(h >= 20 && h <= WORLD_H, `height ${h} in range`);
  }
});

test('carveCircle removes terrain inside radius and leaves outside intact', () => {
  const h = generateTerrain(7);
  const before = surfaceY(h, 480, WORLD_W);
  carveCircle(h, WORLD_W, 480, before - 5, 30);
  assert.ok(surfaceY(h, 480, WORLD_W) > before, 'center carved deeper');
  assert.equal(isSolid(h, WORLD_W, 480, surfaceY(h, 480, WORLD_W)), true);
  const far = surfaceY(h, 100, WORLD_W);
  assert.ok(Math.abs(far - h[100]) < 0.001 || far >= h[100], 'far column untouched or deeper only');
});

test('craters dig radially toward the planet center, even at the sloped edges', () => {
  const g = planetGeometry(WORLD_W, WORLD_H);
  for (const x of [120, 480, 840]) { // left slope, top, right slope
    const h = generateTerrain(7);
    const ix = x;
    const iy = surfaceY(h, x, WORLD_W) - 5;
    const phi = columnAngle(x, g);
    // ray radius of the surface point at this column, measured along the radial line
    const rBefore = (g.cy - h[x]) / Math.cos(phi);
    const phiBefore = Math.atan2(ix - g.cx, g.cy - h[x]);
    carveCircle(h, WORLD_W, ix, iy, 30);
    // after carving, the surface at the impact column sits on the same radial line,
    // exactly the crater depth (~r = 25..30px) closer to the center
    const rAfter = (g.cy - h[x]) / Math.cos(phi);
    const phiAfter = Math.atan2(ix - g.cx, g.cy - h[x]);
    // a screen-vertical dig would shift the angle by ~0.16 rad at the edges;
    // a radial dig keeps it nearly constant (heightmap column quantization only)
    assert.ok(Math.abs(phiAfter - phiBefore) < 0.05, `column ${x}: dig keeps the radial angle (${phiBefore.toFixed(3)} -> ${phiAfter.toFixed(3)})`);
    assert.ok(rBefore - rAfter > 20, `column ${x}: dug deep along the radial line (${(rBefore - rAfter).toFixed(1)}px, was ${rBefore.toFixed(1)}, now ${rAfter.toFixed(1)})`);
  }
});

test('findSpawn returns a point on the surface', () => {
  const h = generateTerrain(9);
  const rng = makeRng(9);
  const s = findSpawn(h, WORLD_W, WORLD_H, rng);
  assert.ok(s.x >= 0 && s.x < WORLD_W);
  assert.equal(s.y, h[Math.round(s.x)]);
});

test('projectile falls with gravity and hits terrain', () => {
  const h = generateTerrain(3, WORLD_W, WORLD_H);
  const p = { x: 480, y: 50, vx: 0, vy: 0, age: 0 };
  let hit = false;
  for (let i = 0; i < 600 && !hit; i++) {
    const res = stepProjectile(p, h, WORLD_W, WORLD_H, 0, 1 / 60);
    hit = res.hit;
  }
  assert.ok(hit, 'projectile eventually hits ground');
  assert.ok(p.y >= h[Math.round(p.x)] - 1, 'rests at surface');
});

test('explosion damage falls off with distance', () => {
  const state = createGame({ playerConfigs: [{ name: 'A' }, { name: 'B' }], seed: 5 });
  const near = damageAt(0, 30, 40);
  const far = damageAt(28, 30, 40);
  const none = damageAt(31, 30, 40);
  assert.ok(near > far && far > 0 && none === 0);
});

test('explosion kills a tank on top of it and carves terrain', () => {
  const state = createGame({ playerConfigs: [{ name: 'A' }, { name: 'B' }], seed: 11 });
  const victim = state.tanks[1];
  const before = surfaceY(state.heights, Math.round(victim.x), state.width);
  const events = explode(state, victim.x, victim.y - TANK_HALF_H, 40, 500);
  assert.ok(events.some((e) => e.type === 'kill'));
  assert.equal(victim.alive, false);
  assert.ok(surfaceY(state.heights, Math.round(victim.x), state.width) > before, 'terrain carved');
});

test('game starts with all players alive and phase aim', () => {
  const state = createGame({ playerConfigs: [{ name: 'A' }, { name: 'B' }, { name: 'C' }, { name: 'D' }], seed: 21 });
  assert.equal(state.players.length, 4);
  for (const p of state.players) assert.equal(p.alive, true);
  assert.equal(state.phase, 'aim');
  assert.equal(state.tanks.length, 4);
  for (const t of state.tanks) assert.equal(t.hp, TANK_HP);
});

test('firing shell switches to resolving and keeps infinite ammo', () => {
  const state = createGame({ playerConfigs: [{ name: 'A' }, { name: 'B' }], seed: 31 });
  const ammoBefore = state.tanks[0].ammo.shell;
  const ok = fire(state, { angle: 60, power: 70 });
  assert.ok(ok);
  assert.equal(state.phase, 'resolving');
  assert.equal(state.projectiles.length, 1);
  assert.equal(state.tanks[0].ammo.shell, ammoBefore);
});

test('limited ammo is consumed and blocks firing at zero', () => {
  const state = createGame({ playerConfigs: [{ name: 'A' }, { name: 'B' }], seed: 32 });
  const t = state.tanks[0];
  const resolveVolley = () => {
    for (let i = 0; i < 60 * 10 && state.phase === 'resolving'; i++) update(state, 1 / 60);
  };
  const skipOther = () => {
    if (state.current !== 0 && state.phase === 'aim') { selectWeapon(state, 'skip'); fire(state); }
  };
  selectWeapon(state, 'bunker');
  assert.equal(t.ammo.bunker, 2);
  fire(state);
  assert.equal(t.ammo.bunker, 1);
  resolveVolley();
  skipOther(); // back to player A
  selectWeapon(state, 'bunker');
  fire(state);
  assert.equal(t.ammo.bunker, 0);
  resolveVolley();
  skipOther();
  assert.equal(selectWeapon(state, 'bunker'), false, 'cannot select bunker with 0 ammo');
  assert.equal(t.ammo.bunker, 0);
});

test('a full volley resolves and the turn advances to the other player', () => {
  const state = createGame({ playerConfigs: [{ name: 'A' }, { name: 'B' }], seed: 33 });
  const first = state.current;
  fire(state, { angle: 45, power: 50 });
  for (let i = 0; i < 60 * 15 && state.phase === 'resolving'; i++) update(state, 1 / 60);
  assert.equal(state.phase, 'aim');
  assert.notEqual(state.current, first);
  assert.equal(state.tanks[state.current].shield, false);
});

test('a destroyed tank eliminates its player and the other wins', () => {
  const state = createGame({ playerConfigs: [{ name: 'A' }, { name: 'B' }], seed: 44 });
  const victim = state.tanks[1];
  victim.hp = 1;
  explode(state, victim.x, victim.y - TANK_HALF_H, 20, 500);
  // drive the state machine so the kill is resolved and the game ends
  for (let i = 0; i < 60 * 15 && state.phase !== 'gameover'; i++) update(state, 1 / 60);
  assert.equal(state.players[1].alive, false);
  assert.equal(victim.alive, false, 'no respawn after destruction');
  assert.equal(state.phase, 'gameover');
  assert.equal(state.winner, 0);
});

test('shield reduces incoming damage', () => {
  const state = createGame({ playerConfigs: [{ name: 'A' }, { name: 'B' }], seed: 55 });
  const t = state.tanks[1];
  t.shield = true;
  const hpBefore = t.hp;
  explode(state, t.x, t.y - TANK_HALF_H, 30, 60);
  const withShield = hpBefore - t.hp;
  t.hp = TANK_HP;
  t.shield = false;
  explode(state, t.x, t.y - TANK_HALF_H, 30, 60);
  const without = TANK_HP - t.hp;
  assert.ok(withShield < without, `shielded ${withShield} < unshielded ${without}`);
});

test('chooseShot returns a legal shot at the enemy', () => {
  const state = createGame({ playerConfigs: [{ name: 'A', isCPU: true }, { name: 'B', isCPU: true }], seed: 88 });
  const tank = state.tanks[0];
  const shot = chooseShot(state, tank, 1);
  assert.ok(shot.angle >= 5 && shot.angle <= 175);
  assert.ok(shot.power >= 10 && shot.power <= 100);
  assert.ok(WEAPONS.some((w) => w.id === shot.weaponId));
});

test('all weapons produce effects', () => {
  const state = createGame({ playerConfigs: [{ name: 'A' }, { name: 'B' }], seed: 99 });
  const tank = state.tanks[0];
  for (const w of WEAPONS) {
    const { effects } = fireWeapon(getWeapon(w.id), tank, 50, 60);
    assert.ok(effects.length > 0, `${w.id} produces effects`);
  }
});

test('settleTanks drops a floating tank onto the surface (never buried, never floating)', () => {
  const state = createGame({ playerConfigs: [{ name: 'A' }, { name: 'B' }], seed: 123 });
  const t = state.tanks[0];
  t.y = 100; // floating in the air
  settleTanks(state, 500);
  assertHullFlush(state, t);
  assert.ok(!isSolid(state.heights, state.width, t.x, t.y - 1), 'one pixel above the base is free space');
});

test('a tank whose ground is completely dug away falls through and loses the game', () => {
  const state = createGame({ playerConfigs: [{ name: 'A' }, { name: 'B' }], seed: 77 });
  const t = state.tanks[0];
  // obliterate all ground under (and around) the tank
  carveCircle(state.heights, state.width, t.x, t.y, 800, state.height);
  let fell = false;
  for (let i = 0; i < 60 * 10 && state.phase !== 'gameover'; i++) {
    update(state, 1 / 60);
    for (const e of drainEvents(state)) if (e.type === 'kill' && e.fell && e.tank === t) fell = true;
  }
  assert.ok(fell, 'tank fell out of the world when no ground was left');
  assert.equal(state.players[0].alive, false, 'player eliminated');
  assert.equal(state.tanks[0].alive, false, 'tank not respawned on top after falling through');
});

test('fallout destroys a tank that leaves the world', () => {
  const state = createGame({ playerConfigs: [{ name: 'A' }, { name: 'B' }], seed: 124 });
  const t = state.tanks[0];
  t.y = state.height + 100;
  const events = checkFallout(state);
  assert.ok(events.some((e) => e.type === 'kill' && e.fell));
  assert.equal(t.alive, false);
});

test('a ground-only explosion emits an explosion event (terrain redraw trigger)', () => {
  const state = createGame({ playerConfigs: [{ name: 'A' }, { name: 'B' }], seed: 33 });
  fire(state, { angle: 90, power: 30 }); // lob straight up, lands near shooter
  let sawExplosion = false;
  for (let i = 0; i < 60 * 15 && state.phase === 'resolving'; i++) {
    update(state, 1 / 60);
    for (const e of drainEvents(state)) if (e.type === 'explosion') sawExplosion = true;
  }
  assert.ok(sawExplosion, 'explosion event emitted even when no tank was hit');
});

test('chargePower ping-pongs between 5 and 100 while Space is held', () => {
  const CYCLE = 2200;
  assert.equal(chargePower(0, CYCLE), 5);
  assert.equal(chargePower(CYCLE, CYCLE), 100); // peak at one full cycle
  assert.equal(chargePower(2 * CYCLE, CYCLE), 5); // back to min after two cycles
  assert.equal(chargePower(3 * CYCLE, CYCLE), 100); // and it repeats
  const up = chargePower(CYCLE / 2, CYCLE);
  const down = chargePower(CYCLE + CYCLE / 2, CYCLE);
  assert.ok(up > 5 && up < 100 && down > 5 && down < 100, 'mid-charge is between min and max');
  assert.equal(up, down, 'symmetric ping-pong');
});

test('forceSkip ends the turn without consuming weapon ammo', () => {
  const state = createGame({ playerConfigs: [{ name: 'A' }, { name: 'B' }], seed: 402 });
  const t = state.tanks[0];
  const ammoBefore = { ...t.ammo };
  forceSkip(state);
  assert.equal(state.phase, 'aim');
  assert.equal(state.current, 1);
  assert.deepEqual(t.ammo, ammoBefore);
});

test('flipFacing mirrors the aim angle to the other side and back', () => {
  const state = createGame({ playerConfigs: [{ name: 'A' }, { name: 'B' }], seed: 501 });
  const t = state.tanks[0];
  state.aim.angle = 45;
  t.facing = 1;
  assert.equal(flipFacing(state), true);
  assert.equal(state.aim.angle, 135);
  assert.equal(t.facing, -1);
  assert.equal(flipFacing(state), true);
  assert.equal(state.aim.angle, 45);
  assert.equal(t.facing, 1);
  // not allowed while resolving
  fire(state, { angle: 45, power: 50 });
  assert.equal(flipFacing(state), false);
});

test('aim angles are planet-local: 90° fires radially outward, 0/180 along the surface', () => {
  const state = createGame({ playerConfigs: [{ name: 'A' }, { name: 'B' }], seed: 502 });
  const t = state.tanks[0];
  const g = state.planet;
  const up = tankUp(t, g);
  const dir90 = launchDirection(t, 90, g);
  assert.ok(dir90.x * up.x + dir90.y * up.y > 0.999, '90° = straight up (away from planet center)');
  const right = fireWeapon(getWeapon('shell'), t, 30, 80, g);
  const left = fireWeapon(getWeapon('shell'), t, 150, 80, g);
  assert.ok(right.effects[0].p.vx > 0, 'angle 30° shoots to the right');
  assert.ok(left.effects[0].p.vx < 0, 'angle 150° shoots to the left');
  // the launch speed magnitude is the same regardless of side
  assert.ok(Math.abs(Math.hypot(left.effects[0].p.vx, left.effects[0].p.vy) - Math.hypot(right.effects[0].p.vx, right.effects[0].p.vy)) < 1e-9, 'same speed both sides');
});

test('only the shell has infinite ammo', () => {
  const infinite = WEAPONS.filter((w) => w.ammo === Infinity).map((w) => w.id);
  assert.deepEqual(infinite, ['shell']);
  for (const w of WEAPONS) {
    if (w.id !== 'shell') assert.ok(Number.isFinite(w.ammo) && w.ammo > 0, `${w.id} is limited`);
  }
});

test('bigger weapons carve bigger craters on ground impact', () => {
  const craterWidth = (radius) => {
    const h = generateTerrain(7);
    const cy = surfaceY(h, 480, WORLD_W) - 5;
    const before = h.slice();
    explode({ heights: h, width: WORLD_W, tanks: [], events: [] }, 480, cy, radius, 0);
    let width = 0;
    for (let x = 0; x < WORLD_W; x++) if (h[x] !== before[x]) width++;
    return width;
  };
  const small = craterWidth(10);
  const big = craterWidth(22);
  assert.ok(big > small, `bunker-size crater (${big}) wider than pellet crater (${small})`);
});

test('a tank hit by an explosion always remains on the curved surface', () => {
  const state = createGame({ playerConfigs: [{ name: 'A' }, { name: 'B' }], seed: 321 });
  const victim = state.tanks[1];
  victim.hp = 100000; // survive the hit
  explode(state, victim.x, victim.y - TANK_HALF_H, 45, 100);
  for (let i = 0; i < 60 * 10 && state.phase !== 'gameover'; i++) update(state, 1 / 60);
  assert.ok(victim.alive);
  assertHullFlush(state, victim);
});

test('tanks spawn at least width/N apart (1/2 screen for 2p, 1/3 for 3p, 1/4 for 4p)', () => {
  for (const [n, frac] of [[2, 0.5], [3, 1 / 3], [4, 0.25]]) {
    for (const seed of [1, 2, 3, 4, 5, 6, 7]) {
      const state = createGame({
        seed,
        playerConfigs: Array.from({ length: n }, (_, i) => ({ name: `P${i}` })),
      });
      const minDist = state.width * frac;
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
          const d = Math.abs(state.tanks[i].x - state.tanks[j].x);
          assert.ok(d >= minDist - 1, `${n}p seed ${seed}: distance ${d} >= ${minDist.toFixed(1)}`);
        }
      }
    }
  }
});

test('4-player turn rotation cycles through all alive players', () => {
  const state = createGame({
    playerConfigs: [{ name: 'A' }, { name: 'B' }, { name: 'C' }, { name: 'D' }],
    seed: 200,
  });
  const order = [];
  for (let i = 0; i < 4; i++) {
    order.push(state.current);
    advanceTurn(state);
  }
  assert.deepEqual(order, [0, 1, 2, 3]);
});

test('napalm fires a plane, not a ballistic projectile', () => {
  const state = createGame({ playerConfigs: [{ name: 'A' }, { name: 'B' }], seed: 600 });
  const t = state.tanks[0];
  t.unlocked.push('napalm');
  t.ammo.napalm = 2;
  t.weapon = 'napalm';
  fire(state, { angle: 45, power: 50 });
  assert.equal(state.projectiles.length, 1);
  const p = state.projectiles[0];
  assert.equal(p.type, 'napalm_plane');
  assert.equal(p.phase, 'ascend');
  assert.equal(p.direction, 1); // angle 45 <= 90 -> right
});

test('napalm plane direction follows aim angle (left/right)', () => {
  const state = createGame({ playerConfigs: [{ name: 'A' }, { name: 'B' }], seed: 601 });
  const t = state.tanks[0];
  const right = fireWeapon(getWeapon('napalm'), t, 45, 50, state.planet, state.heights, state.width);
  assert.equal(right.effects[0].p.direction, 1);
  const left = fireWeapon(getWeapon('napalm'), t, 135, 50, state.planet, state.heights, state.width);
  assert.equal(left.effects[0].p.direction, -1);
});

test('napalm plane power defines flight distance', () => {
  const state = createGame({ playerConfigs: [{ name: 'A' }, { name: 'B' }], seed: 602 });
  const t = state.tanks[0];
  const low = fireWeapon(getWeapon('napalm'), t, 90, 25, state.planet, state.heights, state.width);
  const high = fireWeapon(getWeapon('napalm'), t, 90, 100, state.planet, state.heights, state.width);
  assert.ok(low.effects[0].p.targetDist < high.effects[0].p.targetDist);
  assert.ok(Math.abs(high.effects[0].p.targetDist - state.width) < 1e-9, 'power 100 = full world width');
});

test('plane ascends radially to cruise altitude above all terrain', () => {
  const g = planetGeometry(WORLD_W, WORLD_H);
  const cruiseR = g.R + PLANE_CRUISE_ALT;
  // Start at the surface at the top of the planet
  const p = {
    x: g.cx, y: g.topY,
    vx: 0, vy: 0, age: 0,
    phase: 'ascend', direction: 1,
    targetDist: 100, flownDist: 0,
  };
  // Step until cruise phase
  for (let i = 0; i < 600 && p.phase === 'ascend'; i++) stepPlane(p, WORLD_W, WORLD_H, 1 / 60);
  assert.equal(p.phase, 'cruise');
  const dist = Math.hypot(p.x - g.cx, p.y - g.cy);
  assert.ok(Math.abs(dist - cruiseR) < 1, `at cruise radius (got ${dist.toFixed(1)}, want ${cruiseR.toFixed(1)})`);
  // Cruise altitude clears the highest possible mountain (amp = height * 0.31)
  const maxMountainR = g.R + WORLD_H * 0.31;
  assert.ok(cruiseR > maxMountainR, 'cruise altitude clears max mountain height');
});

test('plane cruises at constant altitude relative to planet center', () => {
  const g = planetGeometry(WORLD_W, WORLD_H);
  const cruiseR = g.R + PLANE_CRUISE_ALT;
  const p = {
    x: g.cx, y: g.cy - cruiseR,
    vx: PLANE_SPEED, vy: 0, age: 0,
    phase: 'cruise', direction: 1,
    targetDist: 500, flownDist: 0,
  };
  for (let i = 0; i < 120; i++) {
    stepPlane(p, WORLD_W, WORLD_H, 1 / 60);
    const dist = Math.hypot(p.x - g.cx, p.y - g.cy);
    assert.ok(Math.abs(dist - cruiseR) < 0.5, `step ${i}: altitude constant (got ${dist.toFixed(2)})`);
  }
});

test('plane is not affected by wind', () => {
  const g = planetGeometry(WORLD_W, WORLD_H);
  const cruiseR = g.R + PLANE_CRUISE_ALT;
  // stepPlane takes no wind parameter — verify the signature has no wind influence
  const p = {
    x: g.cx, y: g.cy - cruiseR,
    vx: PLANE_SPEED, vy: 0, age: 0,
    phase: 'cruise', direction: 1,
    targetDist: 200, flownDist: 0,
  };
  stepPlane(p, WORLD_W, WORLD_H, 1 / 60);
  // After one step, speed should still be PLANE_SPEED (no wind added)
  const speed = Math.hypot(p.vx, p.vy);
  assert.ok(Math.abs(speed - PLANE_SPEED) < 1e-6, `speed unchanged (got ${speed})`);
});

test('plane arrives after flying targetDist and releases payload', () => {
  const state = createGame({ playerConfigs: [{ name: 'A' }, { name: 'B' }], seed: 603 });
  const t = state.tanks[0];
  t.unlocked.push('napalm');
  t.ammo.napalm = 2;
  t.weapon = 'napalm';
  fire(state, { angle: 90, power: 30 });
  assert.equal(state.phase, 'resolving');
  // Run the simulation until the plane releases its payload
  let sawRelease = false;
  let sawNapalmPayload = false;
  for (let i = 0; i < 60 * 30 && state.phase === 'resolving'; i++) {
    update(state, 1 / 60);
    const events = drainEvents(state);
    if (events.some((e) => e.type === 'napalm_release')) sawRelease = true;
    if (state.projectiles.some((p) => p.type === 'napalm')) sawNapalmPayload = true;
  }
  assert.ok(sawRelease, 'plane released its payload');
  assert.ok(sawNapalmPayload, 'napalm payload was spawned');
});

test('napalm payload is highly affected by wind (windFactor > 1)', () => {
  const state = createGame({ playerConfigs: [{ name: 'A' }, { name: 'B' }], seed: 604 });
  const t = state.tanks[0];
  t.unlocked.push('napalm');
  t.ammo.napalm = 2;
  t.weapon = 'napalm';
  fire(state, { angle: 90, power: 30 });
  // Run until payload is released
  for (let i = 0; i < 60 * 30; i++) {
    update(state, 1 / 60);
    drainEvents(state);
    const payload = state.projectiles.find((p) => p.type === 'napalm');
    if (payload) {
      assert.ok(payload.windFactor > 1, `windFactor ${payload.windFactor} > 1`);
      return;
    }
  }
  assert.fail('payload was never released');
});

test('napalm impact spreads fires over ~3x tank width', () => {
  const state = createGame({ playerConfigs: [{ name: 'A' }, { name: 'B' }], seed: 605 });
  const tankWidth = TANK_HALF_W * 2;
  const expectedWidth = tankWidth * 3;
  // Directly simulate a napalm payload impact
  const p = {
    x: state.width / 2, y: 100,
    vx: 0, vy: 0, age: 0,
    weapon: 'napalm', owner: 0, type: 'napalm',
    radius: 18, maxDamage: 12, napalm: 7,
    flightSpeed: null, flightDistance: 0, parked: false,
  };
  state.projectiles.push(p);
  state.phase = 'resolving';
  // Run until impact
  for (let i = 0; i < 60 * 10 && state.projectiles.length > 0; i++) {
    update(state, 1 / 60);
    drainEvents(state);
  }
  assert.ok(state.fires.length > 0, 'fires were created');
  const xs = state.fires.map((f) => f.x);
  const spread = Math.max(...xs) - Math.min(...xs);
  // Allow some tolerance for jitter and edge clamping
  assert.ok(spread >= expectedWidth * 0.5, `fire spread ${spread.toFixed(1)} >= ${(expectedWidth * 0.5).toFixed(1)}`);
  assert.ok(spread <= expectedWidth * 1.5, `fire spread ${spread.toFixed(1)} <= ${(expectedWidth * 1.5).toFixed(1)}`);
});

