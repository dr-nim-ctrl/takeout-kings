// ─── Constants ───────────────────────────────────────────────────────────────

const C = document.getElementById('c');
const ctx = C.getContext('2d');

const W = C.width;   // 320
const H = C.height;  // 640

// Sheet geometry (pixels)
const SHEET = {
  left:  30,
  right: W - 30,
  top:   20,
  bot:   H - 20,
  get w() { return this.right - this.left; },
  get h() { return this.bot - this.top; },
};

// House centers (top = far end player throws at, bot = near end for second direction)
// We always throw from bottom toward top.
const HACK_Y    = SHEET.bot - 18;          // throw line
const HOG_NEAR  = SHEET.bot - 80;          // near hog line (must release before)
const HOG_FAR   = SHEET.top + 240;         // far hog line (must cross — sits between house and mid-sheet)
const TEE_Y     = SHEET.top + 100;         // house center y
const TEE_X     = (SHEET.left + SHEET.right) / 2;

// House radii (pixels) — 4-foot, 8-foot, 12-foot rings (scaled to canvas)
const RING_R = [14, 28, 42, 56]; // button, 4, 8, 12

const STONE_R    = 10;
const FRICTION   = 0.012;    // deceleration per frame (px/frame²)
const CURL_FORCE = 0.005;   // lateral acceleration per frame when curling
const SWEEP_BONUS = 0.006;   // reduces friction while sweeping
const SWEEP_WINDOW = 250;    // ms — sweep stays active this long after each Z press
const STOP_SPD   = 0.18;     // velocity threshold below which stone is zeroed
const MAX_POWER  = 5;        // max initial speed (px/frame)
const MIN_POWER  = 2;
const CHARGE_RATE = 0.35;    // power added per frame while holding space

// ─── Audio ────────────────────────────────────────────────────────────────────

const Audio = (() => {
  const els = {};

  const FILES = {
    travel:    'SOUNDS/STONE_TRAVEL.wav',
    settle:    'SOUNDS/STONE_SETTLE.wav',
    col_heavy: 'SOUNDS/COLLISION_HEAVY.wav',
    col_med:   'SOUNDS/COLLISION_MEDIUM.wav',
    col_light: 'SOUNDS/COLLISION_LIGHT.wav',
    out:       'SOUNDS/OUT_OF_PLAY.wav',
    foul:      'SOUNDS/FOUL.wav',
    sweep:     'SOUNDS/SWEEP.wav',
    aim:       'SOUNDS/AIM.wav',
  };

  function load() {
    Object.entries(FILES).forEach(([key, path]) => {
      const a = new window.Audio(path);
      a.preload = 'auto';
      els[key] = a;
    });
  }

  // One-shot: spawn a fresh element so sounds can overlap (e.g. collision chains)
  function play(key, volume = 1.0) {
    const src = els[key];
    if (!src || !src.src) return;
    const a = new window.Audio(src.src);
    a.volume = volume;
    a.play().catch(() => {});
  }

  function travelStart() {
    const el = els['travel'];
    if (!el) return;
    el.loop = true;
    el.volume = 0;
    el.currentTime = 0;
    el.play().catch(() => {});
  }

  function travelSetVolume(spd) {
    const el = els['travel'];
    if (!el) return;
    el.volume = Math.min(1, Math.max(0, (spd - STOP_SPD) / (MAX_POWER * 0.6)));
  }

  function travelStop() {
    const el = els['travel'];
    if (!el) return;
    el.pause();
    el.currentTime = 0;
  }

  // Low-volume travel sound for knocked stones — fade in to avoid start-of-sample pop
  let knockEls = [];
  function knockTravel(speed) {
    const src = els['travel'];
    if (!src || !src.src) return;
    const a = new window.Audio(src.src);
    const targetVol = Math.min(0.5, speed / MAX_POWER * 0.5);
    a.volume = 0;
    a.play().catch(() => {});
    // Ramp volume up over ~25ms to avoid initial transient pop
    const fadeStart = performance.now();
    const fadeDur = 25;
    function ramp() {
      const elapsed = performance.now() - fadeStart;
      if (elapsed >= fadeDur) { a.volume = targetVol; return; }
      a.volume = targetVol * (elapsed / fadeDur);
      requestAnimationFrame(ramp);
    }
    requestAnimationFrame(ramp);
    knockEls.push(a);
    a.addEventListener('ended', () => {
      knockEls = knockEls.filter(e => e !== a);
    });
  }
  function stopKnockTravels() {
    knockEls.forEach(a => {
      // Fade out briefly to avoid click on stop too
      const vol = a.volume;
      const fadeStart = performance.now();
      const fadeDur = 15;
      function ramp() {
        const elapsed = performance.now() - fadeStart;
        if (elapsed >= fadeDur) { a.pause(); a.currentTime = 0; return; }
        a.volume = vol * (1 - elapsed / fadeDur);
        requestAnimationFrame(ramp);
      }
      requestAnimationFrame(ramp);
    });
    knockEls = [];
  }

  function collision(impactSpeed) {
    if      (impactSpeed > 2.5) play('col_heavy');
    else if (impactSpeed > 1.0) play('col_med');
    else                         play('col_light');
  }

  return { load, play, travelStart, travelSetVolume, travelStop, collision, knockTravel, stopKnockTravels };
})();

