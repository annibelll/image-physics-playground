/* ═══════════════════════════════════════════════════════════════
   IMAGE PHYSICS PLAYGROUND — script.js  v4 (ImageData renderer)
   
   RENDER STRATEGY — zero Canvas API calls in the hot loop:
     • One Uint32Array over the canvas pixels (ImageData)
     • Each particle = write 1-4 pixels directly into the buffer
     • One ctx.putImageData() per frame — that's it
     • Glow = write larger soft square into buffer (no GPU blur)
     • Trails = write faded dots into buffer (no stroke/path)
     • Physics stays as typed-array loop (unchanged, fast)
   
   TARGET: 60 FPS with 8 000–12 000 particles on average hardware
═══════════════════════════════════════════════════════════════ */
'use strict';

/* ── DOM ──────────────────────────────────────────────────── */
const canvas    = document.getElementById('mainCanvas');
const ctx       = canvas.getContext('2d');
const imgCanvas = document.createElement('canvas');
const imgCtx    = imgCanvas.getContext('2d', { willReadFrequently: true });

/* ── STATE ────────────────────────────────────────────────── */
const state = {
  image: null, running: false, frozen: false, mode: 'gravity',
  mouse: { x: -9999, y: -9999 },
  lastTime: 0, frameCount: 0, fpsTimer: 0,
  colorShift: 0, W: 800, H: 600,
  imgOX: 0, imgOY: 0, N: 0,
};

const params = {
  particleSize: 3, interactionStrength: 5, gravityForce: 3,
  animSpeed: 5, trailLength: 4, particleDensity: 50,
  glowEnabled: true, trailsEnabled: true, repelEnabled: true,
  colorShiftEnabled: false,
};


/* ── PARTICLE ARRAYS ──────────────────────────────────────── */
const MAX = 12000;
const px  = new Float32Array(MAX), py  = new Float32Array(MAX);
const pvx = new Float32Array(MAX), pvy = new Float32Array(MAX);
const pox = new Float32Array(MAX), poy = new Float32Array(MAX);
const pr  = new Uint8Array(MAX),   pg  = new Uint8Array(MAX);
const pb  = new Uint8Array(MAX),   pa  = new Uint8Array(MAX);
const pphase = new Float32Array(MAX);
const pmass  = new Float32Array(MAX);

/* Trail: last 6 positions per particle, flat arrays */
const TCAP = 6;
const trailX = new Float32Array(MAX * TCAP);
const trailY = new Float32Array(MAX * TCAP);
const trailH = new Uint8Array(MAX);  // ring head
const trailL = new Uint8Array(MAX);  // fill length

/* ── PIXEL BUFFER ─────────────────────────────────────────── */
// Allocated once, reused every frame
let imgData = null;   // ImageData object
let buf32   = null;   // Uint32Array view (ABGR on LE = stored as 0xAABBGGRR)

function allocBuffer() {
  imgData = ctx.createImageData(state.W, state.H);
  // Uint32 view: each element = one pixel as 0xAABBGGRR (little-endian)
  buf32 = new Uint32Array(imgData.data.buffer);
}

/* Pack r,g,b,a (0-255) into a little-endian Uint32 pixel */
function pack(r, g, b, a) {
  return (a << 24) | (b << 16) | (g << 8) | r;
}

