// Canvas renderer for the planet world. Visual only — all rules live in game.js.
import { surfaceY, planetGeometry, makeRng, columnAngle, WORLD_W, WORLD_H } from './terrain.js';
import { TANK_HALF_H, BARREL_MOUNT_OFFSET } from './physics.js';
import { launchDirection, tankUp } from './weapons.js';
import { makeTankSprite, makeBarrelSprite, STRATA, strataBand, SPRITES, isReady, getUpgradeSprite } from './sprites.js';
import { upgradeSizePx, getValidPlacementXs } from './upgrades.js';

export function createRenderer(canvas) {
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;

  const tankSprites = new Map();
  const barrelSprites = new Map();
  const rng = makeRng(1234);
  const clouds = Array.from({ length: 7 }, () => ({
    x: rng() * (WORLD_W + 240),
    y: 36 + rng() * Math.min(220, WORLD_H * 0.38),
    speed: 2.5 + rng() * 4.5,
    scale: 0.55 + rng() * 0.85,
    alpha: 0.5 + rng() * 0.35,
  }));
  const cloudBlocks = [
    [-36, 3, 72, 9, '#b7d2e2'],
    [-29, -3, 20, 13, '#c9dde9'],
    [-15, -11, 26, 19, '#d7e7ef'],
    [5, -8, 23, 17, '#c9dde9'],
    [22, 0, 16, 11, '#b7d2e2'],
    [-32, 0, 64, 8, '#edf6fa'],
    [-25, -5, 18, 11, '#f7fbfd'],
    [-12, -13, 21, 17, '#ffffff'],
    [5, -9, 19, 15, '#f7fbfd'],
    [19, -1, 15, 9, '#edf6fa'],
    [-9, -12, 13, 4, '#ffffff'],
  ];

  let terrainCanvas = document.createElement('canvas');
  terrainCanvas.width = WORLD_W;
  terrainCanvas.height = WORLD_H;
  let terrainDirty = true;
  let lastHeights = null;
  const scorches = []; // persistent burn marks, re-applied after every terrain redraw

  function getTankSprite(color) {
    if (!tankSprites.has(color)) {
      const s = makeTankSprite(color);
      if (!s) return null;
      tankSprites.set(color, s);
    }
    return tankSprites.get(color);
  }

  function getBarrelSprite(color, active) {
    const key = `${color}:${active ? 1 : 0}`;
    if (!barrelSprites.has(key)) {
      barrelSprites.set(key, makeBarrelSprite(color, active));
    }
    return barrelSprites.get(key);
  }

  function drawSprite(img, x, y) {
    if (isReady(img)) ctx.drawImage(img, Math.round(x), Math.round(y));
  }

  // Dark radial burn, clipped to existing terrain pixels only (source-atop).
  function paintScorch(c, s) {
    c.save();
    c.globalCompositeOperation = 'source-atop';
    const gr = c.createRadialGradient(s.x, s.y, 0, s.x, s.y, s.r);
    gr.addColorStop(0, 'rgba(20,10,5,0.75)');
    gr.addColorStop(0.6, 'rgba(30,18,10,0.45)');
    gr.addColorStop(1, 'rgba(30,18,10,0)');
    c.fillStyle = gr;
    c.fillRect(s.x - s.r, s.y - s.r, s.r * 2, s.r * 2);
    // a few dithered char pixels for pixel-art texture
    const r2 = makeRng(s.seed);
    c.fillStyle = 'rgba(10,6,4,0.8)';
    for (let i = 0; i < s.r * 2; i++) {
      const a = r2() * Math.PI * 2, d = r2() * s.r * 0.9;
      c.fillRect(Math.round(s.x + Math.cos(a) * d), Math.round(s.y + Math.sin(a) * d), 1, 1);
    }
    c.restore();
  }

  function redrawTerrain(heights, g) {
    lastHeights = heights;
    const c = terrainCanvas.getContext('2d');
    c.clearRect(0, 0, WORLD_W, WORLD_H);

    // --- Pass 1: underground strata bands ---
    // Use floor/ceil (not round) so fractional heights never leave a 1px gap
    // between the strata fill and the surface cover drawn on top.
    for (let x = 0; x < WORLD_W; x++) {
      const y0 = heights[x];
      const dx = x - g.cx;
      let yStart = y0;
      let depth = 0;
      for (const band of STRATA) {
        const rb = g.R - band.max;
        const disc = rb > 0 ? rb * rb - dx * dx : -1;
        const yEnd = disc > 0 ? g.cy - Math.sqrt(disc) : WORLD_H + 1;
        const end = Math.min(WORLD_H, Math.max(yStart, yEnd));
        if (end > yStart) {
          // Never start above the surface-cover row (pass 7 rounds the surface
          // height): a band top line left there shows as a dark 1px layer on
          // top of the grass. Columns too low for a cover row keep the old
          // floor behavior so the bottom screen edge stays filled.
          const sy = Math.max(Math.floor(yStart), Math.min(Math.round(y0), WORLD_H - 1));
          const ey = Math.ceil(end);
          c.fillStyle = band.base;
          c.fillRect(x, sy, 1, ey - sy);
          if (depth > 0) {
            c.fillStyle = band.dark;
            c.fillRect(x, sy, 1, 1);
          }
        }
        yStart = Math.max(yStart, yEnd);
        depth = band.max;
        if (yStart >= WORLD_H) break;
      }
    }

    // --- Pass 2: speckle noise for underground texture ---
    const srng = makeRng(7);
    for (let i = 0; i < 3000; i++) {
      const x = Math.floor(srng() * WORLD_W);
      const y = Math.round(heights[x]) + Math.floor(srng() * (WORLD_H - heights[x]));
      const dx = x - g.cx;
      const depth = g.R - Math.hypot(dx, g.cy - y);
      const band = strataBand(depth);
      c.fillStyle = srng() < 0.5 ? band.dark : band.light;
      const wide = srng() < 0.25;
      c.fillRect(x, y, 1, 1);
      // a 2px speckle must not spill above the neighbor column's surface cover
      if (wide && x + 1 < WORLD_W && y >= Math.round(heights[x + 1])) c.fillRect(x + 1, y, 1, 1);
    }

    // --- Pass 3: depth shading gradient ---
    const shade = c.createLinearGradient(0, 0, 0, WORLD_H);
    shade.addColorStop(0, 'rgba(0,0,0,0)');
    shade.addColorStop(1, 'rgba(10,6,20,0.55)');
    c.save();
    c.globalCompositeOperation = 'source-atop';
    c.fillStyle = shade;
    c.fillRect(0, 0, WORLD_W, WORLD_H);
    c.restore();

    // --- Pass 4: compute elevation and slope data for surface rendering ---
    const elev = new Float32Array(WORLD_W);
    const slope = new Float32Array(WORLD_W);
    let eMin = Infinity, eMax = -Infinity;
    for (let x = 0; x < WORLD_W; x++) {
      elev[x] = Math.hypot(x - g.cx, g.cy - heights[x]) - g.R;
      if (elev[x] < eMin) eMin = elev[x];
      if (elev[x] > eMax) eMax = elev[x];
      const xl = heights[Math.max(0, x - 1)];
      const xr = heights[Math.min(WORLD_W - 1, x + 1)];
      slope[x] = (xr - xl) / 2; // positive = downhill to the right
    }
    const span = Math.max(1, eMax - eMin);

    // --- Pass 5: cast shadows from mountains (sun is at top-right) ---
    // For each column, look right (toward the sun) for taller terrain that
    // would block sunlight, and darken accordingly.
    const shadowMap = new Float32Array(WORLD_W);
    const SHADOW_DIST = 80;
    for (let x = 0; x < WORLD_W; x++) {
      let shadow = 0;
      for (let d = 1; d <= SHADOW_DIST; d++) {
        const xs = x + d;
        if (xs >= WORLD_W) break;
        const drop = heights[xs] - heights[x] + d * 0.35; // sun angle ~19 degrees
        if (drop < 0) {
          shadow = Math.max(shadow, Math.min(1, -drop / 30) * (1 - d / SHADOW_DIST));
        }
      }
      shadowMap[x] = shadow;
    }

    // --- Pass 6: ambient occlusion in valleys ---
    // Darken columns that sit lower than their neighbors on both sides.
    const aoMap = new Float32Array(WORLD_W);
    for (let x = 2; x < WORLD_W - 2; x++) {
      const left = Math.max(heights[x - 2], heights[x - 1]);
      const right = Math.max(heights[x + 1], heights[x + 2]);
      const surround = Math.min(left, right);
      const depth = surround - heights[x];
      if (depth > 0) aoMap[x] = Math.min(0.35, depth / 40);
    }

    // --- Pass 7: surface cover (grass / rock / snow with transition zone) ---
    const SNOW_T = 0.80;
    const SNOW_TRANSITION = 0.08; // patchy snow band below pure snow line
    const ROCK_T = 0.62;
    const ROCK_TRANSITION = 0.08; // patchy rock band below pure rock line
    // Rich grass palette: deep forest green through sunny meadow tones
    const GRASS = ['#3d8b2e', '#4fa336', '#5fb53f', '#6dc44a', '#7dd45a', '#2e6b22'];
    const GRASS_HI = ['#9be36a', '#a8ec7a', '#b5f58a'];
    const ROCK_COLORS = ['#8d8a86', '#7b7874', '#9a9690', '#6e6a66', '#a5a09a'];
    const srf = makeRng(99);

    // Grass thickness tier per column, box-blurred along x. A smooth tier
    // keeps the lower edge of the grass from fringing between adjacent
    // columns while still varying along the landscape.
    const tierRng = makeRng(511);
    const tierRaw = new Float32Array(WORLD_W);
    for (let x = 0; x < WORLD_W; x++) tierRaw[x] = tierRng();
    const grassTier = new Float32Array(WORLD_W);
    for (let x = 0; x < WORLD_W; x++) {
      let sum = 0, n = 0;
      for (let d = -2; d <= 2; d++) {
        const xx = x + d;
        if (xx >= 0 && xx < WORLD_W) { sum += tierRaw[xx]; n++; }
      }
      grassTier[x] = sum / n;
    }

    for (let x = 0; x < WORLD_W; x++) {
      const y = Math.round(heights[x]);
      if (y >= WORLD_H) continue;
      const t = (elev[x] - eMin) / span;
      const jitter = (srf() - 0.5) * 0.06;
      const tj = t + jitter;
      const steep = Math.abs(slope[x]) > 2.2;
      // Sun-facing highlight: sun is at top-right, so slopes descending to the
      // right (positive slope) face the sun and get a brighter top pixel.
      const sunFacing = slope[x] > 0.3;
      const shadow = shadowMap[x];
      const ao = aoMap[x];

      if (tj > SNOW_T) {
        // --- Pure snow ---
        const thick = 5 + Math.round(srf() * 3);
        c.fillStyle = shadow > 0.3 ? '#d4dde8' : '#f4f7fb';
        c.fillRect(x, y, 1, thick);
        c.fillStyle = sunFacing && shadow < 0.2 ? '#ffffff' : '#c9d6e3';
        c.fillRect(x, y, 1, 1);
        // subtle blue shadow pixels inside snow
        if (srf() < 0.2) {
          c.fillStyle = '#b8c8dc';
          c.fillRect(x, y + 2 + Math.floor(srf() * 3), 1, 1);
        }
      } else if (tj > SNOW_T - SNOW_TRANSITION) {
        // --- Snow/rock transition: patchy snow on rock ---
        c.fillStyle = ROCK_COLORS[Math.floor(srf() * ROCK_COLORS.length)];
        c.fillRect(x, y, 1, 4);
        if (srf() < 0.55) {
          c.fillStyle = shadow > 0.3 ? '#d4dde8' : '#eef2f8';
          c.fillRect(x, y, 1, 1 + Math.round(srf() * 2));
        }
        if (sunFacing && shadow < 0.2) {
          c.fillStyle = '#ffffff';
          c.fillRect(x, y, 1, 1);
        }
      } else if (tj > ROCK_T || steep) {
        // --- Pure rock ---
        const ri = Math.floor(srf() * ROCK_COLORS.length);
        c.fillStyle = ROCK_COLORS[ri];
        c.fillRect(x, y, 1, 3 + Math.round(srf() * 2));
        // rocky highlight on sun-facing slopes
        if (sunFacing && shadow < 0.2 && srf() < 0.5) {
          c.fillStyle = '#b8b4ae';
          c.fillRect(x, y, 1, 1);
        }
        // occasional snow dusting near the snow line
        if (tj > SNOW_T - SNOW_TRANSITION - 0.05 && srf() < 0.25) {
          c.fillStyle = '#e6edf3';
          c.fillRect(x, y, 1, 1);
        }
        // dark crevice pixels
        if (srf() < 0.15) {
          c.fillStyle = '#5a5652';
          c.fillRect(x, y + 1 + Math.floor(srf() * 2), 1, 1);
        }
      } else if (tj > ROCK_T - ROCK_TRANSITION) {
        // --- Grass/rock transition: patchy rock among grass ---
        const gi = Math.min(GRASS.length - 1, Math.floor((t / ROCK_T) * GRASS.length));
        const thick = 6 + Math.round(grassTier[x] * 3);
        c.fillStyle = GRASS[gi];
        c.fillRect(x, y, 1, thick);
        if (srf() < 0.4) {
          c.fillStyle = ROCK_COLORS[Math.floor(srf() * ROCK_COLORS.length)];
          c.fillRect(x, y, 1, 1 + Math.round(srf() * 2));
        } else {
          c.fillStyle = GRASS_HI[Math.floor(srf() * GRASS_HI.length)];
          c.fillRect(x, y, 1, 1);
        }
        c.fillStyle = '#6b4a2b';
        c.fillRect(x, y + thick, 1, 2);
      } else {
        // --- Pure grass ---
        const gi = Math.min(GRASS.length - 1, Math.floor((t / ROCK_T) * GRASS.length));
        // 50% thicker than the old 5 + rand(4) (avg 10.5px vs 7px).
        const thick = 9 + Math.round(grassTier[x] * 3);
        c.fillStyle = GRASS[gi];
        c.fillRect(x, y, 1, thick);
        // sunny top highlight
        c.fillStyle = sunFacing && shadow < 0.2
          ? GRASS_HI[Math.floor(srf() * GRASS_HI.length)]
          : '#9be36a';
        c.fillRect(x, y, 1, 1);
        // dark undergrowth pixels
        if (srf() < 0.15) {
          c.fillStyle = '#2e6b22';
          c.fillRect(x, y + 1 + Math.floor(srf() * (thick - 2)), 1, 1);
        }
        // occasional tiny flower
        if (srf() < 0.04) {
          c.fillStyle = srf() < 0.5 ? '#ffd54a' : '#ff8a80';
          c.fillRect(x, y, 1, 1);
        }
        // soil layer beneath grass
        c.fillStyle = '#6b4a2b';
        c.fillRect(x, y + thick, 1, 2);
        c.fillStyle = '#5a3d22';
        c.fillRect(x, y + thick + 2, 1, 1);
      }

      // Apply cast shadow darkening
      if (shadow > 0.05) {
        c.fillStyle = `rgba(10,8,30,${(shadow * 0.4).toFixed(3)})`;
        c.fillRect(x, y, 1, 8);
      }
      // Apply ambient occlusion darkening
      if (ao > 0.02) {
        c.fillStyle = `rgba(0,0,10,${ao.toFixed(3)})`;
        c.fillRect(x, y, 1, 10);
      }
    }

    // --- Pass 8: atmosphere rim light on terrain edge facing the sky ---
    // A subtle blue-cyan glow on the topmost pixel of each column, strongest
    // where the terrain is flat (horizon-like) and fading on steep slopes.
    for (let x = 0; x < WORLD_W; x++) {
      const y = Math.round(heights[x]);
      if (y >= WORLD_H) continue;
      const flatness = 1 - Math.min(1, Math.abs(slope[x]) / 3);
      const rimAlpha = 0.12 + flatness * 0.18;
      c.fillStyle = `rgba(120,200,255,${rimAlpha.toFixed(3)})`;
      c.fillRect(x, y, 1, 1);
    }

    // --- Pass 9: subsurface shadow line (softened) ---
    // Kept below the grass + soil cover (up to ~15px deep) so it never
    // cuts a dark line through the grass itself.
    c.fillStyle = 'rgba(0,0,0,0.18)';
    for (let x = 0; x < WORLD_W; x++) c.fillRect(x, Math.round(heights[x]) + 16, 1, 1);

    for (const s of scorches) paintScorch(c, s);
    terrainDirty = false;
  }

  const particles = [];   // sparks / debris (fall toward planet)
  const smoke = [];       // rising, expanding grey puffs
  const flashes = [];     // white-hot core flash
  const rings = [];       // expanding shockwave rings
  const trails = new WeakMap(); // projectile -> recent positions
  let shake = 0;
  let hitStop = 0;        // seconds of frozen effects on a big hit

  // Per-weapon palettes (optional `type` arg; defaults to classic fire)
  const PALETTES = {
    default: ['#ffd54a', '#ff8f00', '#ff5252', '#fff3e0', '#5d4037'],
    bunker: ['#e3f2fd', '#90caf9', '#ffffff', '#64b5f6', '#455a64'],
    napalm: ['#ff6d00', '#ff3d00', '#ffab40', '#dd2c00', '#3e2723'],
    shotgun: ['#bcaaa4', '#8d6e63', '#d7ccc8', '#fff3e0', '#5d4037'],
  };

  function spawnExplosion(x, y, radius, type) {
    const pal = PALETTES[type] || PALETTES.default;
    const n = Math.min(70, 14 + Math.round(radius));
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = 40 + Math.random() * (radius * 6);
      particles.push({
        x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 60,
        life: 0.5 + Math.random() * 0.7, max: 1.2,
        size: 1 + Math.random() * 3,
        color: pal[i % pal.length],
      });
    }
    // 1) core flash
    flashes.push({ x, y, r: radius * 1.3, life: 0.09, max: 0.09 });
    // 2) shockwave ring
    rings.push({ x, y, r: radius * 0.4, maxR: radius * 2.4, life: 0.35, max: 0.35 });
    // 3) lingering smoke
    const ns = Math.min(18, 4 + Math.round(radius / 3));
    for (let i = 0; i < ns; i++) {
      const a = Math.random() * Math.PI * 2;
      const d = Math.random() * radius * 0.6;
      smoke.push({
        x: x + Math.cos(a) * d, y: y + Math.sin(a) * d,
        vx: (Math.random() - 0.5) * 14, vy: 0,
        r: 3 + Math.random() * radius * 0.25, grow: 6 + Math.random() * 8,
        life: 1.4 + Math.random() * 1.2, max: 2.6,
        shade: 70 + Math.floor(Math.random() * 50),
      });
    }
    // 4) scorch mark on the ground
    if (scorches.length > 80) scorches.shift();
    const sc = { x: Math.round(x), y: Math.round(y), r: Math.round(radius * 1.35 + 3), seed: (Math.random() * 1e9) | 0 };
    scorches.push(sc);
    if (!terrainDirty) paintScorch(terrainCanvas.getContext('2d'), sc);
    // 5) brief hit-stop on large blasts
    if (radius >= 18) hitStop = Math.max(hitStop, 0.05);
    shake = Math.max(shake, Math.min(14, radius * 0.35));
  }

  function spawnSparks(x, y, color = '#fff3e0', n = 8) {
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = 30 + Math.random() * 90;
      particles.push({ x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, life: 0.3 + Math.random() * 0.4, max: 0.7, size: 1 + Math.random() * 2, color });
    }
  }

  function updateParticles(dt, g) {
    if (hitStop > 0) { hitStop -= dt; return; } // freeze effects for a punchy beat
    for (const p of particles) {
      const dx = g.cx - p.x;
      const dy = g.cy - p.y;
      const d = Math.hypot(dx, dy) || 1;
      p.vx += (300 * dx / d) * dt;
      p.vy += (300 * dy / d) * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.life -= dt;
    }
    for (const s of smoke) {
      // smoke rises away from the planet center
      const dx = s.x - g.cx, dy = s.y - g.cy;
      const d = Math.hypot(dx, dy) || 1;
      s.x += (s.vx + 18 * dx / d) * dt;
      s.y += (s.vy + 18 * dy / d) * dt;
      s.vx *= 0.98;
      s.r += s.grow * dt;
      s.life -= dt;
    }
    for (const f of flashes) f.life -= dt;
    for (const r of rings) r.life -= dt;
    for (const arr of [particles, smoke, flashes, rings]) {
      for (let i = arr.length - 1; i >= 0; i--) if (arr[i].life <= 0) arr.splice(i, 1);
    }
    shake = Math.max(0, shake - dt * 30);
  }

  function drawEffects() {
    // smoke underneath the sparks
    for (const s of smoke) {
      const a = Math.max(0, s.life / s.max) * 0.45;
      ctx.fillStyle = `rgba(${s.shade},${s.shade},${s.shade + 8},${a.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(Math.round(s.x), Math.round(s.y), Math.round(s.r), 0, Math.PI * 2);
      ctx.fill();
    }
    for (const r of rings) {
      const k = 1 - r.life / r.max;
      const rad = r.r + (r.maxR - r.r) * k;
      ctx.strokeStyle = `rgba(255,240,200,${(0.8 * (1 - k)).toFixed(3)})`;
      ctx.lineWidth = Math.max(1, Math.round(3 * (1 - k)));
      ctx.beginPath();
      ctx.arc(Math.round(r.x), Math.round(r.y), Math.round(rad), 0, Math.PI * 2);
      ctx.stroke();
    }
    for (const p of particles) {
      ctx.globalAlpha = Math.max(0, p.life / p.max);
      ctx.fillStyle = p.color;
      ctx.fillRect(Math.round(p.x), Math.round(p.y), Math.ceil(p.size), Math.ceil(p.size));
    }
    ctx.globalAlpha = 1;
    for (const f of flashes) {
      const a = Math.max(0, f.life / f.max);
      const gr = ctx.createRadialGradient(f.x, f.y, 0, f.x, f.y, f.r);
      gr.addColorStop(0, `rgba(255,255,255,${a.toFixed(3)})`);
      gr.addColorStop(0.5, `rgba(255,230,140,${(a * 0.8).toFixed(3)})`);
      gr.addColorStop(1, 'rgba(255,200,80,0)');
      ctx.fillStyle = gr;
      ctx.beginPath();
      ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Projectile trails: kept per projectile object, drawn as fading dots.
  const TRAIL_STYLE = {
    missile: { len: 22, color: '200,200,210', size: 2, puff: true },
    napalm: { len: 14, color: '255,120,20', size: 2 },
    napalm_plane: { len: 20, color: '220,220,230', size: 1, puff: true },
    default: { len: 16, color: '255,240,200', size: 1 },
  };
  function updateAndDrawTrails(projectiles, t) {
    for (const p of projectiles) {
      const st = TRAIL_STYLE[p.type] || TRAIL_STYLE.default;
      let tr = trails.get(p);
      if (!tr) { tr = []; trails.set(p, tr); }
      const last = tr[tr.length - 1];
      // only record when it actually moved (parked projectiles keep a static tail)
      if (!last || Math.abs(last.x - p.x) + Math.abs(last.y - p.y) > 1.5) {
        tr.push({ x: p.x, y: p.y });
        if (tr.length > st.len) tr.shift();
      }
      for (let i = 0; i < tr.length; i++) {
        const k = (i + 1) / tr.length;
        const pt = tr[i];
        if (st.puff) {
          const r = 1 + (1 - k) * 3;
          ctx.fillStyle = `rgba(${st.color},${(0.5 * k).toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(Math.round(pt.x), Math.round(pt.y), r, 0, Math.PI * 2);
          ctx.fill();
        } else {
          let x = pt.x, y = pt.y;
          if (p.type === 'napalm') y += Math.sin(t * 30 + i) * 0.8; // drippy wobble
          ctx.fillStyle = `rgba(${st.color},${(0.75 * k).toFixed(3)})`;
          ctx.fillRect(Math.round(x), Math.round(y), st.size, st.size);
        }
      }
    }
  }

  function drawSky(t) {
    const grad = ctx.createLinearGradient(0, 0, 0, WORLD_H);
    grad.addColorStop(0, '#4f96d8');
    grad.addColorStop(0.55, '#86c5ee');
    grad.addColorStop(1, '#d7edf5');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, WORLD_W, WORLD_H);

    const sx = WORLD_W - 103, sy = 67;
    const glow = ctx.createRadialGradient(sx, sy, 8, sx, sy, 95);
    glow.addColorStop(0, 'rgba(255,248,190,0.85)');
    glow.addColorStop(0.35, 'rgba(255,236,150,0.28)');
    glow.addColorStop(1, 'rgba(255,236,150,0)');
    ctx.fillStyle = glow;
    ctx.fillRect(sx - 95, sy - 95, 190, 190);
    ctx.fillStyle = '#fff3b0';
    ctx.beginPath(); ctx.arc(sx, sy, 18, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#fff9d6';
    ctx.beginPath(); ctx.arc(sx - 3, sy - 3, 12, 0, Math.PI * 2); ctx.fill();

    const span = WORLD_W + 240;
    for (const cloud of clouds) {
      const x = ((cloud.x + t * cloud.speed) % span) - 120;
      const y = cloud.y + Math.sin(t * 0.35 + cloud.x) * 2;
      ctx.save();
      ctx.globalAlpha = cloud.alpha;
      for (const [dx, dy, w, h, color] of cloudBlocks) {
        ctx.fillStyle = color;
        ctx.fillRect(
          Math.round(x + dx * cloud.scale),
          Math.round(y + dy * cloud.scale),
          Math.max(1, Math.round(w * cloud.scale)),
          Math.max(1, Math.round(h * cloud.scale))
        );
      }
      ctx.restore();
    }
  }

  // Glowing atmosphere rim around the planet, drawn behind the terrain.
  function drawAtmosphere(g, t) {
    const pulse = 0.04 * Math.sin(t * 0.8);
    const inner = g.R - 10, outer = g.R + 60;
    const gr = ctx.createRadialGradient(g.cx, g.cy, inner, g.cx, g.cy, outer);
    gr.addColorStop(0, `rgba(120,200,255,${(0.42 + pulse).toFixed(3)})`);
    gr.addColorStop(0.3, 'rgba(90,150,255,0.18)');
    gr.addColorStop(1, 'rgba(60,90,200,0)');
    ctx.fillStyle = gr;
    ctx.beginPath();
    ctx.arc(g.cx, g.cy, outer, 0, Math.PI * 2);
    ctx.fill();
  }

  function drawTank(t, g, time) {
    const sprite = getTankSprite(t.player.color);
    if (!sprite) return;
    const w = sprite.width, h = sprite.height;
    const up = tankUp(t, g);
    const tilt = columnAngle(t.x, g);
    ctx.save();
    ctx.translate(Math.round(t.x), Math.round(t.y));
    ctx.rotate(tilt);
    if (t.facing < 0) {
      ctx.scale(-1, 1);
      ctx.drawImage(sprite, -w / 2, -h);
    } else {
      ctx.drawImage(sprite, -w / 2, -h);
    }
    ctx.restore();
    const bw = 26;
    const bx = t.x + up.x * (h + 8) - bw / 2;
    const by = t.y + up.y * (h + 8);
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.fillRect(Math.round(bx), Math.round(by), bw, 4);
    ctx.fillStyle = t.hp > 50 ? '#69f0ae' : t.hp > 25 ? '#ffd54a' : '#ff5252';
    ctx.fillRect(Math.round(bx) + 1, Math.round(by) + 1, Math.max(0, (bw - 2) * (t.hp / 100)), 2);
    if (t.shield) {
      const x = Math.round(t.x + up.x * (TANK_HALF_H + 2));
      const y = Math.round(t.y + up.y * (TANK_HALF_H + 2));
      const pulse = 0.5 + 0.5 * Math.sin(time * 3 + t.x);
      ctx.save();
      const glow = ctx.createRadialGradient(x, y, 28, x, y, 46);
      glow.addColorStop(0, 'rgba(79,195,247,0)');
      glow.addColorStop(0.65, `rgba(79,195,247,${(0.08 + pulse * 0.05).toFixed(3)})`);
      glow.addColorStop(1, 'rgba(79,195,247,0)');
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(x, y, 46, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowColor = 'rgba(79,195,247,0.85)';
      ctx.shadowBlur = 6 + pulse * 4;
      ctx.strokeStyle = `rgba(130,225,255,${(0.75 + pulse * 0.2).toFixed(3)})`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(x, y, 36, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
  }

  // Barrel on every tank: the current tank's barrel follows the live aim angle
  // during its turn; every tank keeps its last barrel position (t.barrelAngle)
  // until its next turn, so the barrel never snaps back to a default.
  function drawBarrels(state, g) {
    const current = state.tanks[state.current];
    for (const t of state.tanks) {
      if (!t.alive) continue;
      const aiming = t === current && state.phase === 'aim';
      const angle = aiming ? state.aim.angle : (t.barrelAngle ?? 45);
      const up = tankUp(t, g);
      const dir = launchDirection(t, angle, g);
      const bx = t.x + up.x * BARREL_MOUNT_OFFSET;
      const by = t.y + up.y * BARREL_MOUNT_OFFSET;
      const barrel = getBarrelSprite(t.player.color, aiming);
      ctx.save();
      ctx.translate(Math.round(bx), Math.round(by));
      ctx.rotate(Math.atan2(dir.y, dir.x));
      ctx.drawImage(barrel.image, -barrel.pivotX, -barrel.pivotY);
      ctx.restore();
    }
  }

  // Draw upgrades (construction markers + completed)
  function drawUpgrades(state, g) {
    if (!state.upgrades) return;
    const size = upgradeSizePx();
    for (const u of state.upgrades) {
      const sprite = getUpgradeSprite(u.weaponId);
      const x = Math.round(u.x - size / 2);
      const y = Math.round(u.y - size);
      if (isReady(sprite)) {
        ctx.drawImage(sprite, x, y, Math.round(size), Math.round(size));
      } else {
        ctx.fillStyle = '#9e9e9e';
        ctx.fillRect(x, y, Math.round(size), Math.round(size));
      }
      if (!u.complete) {
        ctx.fillStyle = 'rgba(255,213,74,0.9)';
        ctx.font = 'bold 10px monospace';
        ctx.textAlign = 'center';
        ctx.fillText(String(u.remainingTurns), Math.round(u.x), Math.round(u.y - size - 4));
        ctx.strokeStyle = 'rgba(255,213,74,0.6)';
        ctx.lineWidth = 1;
        ctx.strokeRect(x - 1, y - 1, Math.round(size) + 2, Math.round(size) + 2);
      }
    }
  }

  // Placement preview: while in build mode, mark every valid placement x.
  function drawBuildPreview(state, g) {
    if (!state.buildPreview || state.phase !== 'aim') return;
    const tank = state.tanks[state.current];
    if (!tank || !tank.alive) return;
    const size = upgradeSizePx();
    const validXs = getValidPlacementXs(state, tank, size);
    ctx.fillStyle = 'rgba(255,213,74,0.35)';
    for (const x of validXs) {
      const y = surfaceY(state.heights, x, state.width);
      ctx.fillRect(Math.round(x - size / 2), Math.round(y - size), Math.round(size), Math.round(size));
    }
  }

  // Draw the napalm delivery plane as a small pixel-art aircraft, rotated to
  // face its direction of travel. During ascend it points radially outward;
  // during cruise it points along its tangential velocity.
  function drawPlane(p, g) {
    let angle;
    if (p.phase === 'ascend') {
      // Point radially outward (away from planet center), plus 90° so the
      // plane's nose (drawn along +x) faces the direction of travel.
      angle = Math.atan2(p.y - g.cy, p.x - g.cx) + Math.PI / 2;
    } else {
      angle = Math.atan2(p.vy, p.vx);
    }
    ctx.save();
    ctx.translate(Math.round(p.x), Math.round(p.y));
    ctx.rotate(angle);
    // fuselage
    ctx.fillStyle = '#e8ecff';
    ctx.fillRect(-7, -1, 14, 2);
    // wings
    ctx.fillRect(-2, -5, 4, 10);
    // tail fin
    ctx.fillStyle = '#b0b8d0';
    ctx.fillRect(-7, -3, 3, 6);
    // nose (orange warhead marker)
    ctx.fillStyle = '#ff8f00';
    ctx.fillRect(5, -1, 2, 2);
    ctx.restore();
  }

  function draw(state, t, dt) {
    const g = state.planet || planetGeometry(state.width, state.height);
    updateParticles(dt, g);
    if (terrainDirty || state.heights !== lastHeights && lastHeights === null) redrawTerrain(state.heights, g);
    ctx.save();
    // integer shake offsets keep pixel art crisp
    if (shake > 0) ctx.translate(Math.round((Math.random() - 0.5) * shake), Math.round((Math.random() - 0.5) * shake));
    drawSky(t);
    drawAtmosphere(g, t);
    ctx.drawImage(terrainCanvas, 0, 0);

    for (const f of state.fires) {
      const flick = 2 + Math.sin(t * 20 + f.x) * 2;
      const frame = SPRITES.fire[Math.round(flick / 2)];
      drawSprite(frame, f.x - 5, f.y - 12);
    }

    for (const tank of state.tanks) if (tank.alive) drawTank(tank, g, t);

    drawUpgrades(state, g);
    drawBuildPreview(state, g);

    updateAndDrawTrails(state.projectiles, t);
    for (const p of state.projectiles) {
      if (p.type === 'missile') drawSprite(SPRITES.missile, p.x - 5, p.y - 2);
      else if (p.type === 'napalm_plane') drawPlane(p, g);
      else drawSprite(p.type === 'napalm' ? SPRITES.napalm : SPRITES.shell, p.x - 2, p.y - 2);
    }

    drawBarrels(state, g);
    drawEffects();
    ctx.restore();
  }

  return {
    draw,
    spawnExplosion,
    spawnSparks,
    markTerrainDirty() { terrainDirty = true; },
    shakeNow(v) { shake = Math.max(shake, v); },
    clearScorches() { scorches.length = 0; terrainDirty = true; },
  };
}