Audio.load();

// ─── Colors ───────────────────────────────────────────────────────────────────

const COL = {
  ice:       '#d8e8f0',
  iceShad:   '#c8d8e0',
  sheet:     '#e8f4fa',
  hogLine:   '#cc3333',
  teeLine:   '#333399',
  houseRing: ['#fff','#cc3333','#fff','#333399'],
  button:    '#fff',
  red:       '#e8b840',   // gold
  redDark:   '#a07820',
  blue:      '#20c8a0',   // teal
  blueDark:  '#108060',
  granite:   '#888',
  handle:    '#555',
  sweep:     'rgba(180,220,255,0.5)',
  text:      '#1a1a2e',
};

// ─── Game State ───────────────────────────────────────────────────────────────

const ENDS_TOTAL = 4;
const STONES_PER_TEAM = 8;

let state = {};

function initGame() {
  state = {
    phase: 'aim',       // aim | charging | thrown | end_score | game_over
    end: 1,
    // hammer = team with last-end advantage (starts with blue having hammer in end 1)
    hammer: 'blue',     // blue gets hammer in end 1 (throws last)
    // throwOrder: red throws first in each end (unless hammer team is red)
    // We just alternate: red 1, blue 1, red 2, blue 2 ... red 8, blue 8
    throwSeq: buildThrowSeq('blue'), // blue has hammer = throws last
    throwIdx: 0,
    stones: [],         // all placed/sliding stones
    active: null,       // currently sliding stone
    scores: { red: 0, blue: 0 },
    endScores: [],
    // Aim
    aimAngle: 0,        // radians from straight up; negative = left
    // Charge
    power: 0,
    charging: false,
    // Curl / sweep
    curlDir: 0,         // -1 left, 0 none, +1 right (set at release)
    sweeping: false,     // derived each frame from sweepUntil
    sweepUntil: 0,       // timestamp: sweep active until this time
    // UI
    sweepParticles: [],
  };
  updateUI();
  renderStonesLeft();
}

// throwSeq: array of 'red'|'blue' for each of 16 throws
// hammer team throws last (index 15)
function buildThrowSeq(hammerTeam) {
  // Alternating starting with non-hammer team
  const other = hammerTeam === 'red' ? 'blue' : 'red';
  const seq = [];
  for (let i = 0; i < STONES_PER_TEAM; i++) {
    seq.push(other);
    seq.push(hammerTeam);
  }
  return seq;
}

function currentTeam() {
  return state.throwSeq[state.throwIdx];
}

function stonesThrown(team) {
  return state.throwSeq.slice(0, state.throwIdx).filter(t => t === team).length;
}

// ─── Input ────────────────────────────────────────────────────────────────────

const AIM_STEP     = 0.006;   // radians per step
const AIM_DELAY    = 250;     // ms before continuous repeat starts
const AIM_REPEAT   = 40;      // ms between steps during continuous repeat

// Track aim key repeat state
const aimRepeat = { dir: 0, pressTime: 0, lastStep: 0 };

const keys = {};
document.addEventListener('keydown', e => {
  if (['ArrowLeft','ArrowRight','Space','KeyZ'].includes(e.code)) e.preventDefault();
  if (keys[e.code]) return; // already held
  keys[e.code] = true;
  handleKeyDown(e.code);
});
document.addEventListener('keyup', e => {
  keys[e.code] = false;
  handleKeyUp(e.code);
});