/* ── GENERATE PARTICLES ───────────────────────────────────── */
function generateParticles(img) {
  state.N = 0;
  const W = state.W, H = state.H;
  const scale = Math.min(W / img.width, H / img.height, 1);
  const iw = Math.floor(img.width * scale);
  const ih = Math.floor(img.height * scale);

  imgCanvas.width = iw; imgCanvas.height = ih;
  imgCtx.clearRect(0, 0, iw, ih);
  imgCtx.drawImage(img, 0, 0, iw, ih);
  const data = imgCtx.getImageData(0, 0, iw, ih).data;

  state.imgOX = (W - iw) >> 1;
  state.imgOY = (H - ih) >> 1;

  // Step: guarantees N ≤ MAX
  const dFactor   = params.particleDensity / 100;
  const stepDense = Math.max(2, Math.round(3 / dFactor));
  const stepCap   = Math.ceil(Math.sqrt((iw * ih) / MAX));
  const step      = Math.max(stepDense, stepCap);

  let n = 0;
  outer:
  for (let y = 0; y < ih; y += step) {
    for (let x = 0; x < iw; x += step) {
      const i4 = (y * iw + x) << 2;
      if (data[i4 + 3] < 40) continue;
      pox[n] = state.imgOX + x;  poy[n] = state.imgOY + y;
      px[n]  = Math.random() * W; py[n]  = Math.random() * H;
      pvx[n] = (Math.random() - .5) * 4;
      pvy[n] = (Math.random() - .5) * 4;
      pr[n] = data[i4]; pg[n] = data[i4+1]; pb[n] = data[i4+2]; pa[n] = data[i4+3];
      pphase[n] = Math.random() * 6.2832;
      pmass[n]  = .7 + Math.random() * 1.3;
      trailL[n] = trailH[n] = 0;
      if (++n >= MAX) break outer;
    }
  }
  state.N = n;
  document.getElementById('statParticles').textContent = n.toLocaleString();
}

/* ── PHYSICS ──────────────────────────────────────────────── */
function updateParticles(ts) {
  if (state.frozen) return;
  const N   = state.N; if (!N) return;
  const sm  = params.animSpeed * 0.18;
  const mx  = state.mouse.x, my = state.mouse.y;
  const W   = state.W, H = state.H;
  const rs  = params.repelEnabled ? params.interactionStrength * 0.9 : 0;
  const gf  = params.gravityForce * 0.07;
  const si  = params.interactionStrength;
  const cx  = W * .5, cy = H * .5;
  const wsp = ts * .001 * params.animSpeed * .25;
  const rr  = 90, rr2 = rr * rr;
  const mode = state.mode;
  const sz   = params.particleSize;
  const tc   = Math.min(TCAP, Math.ceil(params.trailLength * 1.2)) | 0;
  const doT  = params.trailsEnabled && params.trailLength > 0;

  for (let i = 0; i < N; i++) {
    let x = px[i], y = py[i], vx = pvx[i], vy = pvy[i];
    const ms = pmass[i];

    switch (mode) {
      case 'gravity':
        vy += gf * ms; vx *= .993;
        if (y + sz > H) { y = H - sz; vy *= -.52; vx *= .88; }
        if      (x < sz)     { x = sz;     vx *= -.7; }
        else if (x > W - sz) { x = W - sz; vx *= -.7; }
        break;
      case 'explosion': {
        const dx = x-cx, dy = y-cy, d = Math.sqrt(dx*dx+dy*dy)||1;
        vx += dx/d*si*.015; vy += dy/d*si*.015;
        vx *= .975; vy *= .975;
        if (x<-60) px[i]=W+60; else if (x>W+60) px[i]=-60;
        if (y<-60) py[i]=H+60; else if (y>H+60) py[i]=-60;
        break; }
      case 'magnetic': {
        const dx = mx-x, dy = my-y, d = Math.sqrt(dx*dx+dy*dy)||1;
        const f = Math.min(si*2/d, 10)*.08;
        vx += dx*f; vy += dy*f; vx *= .92; vy *= .92;
        break; }
      case 'reconstruct': {
        const dx = pox[i]-x, dy = poy[i]-y;
        const st = .045+si*.005, dm = .83-si*.008;
        vx = (vx+dx*st)*dm; vy = (vy+dy*st)*dm;
        break; }
      case 'vortex': {
        const dx = x-cx, dy = y-cy, d = Math.sqrt(dx*dx+dy*dy)||1;
        vx += (-dy/d)*si*.10 - dx*.007;
        vy += ( dx/d)*si*.10 - dy*.007;
        vx *= .982; vy *= .982;
        break; }
      case 'wave': {
        const ty = poy[i]+Math.sin(pox[i]*.0025+wsp+pphase[i])*(25+si*4);
        vx = (vx+(pox[i]-x)*.05)*.88;
        vy = (vy+(ty    -y)*.05)*.88;
        break; }
    }

    if (rs > 0) {
      const rdx = x-mx, rdy = y-my, d2 = rdx*rdx+rdy*rdy;
      if (d2 < rr2 && d2 > .01) {
        const d = Math.sqrt(d2), f = (rr-d)/rr*rs;
        vx += rdx/d*f; vy += rdy/d*f;
      }
    }

    x += vx*sm; y += vy*sm;
    px[i]=x; py[i]=y; pvx[i]=vx; pvy[i]=vy;

    if (doT && tc > 0) {
      const base = i*TCAP, h = trailH[i];
      trailX[base+h]=x; trailY[base+h]=y;
      trailH[i] = (h+1)%tc;
      if (trailL[i]<tc) trailL[i]++;
    }
  }
}