function handleKeyDown(code) {
  // If overlay is visible, route Space to the overlay button and block all other input
  const ov = document.getElementById('overlay');
  if (ov && ov.style.display !== 'none') {
    if (code === 'Space' && performance.now() - (state.overlayShownAt || 0) > 300) {
      const btn = document.getElementById('start-btn');
      if (btn) btn.click();
    }
    return;
  }
  if (code === 'Space') {
    if (state.phase === 'aim') {
      state.phase = 'charging';
      state.power = 0;
      state.charging = true;
      state.curlDir = 0; // reset curl — tap ← or → during charge to set
    }
  }
  if ((code === 'ArrowLeft' || code === 'ArrowRight') && state.phase === 'aim') {
    const dir = code === 'ArrowLeft' ? -1 : 1;
    aimRepeat.dir = dir;
    aimRepeat.pressTime = performance.now();
    aimRepeat.lastStep = performance.now();
    // Immediate first step
    const prev = state.aimAngle;
    state.aimAngle = Math.max(-0.45, Math.min(0.45, state.aimAngle + dir * AIM_STEP));
    if (state.aimAngle !== prev) Audio.play('aim', 0.8);
  }
  if (code === 'ArrowLeft' && state.phase === 'charging') {
    state.curlDir = -1;
  }
  if (code === 'ArrowRight' && state.phase === 'charging') {
    state.curlDir = 1;
  }
  if (code === 'KeyZ' && state.phase === 'thrown' && !state.sweepLocked) {
    state.sweepUntil = performance.now() + SWEEP_WINDOW;
    Audio.play('sweep', 0.2);
  }
}

function handleKeyUp(code) {
  if (code === 'Space') {
    if (state.phase === 'charging') {
      releaseThrow();
    }
    state.charging = false;
  }
  if (code === 'ArrowLeft' || code === 'ArrowRight') {
    aimRepeat.dir = 0;
  }
  // Z keyup: no action — sweep persists for SWEEP_WINDOW ms after last press
}

function releaseThrow() {
  const team = currentTeam();
  const speed = MIN_POWER + (state.power / 100) * (MAX_POWER - MIN_POWER);

  // Aim angle: 0 = straight up. Convert to velocity.
  const vx = Math.sin(state.aimAngle) * speed;
  const vy = -Math.cos(state.aimAngle) * speed; // negative = upward on canvas

  const stone = {
    x: TEE_X,
    y: HACK_Y - STONE_R,
    vx, vy,
    team,
    curlDir: state.curlDir,  // set by ← → tap during charge
    active: true,
    inPlay: false,  // becomes true after crossing far hog line
  };

  state.active = stone;
  state.stones.push(stone);
  state.phase = 'thrown';
  state.sweeping = false;
  state.sweepUntil = 0;
  state.sweepLocked = false;  // locked after collision or crossing tee line
  state.power = 0;
  updateMeter(0);
  Audio.travelStart();
}

// ─── Physics ──────────────────────────────────────────────────────────────────

function stepPhysics() {
  if (state.phase !== 'thrown') return;

  const s = state.active;

  // ── Step the main active stone ──────────────────────────────────────────
  if (s) {
    const spd = Math.sqrt(s.vx * s.vx + s.vy * s.vy);

    if (spd > STOP_SPD) {
      // Curl perpendicular to motion
      const nx = -s.vy / spd;
      const ny =  s.vx / spd;
      s.vx += nx * s.curlDir * CURL_FORCE;
      s.vy += ny * s.curlDir * CURL_FORCE;

      // Friction
      const friction = state.sweeping ? FRICTION - SWEEP_BONUS : FRICTION;
      const newSpd = Math.max(0, spd - friction);
      s.vx = s.vx / spd * newSpd;
      s.vy = s.vy / spd * newSpd;
    }

    s.x += s.vx;
    s.y += s.vy;

    Audio.travelSetVolume(spd);
    if (state.sweeping && spd > STOP_SPD) addSweepParticle(s.x, s.y);

    // Out of bounds — turn ends immediately
    if (s.x - STONE_R < SHEET.left || s.x + STONE_R > SHEET.right ||
        s.y - STONE_R < SHEET.top  || s.y > SHEET.bot + STONE_R) {
      s.active = false;
      Audio.travelStop();
      Audio.play('out');
      removeStone(s);
      state.active = null;
    } else {
      // Mark in-play after crossing far hog
      if (!s.inPlay && s.y < HOG_FAR) s.inPlay = true;

      if (spd < STOP_SPD) {
        s.vx = 0; s.vy = 0; s.active = false;
        Audio.travelStop();
        if (!s.inPlay || s.y > HOG_NEAR) {
          addWinkOut(s.x, s.y, s.team);
          Audio.play('foul');
          removeStone(s);
        }
        state.active = null;
      } else {
        // Lock sweep past tee line
        if (s.y <= TEE_Y) state.sweepLocked = true;

        // Collisions with resting stones
        for (const other of state.stones) {
          if (other === s || !other.inPlay) continue;
          const prevBvx = other.vx, prevBvy = other.vy;
          resolveCollision(s, other);
          // If collision actually happened, lock sweeping
          if (other.vx !== prevBvx || other.vy !== prevBvy) {
            state.sweepLocked = true;
          }
        }
      }
    }
  }

  // ── Step all secondary moving stones ────────────────────────────────────
  // Run every frame regardless of whether main stone is still active,
  // so knocked stones finish settling before the turn ends.
  let anyMoving = false;
  for (const stone of state.stones) {
    if (stone === state.active) continue; // already handled above
    if (!stone.active) continue;
    stepStone(stone);
    if (stone.active) anyMoving = true;
  }

  // ── End turn only when everything has settled ────────────────────────────
  if (!state.active && !anyMoving) {
    nextThrow();
  }
}

function stepStone(s) {
  if (!s.active) return;
  const spd = Math.sqrt(s.vx * s.vx + s.vy * s.vy);
  if (spd < STOP_SPD) { s.vx = 0; s.vy = 0; s.active = false; return; }
  const friction = FRICTION;
  const newSpd = Math.max(0, spd - friction);
  s.vx = s.vx / spd * newSpd;
  s.vy = s.vy / spd * newSpd;
  s.x += s.vx;
  s.y += s.vy;

  // Bounds
  if (s.x - STONE_R < SHEET.left || s.x + STONE_R > SHEET.right ||
      s.y < SHEET.top || s.y > SHEET.bot) {
    s.active = false;
    Audio.play('out');
    removeStone(s);
    return;
  }

  // Chain collisions
  for (const other of state.stones) {
    if (other === s) continue;
    resolveCollision(s, other);
  }
}

function resolveCollision(a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dist = Math.sqrt(dx * dx + dy * dy);
  const minDist = STONE_R * 2;

  if (dist >= minDist || dist < 0.001) return;

  // Normal vector
  const nx = dx / dist;
  const ny = dy / dist;

  // Separate
  const overlap = minDist - dist;
  a.x -= nx * overlap * 0.5;
  a.y -= ny * overlap * 0.5;
  b.x += nx * overlap * 0.5;
  b.y += ny * overlap * 0.5;

  // Elastic collision (equal masses)
  const dvx = a.vx - b.vx;
  const dvy = a.vy - b.vy;
  const dot = dvx * nx + dvy * ny;
  if (dot <= 0) return; // already moving apart

  const restitution = 0.85; // slight energy loss
  a.vx -= dot * nx * restitution;
  a.vy -= dot * ny * restitution;
  b.vx += dot * nx * restitution;
  b.vy += dot * ny * restitution;

  Audio.collision(dot);
  Audio.knockTravel(dot * restitution);

  b.active = true; // knocked stone is now moving
  b.inPlay = true;
}

function removeStone(s) {
  const idx = state.stones.indexOf(s);
  if (idx !== -1) state.stones.splice(idx, 1);
  if (state.active === s) state.active = null;
}

// ─── Turn Management ──────────────────────────────────────────────────────────

function nextThrow() {
  state.active = null;
  state.sweeping = false;
  state.sweepUntil = 0;
  Audio.stopKnockTravels();
  state.throwIdx++;

  if (state.throwIdx >= state.throwSeq.length) {
    // End of end
    scoreEnd();
    return;
  }

  state.phase = 'aim';
  state.aimAngle = 0;
  state.power = 0;
  updateMeter(0);
  document.getElementById('power-label').textContent = 'Hold SPACE to charge';
  updateUI();
  renderStonesLeft();
}