/* ── RENDER — pure ImageData pixel writes ─────────────────── */
/*
  blendPixel: alpha-blend a colored pixel into buf32.
  Uses integer arithmetic only. No Canvas API.
*/
function blendPixel(ix, iy, r, g, b, alpha255) {
  const W = state.W, H = state.H;
  if (ix < 0 || iy < 0 || ix >= W || iy >= H) return;
  const idx = iy * W + ix;
  const dst = buf32[idx];
  // Extract existing pixel (little-endian: ABGR stored as 0xAABBGGRR)
  const dr =  dst        & 0xFF;
  const dg = (dst >>  8) & 0xFF;
  const db = (dst >> 16) & 0xFF;
  // da = (dst >> 24) & 0xFF;  // we always write 255 alpha at end
  const ia = alpha255;
  const oa = 255 - ia;
  buf32[idx] = pack(
    ((r * ia + dr * oa) >> 8),
    ((g * ia + dg * oa) >> 8),
    ((b * ia + db * oa) >> 8),
    255
  );
}

/* Write a soft square (glow) centered at fx,fy with radius rad */
function drawGlowSquare(fx, fy, r, g, b, baseAlpha) {
  const W = state.W, H = state.H;
  const rad = 4;
  const cx = fx | 0, cy = fy | 0;
  for (let dy = -rad; dy <= rad; dy++) {
    const iy = cy + dy;
    if (iy < 0 || iy >= H) continue;
    const rowBase = iy * W;
    for (let dx = -rad; dx <= rad; dx++) {
      const ix = cx + dx;
      if (ix < 0 || ix >= W) continue;
      // Falloff: 1 at center, 0 at edge
      const dist = Math.sqrt(dx*dx + dy*dy);
      if (dist > rad) continue;
      const a = ((1 - dist / rad) * baseAlpha) | 0;
      if (a < 2) continue;
      const idx = rowBase + ix;
      const dst = buf32[idx];
      const dr =  dst        & 0xFF;
      const dg = (dst >>  8) & 0xFF;
      const db = (dst >> 16) & 0xFF;
      const oa = 255 - a;
      buf32[idx] = pack(
        Math.min(255, ((r * a + dr * oa) >> 8) + (r * a >> 7)),
        Math.min(255, ((g * a + dg * oa) >> 8) + (g * a >> 7)),
        Math.min(255, ((b * a + db * oa) >> 8) + (b * a >> 7)),
        255
      );
    }
  }
}