function scoreEnd() {
  // Find stones in the house (within 12-foot ring + stone radius)
  const houseR = RING_R[3] + STONE_R;
  const inHouse = state.stones.filter(s => {
    const dx = s.x - TEE_X;
    const dy = s.y - TEE_Y;
    return Math.sqrt(dx * dx + dy * dy) <= houseR;
  });

  let endPoints = { red: 0, blue: 0 };

  if (inHouse.length > 0) {
    // Find closest stone
    inHouse.sort((a, b) => dist2(a, TEE_X, TEE_Y) - dist2(b, TEE_X, TEE_Y));
    const closest = inHouse[0];
    const winTeam = closest.team;
    const closestDist = dist2(closest, TEE_X, TEE_Y);

    // Count how many of winning team are closer than closest opponent
    for (const s of inHouse) {
      if (s.team !== winTeam) break; // opponent is closer, done
      const d = dist2(s, TEE_X, TEE_Y);
      if (d < closestDist || s === closest) {
        // check no opponent closer
        const opponentCloser = inHouse.some(o => o.team !== winTeam && dist2(o, TEE_X, TEE_Y) < d);
        if (!opponentCloser) endPoints[winTeam]++;
        else break;
      }
    }
  }

  state.scores.red  += endPoints.red;
  state.scores.blue += endPoints.blue;
  state.endScores.push({ ...endPoints });

  state.phase = 'end_score';
  document.getElementById('score-red').textContent  = state.scores.red;
  document.getElementById('score-blue').textContent = state.scores.blue;
  renderStonesLeft();
  showEndScore(endPoints);

  // Hammer goes to team that did NOT score (or stays if blank end)
  if (endPoints.red > 0) state.hammer = 'blue';
  else if (endPoints.blue > 0) state.hammer = 'red';
  // blank end: hammer retains
}

function dist2(s, tx, ty) {
  return Math.sqrt((s.x - tx) ** 2 + (s.y - ty) ** 2);
}

function nextEnd() {
  if (state.end >= ENDS_TOTAL) {
    endGame();
    return;
  }
  state.end++;
  state.stones = [];
  state.active = null;
  state.throwIdx = 0;
  state.throwSeq = buildThrowSeq(state.hammer);
  state.phase = 'aim';
  state.aimAngle = 0;
  state.power = 0;
  state.sweepParticles = [];
  hideOverlay();
  updateUI();
  renderStonesLeft();
}

function endGame() {
  state.phase = 'game_over';
  const winner = state.scores.red > state.scores.blue ? 'SUNFLOWERS'
               : state.scores.blue > state.scores.red ? 'SEA TURTLES'
               : 'TIE';
  const col = winner === 'SUNFLOWERS' ? '#e8b840' : winner === 'SEA TURTLES' ? '#20c8a0' : '#cdd6f4';
  const titleText = winner === 'TIE'
    ? '<span style="color:#cdd6f4">TIE GAME</span>'
    : `<span style="color:${col}">${winner}</span> WIN`;
  showOverlay(
    titleText,
    `Final: <span style="color:#e8b840">${state.scores.red}</span> – <span style="color:#20c8a0">${state.scores.blue}</span>`,
    'Play Again'
  );
}

// ─── Sweep Particles ──────────────────────────────────────────────────────────

function addSweepParticle(x, y) {
  state.sweepParticles.push({
    x: x + (Math.random() - 0.5) * 16,
    y: y + (Math.random() - 0.5) * 6,
    life: 1.0,
    vx: (Math.random() - 0.5) * 0.8,
    vy: Math.random() * 0.5,
  });
}

function stepParticles() {
  state.sweepParticles = state.sweepParticles.filter(p => {
    p.x += p.vx; p.y += p.vy;
    p.life -= 0.07;
    return p.life > 0;
  });
}

// ─── Wink-out Animations ──────────────────────────────────────────────────────

const winkOuts = [];

function addWinkOut(x, y, team) {
  winkOuts.push({ x, y, team, frame: 0, totalFrames: 12 });
}

function stepWinkOuts() {
  for (let i = winkOuts.length - 1; i >= 0; i--) {
    winkOuts[i].frame++;
    if (winkOuts[i].frame >= winkOuts[i].totalFrames) winkOuts.splice(i, 1);
  }
}