function renderParticles() {
  const N   = state.N; if (!N) return;
  const W   = state.W, H = state.H;
  const sz  = Math.max(1, params.particleSize) | 0;
  const gl  = params.glowEnabled;
  const tl  = params.trailsEnabled && params.trailLength > 0;
  const cs  = params.colorShiftEnabled;
  const sh  = state.colorShift;
  const tc  = Math.min(TCAP, Math.ceil(params.trailLength * 1.2)) | 0;

  for (let i = 0; i < N; i++) {
    let r = pr[i], g = pg[i], b = pb[i];
    const alpha = pa[i];

    // Color shift (computed once per particle)
    if (cs) {
      const ph = pphase[i];
      r = Math.min(255, r + ((Math.sin(sh+ph)     * 60 + 60) | 0)) | 0;
      g = Math.min(255, g + ((Math.sin(sh+ph+2.1) * 60 + 60) | 0)) | 0;
      b = Math.min(255, b + ((Math.sin(sh+ph+4.2) * 60 + 60) | 0)) | 0;
    }

    const xi = px[i] | 0, yi = py[i] | 0;

    // ── Glow: soft circle written directly into buffer ──
    if (gl) {
      drawGlowSquare(px[i], py[i], r, g, b, (alpha * .55) | 0);
    }

    // ── Core particle: sz×sz square of pixels ──
    const a = alpha > 200 ? 230 : alpha;
    for (let dy = 0; dy < sz; dy++) {
      const iy = yi + dy;
      if (iy < 0 || iy >= H) continue;
      const rowBase = iy * W;
      for (let dx = 0; dx < sz; dx++) {
        const ix = xi + dx;
        if (ix < 0 || ix >= W) continue;
        const idx = rowBase + ix;
        const dst = buf32[idx];
        const dr =  dst        & 0xFF;
        const dg = (dst >>  8) & 0xFF;
        const db = (dst >> 16) & 0xFF;
        const oa = 255 - a;
        buf32[idx] = pack(
          (r * a + dr * oa) >> 8,
          (g * a + dg * oa) >> 8,
          (b * a + db * oa) >> 8,
          255
        );
      }
    }

    // ── Trail: faded dots written into buffer ──
    if (tl && trailL[i] >= 1) {
      const base = i * TCAP, head = trailH[i], len = trailL[i];
      for (let t = 0; t < len; t++) {
        const slot = (head - len + t + TCAP) % TCAP;
        const tx = trailX[base + slot] | 0;
        const ty = trailY[base + slot] | 0;
        if (tx < 0 || ty < 0 || tx >= W || ty >= H) continue;
        const fade = ((t + 1) / len * alpha * .28) | 0;
        if (fade < 3) continue;
        const tidx = ty * W + tx;
        const dst  = buf32[tidx];
        const dr =  dst        & 0xFF;
        const dg = (dst >>  8) & 0xFF;
        const db = (dst >> 16) & 0xFF;
        const oa = 255 - fade;
        buf32[tidx] = pack(
          Math.min(255, ((r * fade + dr * oa) >> 8) + (r * fade >> 6)),
          Math.min(255, ((g * fade + dg * oa) >> 8) + (g * fade >> 6)),
          Math.min(255, ((b * fade + db * oa) >> 8) + (b * fade >> 6)),
          255
        );
      }
    }
  }

  // ONE API call per frame: push pixel buffer to canvas
  ctx.putImageData(imgData, 0, 0);
}

/* ── BACKGROUND COLOR ─────────────────────────────────────── */
// Single source of truth for the canvas background.
// Uint32 little-endian: 0xAABBGGRR  (A=FF, B=08, G=0C, R=14)
const BG_COLOR = 0xFF080C14;
const BG_R =  BG_COLOR        & 0xFF;  // 0x14 = 20
const BG_G = (BG_COLOR >>  8) & 0xFF;  // 0x0C = 12
const BG_B = (BG_COLOR >> 16) & 0xFF;  // 0x08 =  8

/* ── FADE BUFFER (replaces fillRect clear) ────────────────── */
// Multiply every pixel by fadeAmt to darken (0-255)
// This gives the motion blur / trail effect without any Canvas API
function fadeBuffer(fadeAmt) {
  const len = buf32.length;
  const f   = fadeAmt; // 0 = full black, 255 = no fade
  if (f >= 255) {
    buf32.fill(BG_COLOR); // instant clear to bg color
    return;
  }
  // Lerp each channel toward BG colour so faded trails converge to the
  // background instead of pure black, eliminating the ghost-image artifact.
  const inv = 255 - f;
  for (let i = 0; i < len; i++) {
    const p = buf32[i];
    const r =  p        & 0xFF;
    const g = (p >>  8) & 0xFF;
    const b = (p >> 16) & 0xFF;
    buf32[i] = pack(
      ((r * f) >> 8) + ((BG_R * inv) >> 8),
      ((g * f) >> 8) + ((BG_G * inv) >> 8),
      ((b * f) >> 8) + ((BG_B * inv) >> 8),
      255
    );
  }
}

/* ── MAIN LOOP ────────────────────────────────────────────── */
function animate(ts) {
  requestAnimationFrame(animate);
  const dt = Math.min(ts - state.lastTime, 50);
  state.lastTime = ts;

  state.frameCount++;
  state.fpsTimer += dt;
  if (state.fpsTimer >= 500) {
    document.getElementById('statFps').textContent =
      Math.round(state.frameCount / state.fpsTimer * 1000);
    state.frameCount = 0; state.fpsTimer = 0;
  }
  state.colorShift += .018;

  // Fade / clear
  if (params.trailsEnabled && params.trailLength > 0) {
    const fade = Math.max(30, 230 - (params.trailLength * 18) | 0);
    fadeBuffer(fade);
  } else {
    // Fully clear the HTML canvas so no compositor ghost remains,
    // then reset the pixel buffer to the background colour.
    ctx.clearRect(0, 0, state.W, state.H);
    buf32.fill(BG_COLOR);
  }

  if (state.running) {
    updateParticles(ts);
    renderParticles();
  } else {
    demoFrame();
  }
}

/* ── DEMO ─────────────────────────────────────────────────── */
const DN = 50;
const dX=new Float32Array(DN), dY=new Float32Array(DN);
const dVX=new Float32Array(DN), dVY=new Float32Array(DN);
const dR=new Uint8Array(DN), dG=new Uint8Array(DN), dB=new Uint8Array(DN);
function initDemo() {
  for (let i=0;i<DN;i++){
    dX[i]=Math.random()*state.W; dY[i]=Math.random()*state.H;
    dVX[i]=(Math.random()-.5)*.8; dVY[i]=(Math.random()-.5)*.8;
    dR[i]=Math.random()>.5?0:80; dG[i]=(Math.random()*100+100)|0; dB[i]=255;
  }
}
function demoFrame() {
  for (let i=0;i<DN;i++){
    dX[i]+=dVX[i]; dY[i]+=dVY[i];
    if (dX[i]<0) dX[i]=state.W; else if (dX[i]>state.W) dX[i]=0;
    if (dY[i]<0) dY[i]=state.H; else if (dY[i]>state.H) dY[i]=0;
    blendPixel(dX[i]|0, dY[i]|0, dR[i], dG[i], dB[i], 120);
    blendPixel((dX[i]+1)|0, dY[i]|0, dR[i], dG[i], dB[i], 70);
    blendPixel(dX[i]|0, (dY[i]+1)|0, dR[i], dG[i], dB[i], 70);
  }
  ctx.putImageData(imgData, 0, 0);
}

/* ── ACTIONS ──────────────────────────────────────────────── */
function triggerExplode(){
  const cx=state.W/2,cy=state.H/2,s=params.interactionStrength*8;
  for(let i=0;i<state.N;i++){
    const dx=px[i]-cx,dy=py[i]-cy,d=Math.sqrt(dx*dx+dy*dy)||1;
    pvx[i]+=(dx/d)*s*(.5+Math.random()); pvy[i]+=(dy/d)*s*(.5+Math.random());
  }
}
/* Default values — single source of truth for RESET */
const DEFAULTS = {
  particleSize: 3, interactionStrength: 5, gravityForce: 3,
  animSpeed: 5, trailLength: 4, particleDensity: 50,
  glowEnabled: true, trailsEnabled: true, repelEnabled: true,
  colorShiftEnabled: false,
};