function drawWinkOuts() {
  for (const w of winkOuts) {
    const t = w.frame / w.totalFrames; // 0→1
    const isRed = w.team === 'red';
    const col = isRed ? COL.red : COL.blue;
    ctx.save();
    ctx.globalAlpha = 1 - t;
    ctx.beginPath();
    // Shrink horizontally then vertically for a "wink" feel
    const sx = STONE_R * (1 - t);
    const sy = STONE_R * (1 - t * 0.6);
    ctx.ellipse(w.x, w.y, Math.max(0.5, sx), Math.max(0.5, sy), 0, 0, Math.PI * 2);
    ctx.fillStyle = col;
    ctx.fill();
    ctx.restore();
  }
}

// ─── Drawing ─────────────────────────────────────────────────────────────────

function drawSheet() {
  // Ice background
  ctx.fillStyle = COL.ice;
  ctx.fillRect(SHEET.left, SHEET.top, SHEET.w, SHEET.h);

  // Subtle lane lines
  ctx.strokeStyle = '#c0d8e8';
  ctx.lineWidth = 0.5;
  for (let i = 1; i < 4; i++) {
    const x = SHEET.left + (SHEET.w / 4) * i;
    ctx.beginPath();
    ctx.moveTo(x, SHEET.top);
    ctx.lineTo(x, SHEET.bot);
    ctx.stroke();
  }

  // Center line
  ctx.strokeStyle = '#b8ccd8';
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 6]);
  ctx.beginPath();
  ctx.moveTo(TEE_X, SHEET.top);
  ctx.lineTo(TEE_X, SHEET.bot);
  ctx.stroke();
  ctx.setLineDash([]);

  // Hog lines
  ctx.strokeStyle = COL.hogLine;
  ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(SHEET.left, HOG_FAR);  ctx.lineTo(SHEET.right, HOG_FAR);  ctx.stroke();
  ctx.beginPath(); ctx.moveTo(SHEET.left, HOG_NEAR); ctx.lineTo(SHEET.right, HOG_NEAR); ctx.stroke();

  // Tee lines
  ctx.strokeStyle = COL.teeLine;
  ctx.lineWidth = 1.5;
  const TEE_Y2 = SHEET.bot - (TEE_Y - SHEET.top); // mirror house at bottom (not used but drawn faintly)
  ctx.beginPath(); ctx.moveTo(SHEET.left, TEE_Y); ctx.lineTo(SHEET.right, TEE_Y); ctx.stroke();

  // House rings (far end)
  for (let i = RING_R.length - 1; i >= 0; i--) {
    ctx.beginPath();
    ctx.arc(TEE_X, TEE_Y, RING_R[i], 0, Math.PI * 2);
    ctx.fillStyle = COL.houseRing[i];
    ctx.fill();
    ctx.strokeStyle = '#b0c0cc';
    ctx.lineWidth = 0.5;
    ctx.stroke();
  }

  // Hack (rubber foothold) — 3x stone diameter wide
  ctx.fillStyle = '#a0b0bc';
  ctx.beginPath();
  ctx.ellipse(TEE_X, HACK_Y, STONE_R * 3, 5, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#8090a0';
  ctx.lineWidth = 1;
  ctx.stroke();
  // Grip texture — small horizontal lines
  ctx.strokeStyle = '#708090';
  ctx.lineWidth = 1;
  for (let i = -1; i <= 1; i++) {
    ctx.beginPath();
    ctx.moveTo(TEE_X - 18, HACK_Y + i * 2.5);
    ctx.lineTo(TEE_X + 18, HACK_Y + i * 2.5);
    ctx.stroke();
  }
}