function triggerReset(){
  /* ── 1. Reset params to defaults ── */
  Object.assign(params, DEFAULTS);

  /* ── 2. Reset sliders + their visible labels ── */
  const sliderMap = [
    ['particleSize',      'valParticleSize', 'particleSize'],
    ['interactionStrength','valInteraction', 'interactionStrength'],
    ['gravityForce',      'valGravity',      'gravityForce'],
    ['animSpeed',         'valSpeed',        'animSpeed'],
    ['trailLength',       'valTrail',        'trailLength'],
    ['particleDensity',   'valDensity',      'particleDensity'],
  ];
  sliderMap.forEach(([sliderId, labelId, key]) => {
    const el = document.getElementById(sliderId);
    const lb = document.getElementById(labelId);
    if (el) el.value = DEFAULTS[key];
    if (lb) lb.textContent = DEFAULTS[key];
  });

  /* ── 3. Reset toggle checkboxes ── */
  const toggleMap = [
    ['toggleGlow',       'glowEnabled'],
    ['toggleTrails',     'trailsEnabled'],
    ['toggleRepel',      'repelEnabled'],
    ['toggleColorShift', 'colorShiftEnabled'],
  ];
  toggleMap.forEach(([id, key]) => {
    const el = document.getElementById(id);
    if (el) el.checked = DEFAULTS[key];
  });

  /* ── 4. Reset physics mode to gravity ── */
  setMode('gravity');

  /* ── 5. Reset frozen state ── */
  if (_frozen) {
    _frozen = false; state.frozen = false;
    const btn = document.getElementById('btnFreeze');
    if (btn) btn.textContent = '❄ FREEZE';
    setStatus('running');
  }

  /* ── 6. Clear rendering buffers immediately — no ghost on reset ── */
  trailL.fill(0);
  trailH.fill(0);
  buf32.fill(BG_COLOR);
  ctx.clearRect(0, 0, state.W, state.H);
  ctx.putImageData(imgData, 0, 0);

  /* ── 7. Reset particle positions / velocities / trails ── */
  if (state.image) {
    /* Scatter particles to random positions so they reconstruct visually */
    for (let i = 0; i < state.N; i++) {
      px[i]  = Math.random() * state.W;
      py[i]  = Math.random() * state.H;
      pvx[i] = (Math.random() - .5) * 4;
      pvy[i] = (Math.random() - .5) * 4;
    }
    /* Switch to reconstruct mode so particles fly back to image positions */
    state.mode = 'reconstruct';
    /* After ~2 s let gravity take over so the image "settles" */
    setTimeout(() => { if (state.mode === 'reconstruct') setMode('gravity'); }, 2000);
  }
}
function triggerScatter(){
  const s=params.interactionStrength*5;
  for(let i=0;i<state.N;i++){
    pvx[i]+=(Math.random()-.5)*s; pvy[i]+=(Math.random()-.5)*s;
  }
}
let _frozen=false;
function toggleFreeze(){
  _frozen=!_frozen; state.frozen=_frozen;
  document.getElementById('btnFreeze').textContent=_frozen?'▶ RESUME':'❄ FREEZE';
  setStatus(_frozen?'paused':'running');
}