function drawAimLine() {
  if (state.phase !== 'aim' && state.phase !== 'charging') return;

  const startX = TEE_X;
  const startY = HACK_Y - STONE_R;
  const len = 90;

  const ex = startX + Math.sin(state.aimAngle) * len;
  const ey = startY - Math.cos(state.aimAngle) * len;

  ctx.save();
  ctx.strokeStyle = currentTeam() === 'red'
    ? 'rgba(232,184,64,0.6)'
    : 'rgba(32,200,160,0.6)';
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 5]);
  ctx.beginPath();
  ctx.moveTo(startX, startY);
  ctx.lineTo(ex, ey);
  ctx.stroke();
  ctx.setLineDash([]);

  // Arrowhead
  ctx.fillStyle = currentTeam() === 'red' ? 'rgba(232,184,64,0.8)' : 'rgba(32,200,160,0.8)';
  ctx.beginPath();
  const angle = Math.atan2(ex - startX, startY - ey);
  ctx.translate(ex, ey);
  ctx.rotate(angle);
  ctx.moveTo(0, -6);
  ctx.lineTo(-4, 0);
  ctx.lineTo(4, 0);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawStone(s, alpha = 1) {
  ctx.save();
  ctx.globalAlpha = alpha;

  const isRed = s.team === 'red';
  const body = isRed ? COL.red : COL.blue;
  const dark = isRed ? COL.redDark : COL.blueDark;

  // Granite body
  ctx.beginPath();
  ctx.arc(s.x, s.y, STONE_R, 0, Math.PI * 2);
  const grad = ctx.createRadialGradient(s.x - 3, s.y - 3, 1, s.x, s.y, STONE_R);
  grad.addColorStop(0, body);
  grad.addColorStop(1, dark);
  ctx.fillStyle = grad;
  ctx.fill();
  ctx.strokeStyle = '#00000030';
  ctx.lineWidth = 1;
  ctx.stroke();

  // Handle
  ctx.beginPath();
  ctx.arc(s.x, s.y, STONE_R * 0.45, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff40';
  ctx.fill();

  ctx.restore();
}

function drawHackStone() {
  if (state.phase !== 'aim' && state.phase !== 'charging') return;
  const team = currentTeam();
  drawStone({ x: TEE_X, y: HACK_Y - STONE_R, team });
}

function drawSweepParticles() {
  for (const p of state.sweepParticles) {
    ctx.save();
    ctx.globalAlpha = p.life * 0.6;
    ctx.fillStyle = '#c8e8ff';
    ctx.beginPath();
    ctx.arc(p.x, p.y, 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
}

function drawSweepEffect() {
  if (!state.sweeping || !state.active) return;
  const s = state.active;
  ctx.save();
  // Broom strokes: short diagonal lines in front of the stone
  ctx.strokeStyle = 'rgba(190,130,250,0.9)'; // vivid purple
  ctx.lineWidth = 2.5;
  const yOff = s.vy < 0 ? -STONE_R - 4 : STONE_R + 4;
  for (let i = -1; i <= 1; i++) {
    const bx = s.x + i * 7.5;
    const by = s.y + yOff;
    const jitter = (Math.random() - 0.5) * 2.5;
    ctx.beginPath();
    ctx.moveTo(bx - 3.75, by - 2 + jitter);
    ctx.lineTo(bx + 3.75, by + 2 + jitter);
    ctx.stroke();
  }
  ctx.restore();
}

// ─── UI Updates ───────────────────────────────────────────────────────────────

function updateMeter(val) {
  document.getElementById('meter-bar').style.width = val + '%';
}

function updateUI() {
  document.getElementById('score-red').textContent  = state.scores.red;
  document.getElementById('score-blue').textContent = state.scores.blue;
  document.getElementById('end-num').textContent    = state.end;

  const team = currentTeam();
  const teamLabel = team === 'red' ? '<span style="color:#e8b840">SUNFLOWERS</span>' : '<span style="color:#20c8a0">SEA TURTLES</span>';
  const thrown = stonesThrown(team);
  const remaining = STONES_PER_TEAM - thrown;
  document.getElementById('status').innerHTML =
    `${teamLabel} throw<br>Stone ${thrown + 1} of ${STONES_PER_TEAM}`;

  // End pips
  const pipsEl = document.getElementById('end-pips');
  pipsEl.innerHTML = '';
  for (let i = 1; i <= ENDS_TOTAL; i++) {
    const pip = document.createElement('div');
    pip.className = 'end-pip' + (i < state.end ? ' done' : i === state.end ? ' current' : '');
    pipsEl.appendChild(pip);
  }
}

function renderStonesLeft() {
  const el = document.getElementById('stones-left');
  el.innerHTML = '';
  let ri = 0, bi = 0;
  for (const t of state.throwSeq) {
    if (t === 'red') ri++;
    else bi++;
  }
  const rthrownSoFar  = stonesThrown('red');
  const bthrownSoFar  = stonesThrown('blue');
  for (let i = 0; i < STONES_PER_TEAM; i++) {
    const r = document.createElement('div');
    r.className = 'stone-pip red' + (i < rthrownSoFar ? ' thrown' : '');
    el.appendChild(r);
  }
  for (let i = 0; i < STONES_PER_TEAM; i++) {
    const b = document.createElement('div');
    b.className = 'stone-pip blue' + (i < bthrownSoFar ? ' thrown' : '');
    el.appendChild(b);
  }
}

// ─── Overlay helpers ─────────────────────────────────────────────────────────

function showEndScore(pts) {
  const nextLabel = state.end >= ENDS_TOTAL ? 'Final Score' : `End ${state.end + 1}`;
  const scoreDisplay = `<span style="font-size:28px;color:#e8b840">${state.scores.red}</span> <span style="font-size:16px;color:#6c7086">–</span> <span style="font-size:28px;color:#20c8a0">${state.scores.blue}</span>`;
  showOverlay(`End ${state.end}`, scoreDisplay, nextLabel, true);
}

function showOverlay(title, body, btnText, sidePanel = false) {
  const ov = document.getElementById('overlay');
  ov.innerHTML = `
    <h2>${title}</h2>
    <p style="text-align:center; line-height:1.8">${body}</p>
    <button id="start-btn">${btnText}</button>
  `;
  ov.style.display = 'flex';
  state.overlayShownAt = performance.now();
  if (sidePanel) ov.classList.add('side-panel');
  else           ov.classList.remove('side-panel');
  document.getElementById('start-btn').addEventListener('click', () => {
    if (state.phase === 'game_over') {
      hideOverlay();
      initGame();
    } else {
      hideOverlay();
      nextEnd();
    }
  });
}

function hideOverlay() {
  const ov = document.getElementById('overlay');
  ov.style.display = 'none';
  ov.classList.remove('side-panel');
}

// ─── Game Loop ────────────────────────────────────────────────────────────────

let lastTime = 0;

function gameLoop(ts) {
  requestAnimationFrame(gameLoop);

  // Aim rotation — keyboard repeat: one step on press, delay, then continuous
  if (state.phase === 'aim' && aimRepeat.dir !== 0) {
    const now = performance.now();
    const held = now - aimRepeat.pressTime;
    if (held >= AIM_DELAY) {
      // Continuous repeat phase
      const sinceLast = now - aimRepeat.lastStep;
      if (sinceLast >= AIM_REPEAT) {
        const prev = state.aimAngle;
        state.aimAngle = Math.max(-0.45, Math.min(0.45, state.aimAngle + aimRepeat.dir * AIM_STEP));
        if (state.aimAngle !== prev) Audio.play('aim', 0.8);
        aimRepeat.lastStep = now;
      }
    }
  }

  // Derive sweep state from timestamp — disabled past tee line or after collision
  state.sweeping = state.phase === 'thrown' && !state.sweepLocked && performance.now() < state.sweepUntil;

  // Charging
  if (state.phase === 'charging' && state.charging) {
    state.power = Math.min(100, state.power + CHARGE_RATE * 2);
    updateMeter(state.power);
  }

  // Physics
  stepPhysics();
  stepParticles();
  stepWinkOuts();

  // Render
  ctx.clearRect(0, 0, W, H);

  // Dark border area
  ctx.fillStyle = '#0a0e14';
  ctx.fillRect(0, 0, W, H);

  drawSheet();
  drawAimLine();
  drawHackStone();
  drawSweepEffect();
  drawSweepParticles();
  drawWinkOuts();

  // Draw resting stones
  for (const s of state.stones) {
    if (s === state.active && state.phase === 'thrown') continue;
    drawStone(s);
  }
  // Draw active stone on top
  if (state.active && state.phase === 'thrown') {
    drawStone(state.active);
  }

  // Distance ring indicator (shows active stone distance to tee)
  if (state.active) {
    const d = dist2(state.active, TEE_X, TEE_Y);
    const maxR = RING_R[3];
    if (d < maxR + STONE_R * 3) {
      ctx.save();
      ctx.strokeStyle = 'rgba(255,255,255,0.3)';
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 4]);
      ctx.beginPath();
      ctx.arc(TEE_X, TEE_Y, d, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }
  }
}

// ─── Boot ─────────────────────────────────────────────────────────────────────

document.getElementById('start-btn').addEventListener('click', () => {
  hideOverlay();
  initGame();
});

// Space for overlays is handled in handleKeyDown with debounce

initGame();
requestAnimationFrame(gameLoop);