/* ── UI ───────────────────────────────────────────────────── */
function setStatus(s){
  document.getElementById('statusDot').className=`status-dot ${s}`;
  document.getElementById('statusText').textContent=s.toUpperCase();
}
function setMode(m){
  state.mode=m;
  document.querySelectorAll('.mode-btn').forEach(b=>b.classList.toggle('active',b.dataset.mode===m));
  document.getElementById('statMode').textContent=m.toUpperCase();
  document.getElementById('currentMode').textContent=`Mode: ${m}`;
}
function bindSlider(id,vid,key,cb){
  const el=document.getElementById(id),vl=document.getElementById(vid);
  el.addEventListener('input',()=>{
    const v=parseFloat(el.value);vl.textContent=v;params[key]=v;if(cb)cb(v);
  });
}
function initUI(){
  bindSlider('particleSize','valParticleSize','particleSize');
  bindSlider('interactionStrength','valInteraction','interactionStrength');
  bindSlider('gravityForce','valGravity','gravityForce');
  bindSlider('animSpeed','valSpeed','animSpeed');
  bindSlider('trailLength','valTrail','trailLength',()=>trailL.fill(0));
  bindSlider('particleDensity','valDensity','particleDensity',()=>{if(state.image)generateParticles(state.image);});
  document.getElementById('toggleGlow').addEventListener('change',       e=>params.glowEnabled=e.target.checked);
  document.getElementById('toggleTrails').addEventListener('change',     e=>{params.trailsEnabled=e.target.checked;if(!e.target.checked)trailL.fill(0);});
  document.getElementById('toggleRepel').addEventListener('change',      e=>params.repelEnabled=e.target.checked);
  document.getElementById('toggleColorShift').addEventListener('change', e=>params.colorShiftEnabled=e.target.checked);
  document.getElementById('btnExplode').addEventListener('click',triggerExplode);
  document.getElementById('btnReset').addEventListener('click',  triggerReset);
  document.getElementById('btnFreeze').addEventListener('click', toggleFreeze);
  document.getElementById('btnScatter').addEventListener('click',triggerScatter);
  document.querySelectorAll('.mode-btn').forEach(b=>b.addEventListener('click',()=>setMode(b.dataset.mode)));
}
function handleFile(file){
  if(!file||!file.type.match(/image\/(jpeg|png)/))return;
  const r=new FileReader();
  r.onload=e=>{
    const img=new Image();
    img.onload=()=>{
      state.image=img;
      document.getElementById('previewImg').src=e.target.result;
      document.getElementById('previewInfo').textContent=`${img.width}×${img.height}`;
      document.getElementById('previewWrap').style.display='block';
      document.getElementById('canvasPlaceholder').style.display='none';
      generateParticles(img);
      state.running=true;
      setStatus('running');
    };
    img.src=e.target.result;
  };
  r.readAsDataURL(file);
}
function initUpload(){
  const z=document.getElementById('uploadZone');
  z.addEventListener('dragover',e=>{e.preventDefault();z.classList.add('drag-over');});
  z.addEventListener('dragleave',()=>z.classList.remove('drag-over'));
  z.addEventListener('drop',e=>{e.preventDefault();z.classList.remove('drag-over');handleFile(e.dataTransfer.files[0]);});
  document.getElementById('fileInput').addEventListener('change',e=>handleFile(e.target.files[0]));
}
function initMouse(){
  canvas.addEventListener('mousemove',e=>{
    const r=canvas.getBoundingClientRect();
    state.mouse.x=(e.clientX-r.left)*(canvas.width/r.width);
    state.mouse.y=(e.clientY-r.top) *(canvas.height/r.height);
    document.getElementById('mousePos').textContent=`x:${state.mouse.x|0} y:${state.mouse.y|0}`;
  });
  canvas.addEventListener('mouseleave',()=>{
    state.mouse.x=-9999;state.mouse.y=-9999;
    document.getElementById('mousePos').textContent='x:— y:—';
  });
  canvas.addEventListener('touchmove',e=>{
    e.preventDefault();
    const r=canvas.getBoundingClientRect();
    state.mouse.x=(e.touches[0].clientX-r.left)*(canvas.width/r.width);
    state.mouse.y=(e.touches[0].clientY-r.top) *(canvas.height/r.height);
  },{passive:false});
  canvas.addEventListener('touchend',()=>{state.mouse.x=-9999;state.mouse.y=-9999;});
}
function resizeCanvas(){
  const f=document.getElementById('canvasFrame');
  const W=f.clientWidth||800, H=f.clientHeight||600;
  canvas.width=W; canvas.height=H;
  state.W=W; state.H=H;
  allocBuffer();
  document.getElementById('canvasDims').textContent=`${W}×${H}`;
  if(state.image)generateParticles(state.image);
}
let _rt;
window.addEventListener('resize',()=>{clearTimeout(_rt);_rt=setTimeout(resizeCanvas,180);});

/* ── BOOT ─────────────────────────────────────────────────── */
document.addEventListener('DOMContentLoaded',()=>{
  canvas.style.cssText='display:block;position:absolute;top:0;left:0;width:100%;height:100%;';
  setTimeout(()=>{
    resizeCanvas(); initDemo(); initUI(); initUpload(); initMouse();
    setMode('gravity');
    requestAnimationFrame(animate);
  },60);
});