import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { BokehPass } from 'three/addons/postprocessing/BokehPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

// ============================================================================
// CONSTANTS & DETERMINISTIC MATH UTILITIES
// ============================================================================
const WIDTH = 1080;
const HEIGHT = 1920;
const TOTAL_DURATION = 32.5;
const LAYER_RETINA_ONLY = 2;

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function smoothstep(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0 || 1e-6), 0, 1);
  return t * t * (3 - 2 * t);
}

function smootherstep(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0 || 1e-6), 0, 1);
  return t * t * t * (t * (t * 6 - 15) + 10);
}

function easeOutCubic(t) {
  const u = clamp(t, 0, 1);
  return 1 - Math.pow(1 - u, 3);
}

function easeOutBack(t) {
  const u = clamp(t, 0, 1);
  const c1 = 1.70158;
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(u - 1, 3) + c1 * Math.pow(u - 1, 2);
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash2D(ix, iy, seed = 1337) {
  let n = ix * 374761393 + iy * 668265263 + seed * 1442695041;
  n = (n ^ (n >>> 13)) * 1274126177;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

function valueNoise2D(x, y, seed = 1337) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash2D(ix, iy, seed);
  const b = hash2D(ix + 1, iy, seed);
  const c = hash2D(ix, iy + 1, seed);
  const d = hash2D(ix + 1, iy + 1, seed);
  return lerp(lerp(a, b, ux), lerp(c, d, ux), uy);
}

function fbm2D(x, y, octaves = 4, seed = 1337) {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += amp * valueNoise2D(x * freq, y * freq, seed + i * 97);
    norm += amp;
    amp *= 0.5;
    freq *= 2.03;
  }
  return sum / norm;
}

// ============================================================================
// TREADMILL & SURFACE TOPOLOGY CONSTANTS
// ============================================================================
const TILE_PITCH = 0.40;
const TM_CENTER_X = 1.95;
const TM_DECK_HALF = 0.38;
const TM_RAMP_LEN = 0.32;
const TM_DECK_START = TM_CENTER_X - TM_DECK_HALF; // 1.57
const TM_DECK_END = TM_CENTER_X + TM_DECK_HALF;   // 2.33
const TM_ENTRY_START = TM_DECK_START - TM_RAMP_LEN; // 1.25
const TM_EXIT_END = TM_DECK_END + TM_RAMP_LEN;      // 2.65
const TM_DECK_Y = 0.088;

function getSurfaceHeight(x) {
  if (x <= TM_ENTRY_START || x >= TM_EXIT_END) return 0.0;
  if (x < TM_DECK_START) {
    return TM_DECK_Y * smoothstep(TM_ENTRY_START, TM_DECK_START, x);
  }
  if (x <= TM_DECK_END) {
    return TM_DECK_Y;
  }
  return TM_DECK_Y * (1.0 - smoothstep(TM_DECK_END, TM_EXIT_END, x));
}

function getSurfaceSlopeAngle(x) {
  const eps = 0.02;
  const h1 = getSurfaceHeight(x - eps);
  const h2 = getSurfaceHeight(x + eps);
  return Math.atan2(h2 - h1, eps * 2);
}

function getBeltContactWeight(x) {
  if (x <= TM_DECK_START - 0.03 || x >= TM_DECK_END + 0.03) return 0;
  const inW = smoothstep(TM_DECK_START - 0.02, TM_DECK_START + 0.05, x);
  const outW = 1 - smoothstep(TM_DECK_END - 0.05, TM_DECK_END + 0.02, x);
  return inW * outW;
}

// ============================================================================
// CUSTOM ORGANIC GEOMETRY BUILDERS (NO RAW SPHERES/BOXES/CYLINDERS)
// ============================================================================
function createLoftedGeometry(sections, radialSegs = 28, capEnds = true) {
  const ringCount = sections.length;
  const positions = [];
  const uvs = [];
  const indices = [];

  for (let i = 0; i < ringCount; i++) {
    const s = sections[i];
    const v = i / Math.max(1, ringCount - 1);
    const pitch = s.pitch || 0;
    const cosP = Math.cos(pitch);
    const sinP = Math.sin(pitch);

    for (let j = 0; j <= radialSegs; j++) {
      const u = j / radialSegs;
      const theta = u * Math.PI * 2;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);

      let localZ = cosT * s.rz;
      let localY = sinT * s.ry;

      if (s.keel && sinT < 0) {
        localY *= 1 + s.keel * Math.pow(-sinT, 1.4);
      }
      if (s.flattenBottom && sinT < 0) {
        localY *= 1 - s.flattenBottom * (-sinT);
      }
      if (s.crown && sinT > 0) {
        localY *= 1 + s.crown * Math.pow(sinT, 1.5);
      }

      const rotX = -localY * sinP;
      const rotY = localY * cosP;

      positions.push(s.x + rotX, s.y + rotY, (s.z || 0) + localZ);
      uvs.push(u, v);
    }
  }

  const stride = radialSegs + 1;
  for (let i = 0; i < ringCount - 1; i++) {
    for (let j = 0; j < radialSegs; j++) {
      const a = i * stride + j;
      const b = (i + 1) * stride + j;
      const c = (i + 1) * stride + (j + 1);
      const d = i * stride + (j + 1);
      indices.push(a, b, d);
      indices.push(b, c, d);
    }
  }

  if (capEnds && ringCount >= 2) {
    const first = sections[0];
    const startCenterIdx = positions.length / 3;
    positions.push(first.x, first.y, first.z || 0);
    uvs.push(0.5, 0);
    for (let j = 0; j < radialSegs; j++) {
      indices.push(startCenterIdx, j + 1, j);
    }

    const last = sections[ringCount - 1];
    const endCenterIdx = positions.length / 3;
    const base = (ringCount - 1) * stride;
    positions.push(last.x, last.y, last.z || 0);
    uvs.push(0.5, 1);
    for (let j = 0; j < radialSegs; j++) {
      indices.push(endCenterIdx, base + j, base + j + 1);
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  return geom;
}

function createRoundedRectShape(width, height, radius) {
  const shape = new THREE.Shape();
  const hw = width * 0.5;
  const hh = height * 0.5;
  const r = Math.min(radius, hw * 0.95, hh * 0.95);
  shape.moveTo(-hw + r, -hh);
  shape.lineTo(hw - r, -hh);
  shape.quadraticCurveTo(hw, -hh, hw, -hh + r);
  shape.lineTo(hw, hh - r);
  shape.quadraticCurveTo(hw, hh, hw - r, hh);
  shape.lineTo(-hw + r, hh);
  shape.quadraticCurveTo(-hw, hh, -hw, hh - r);
  shape.lineTo(-hw, -hh + r);
  shape.quadraticCurveTo(-hw, -hh, -hw + r, -hh);
  return shape;
}

function createBeveledSlabGeometry(width, depth, height, cornerRadius = 0.012, bevelSize = 0.005, bevelSegments = 3) {
  const shape = createRoundedRectShape(width - bevelSize * 2, depth - bevelSize * 2, cornerRadius);
  const innerDepth = Math.max(0.002, height - bevelSize * 2);
  const geom = new THREE.ExtrudeGeometry(shape, {
    depth: innerDepth,
    bevelEnabled: true,
    bevelSegments,
    steps: 1,
    bevelSize,
    bevelThickness: bevelSize,
    curveSegments: 8,
  });
  geom.rotateX(-Math.PI / 2);
  geom.translate(0, bevelSize, 0);
  // Normalize UVs cleanly for PBR textures
  const pos = geom.attributes.position;
  const uv = geom.attributes.uv;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    uv.setXY(i, (x + y * 0.35) / Math.max(width, 0.05) + 0.5, (z + y * 0.35) / Math.max(depth, 0.05) + 0.5);
  }
  geom.computeVertexNormals();
  return geom;
}

function createRampWedgeGeometry(length, height, depth, isExit = false, bevel = 0.004) {
  const shape = new THREE.Shape();
  if (!isExit) {
    shape.moveTo(0, 0);
    shape.lineTo(length, 0);
    shape.lineTo(length, height);
    shape.lineTo(0.015, 0.006);
    shape.quadraticCurveTo(0, 0.003, 0, 0);
  } else {
    shape.moveTo(0, 0);
    shape.lineTo(length, 0);
    shape.quadraticCurveTo(length, 0.003, length - 0.015, 0.006);
    shape.lineTo(0, height);
    shape.lineTo(0, 0);
  }
  const geom = new THREE.ExtrudeGeometry(shape, {
    depth: depth - bevel * 2,
    bevelEnabled: true,
    bevelSegments: 2,
    steps: 1,
    bevelSize: bevel,
    bevelThickness: bevel,
  });
  geom.translate(0, 0, -(depth - bevel * 2) * 0.5);
  geom.computeVertexNormals();
  return geom;
}

function createLeafClusterGeometry() {
  const positions = [];
  const uvs = [];
  const indices = [];

  const leafConfigs = [
    { yaw: 0, pitch: 0.32, scale: 1.0 },
    { yaw: 2.1, pitch: 0.42, scale: 0.88 },
    { yaw: 4.2, pitch: 0.38, scale: 0.92 },
  ];

  let vertOffset = 0;
  for (const cfg of leafConfigs) {
    const segsL = 5;
    const segsW = 4;
    const len = 0.052 * cfg.scale;
    const wid = 0.032 * cfg.scale;
    const cosY = Math.cos(cfg.yaw);
    const sinY = Math.sin(cfg.yaw);
    const cosP = Math.cos(cfg.pitch);
    const sinP = Math.sin(cfg.pitch);

    for (let i = 0; i <= segsL; i++) {
      const v = i / segsL;
      const profileW = Math.sin(Math.pow(v, 0.72) * Math.PI) * wid;
      const archY = Math.sin(v * Math.PI) * 0.009 * cfg.scale;

      for (let j = 0; j <= segsW; j++) {
        const u = j / segsW;
        const side = (u - 0.5) * 2;
        const cupY = -Math.abs(side) * 0.004 * cfg.scale;

        const lx = v * len;
        const ly = archY + cupY;
        const lz = side * profileW * 0.5;

        // Pitch then Yaw
        const px = lx * cosP - ly * sinP;
        const py = lx * sinP + ly * cosP;
        const wx = px * cosY + lz * sinY;
        const wz = -px * sinY + lz * cosY;

        positions.push(wx, py, wz);
        uvs.push(u, v);
      }
    }

    const rowStride = segsW + 1;
    for (let i = 0; i < segsL; i++) {
      for (let j = 0; j < segsW; j++) {
        const a = vertOffset + i * rowStride + j;
        const b = vertOffset + (i + 1) * rowStride + j;
        const c = vertOffset + (i + 1) * rowStride + (j + 1);
        const d = vertOffset + i * rowStride + (j + 1);
        indices.push(a, b, d, b, c, d);
      }
    }
    vertOffset += (segsL + 1) * (segsW + 1);
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  return geom;
}

// ============================================================================
// MULTI-LAYERED PROCEDURAL PBR CANVASTEXTURE GENERATORS
// ============================================================================
function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function finishTexture(canvas, srgb = true, repeatX = 1, repeatY = 1) {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

function createSandstoneTextures() {
  const size = 512;
  const albC = makeCanvas(size, size);
  const rghC = makeCanvas(size, size);
  const bmpC = makeCanvas(size, size);
  const albCtx = albC.getContext('2d');
  const rghCtx = rghC.getContext('2d');
  const bmpCtx = bmpC.getContext('2d');

  const albImg = albCtx.createImageData(size, size);
  const rghImg = rghCtx.createImageData(size, size);
  const bmpImg = bmpCtx.createImageData(size, size);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const n1 = fbm2D(x * 0.02, y * 0.02, 4, 101);
      const n2 = fbm2D(x * 0.11, y * 0.11, 3, 202);
      const fine = hash2D(x, y, 303);
      const strata = Math.sin(x * 0.025 + n1 * 3.8) * 0.5 + 0.5;

      const base = 206 + (n1 - 0.5) * 24 + (strata - 0.5) * 10 + (n2 - 0.5) * 14 + (fine - 0.5) * 10;
      const pore = fine < 0.018 ? -24 : fine > 0.985 ? 14 : 0;

      albImg.data[idx] = clamp(base + 10 + pore, 0, 255);
      albImg.data[idx + 1] = clamp(base + 1 + pore, 0, 255);
      albImg.data[idx + 2] = clamp(base - 14 + pore, 0, 255);
      albImg.data[idx + 3] = 255;

      const rough = clamp(188 + (1 - n2) * 42 + (pore < 0 ? 35 : 0), 0, 255);
      rghImg.data[idx] = rghImg.data[idx + 1] = rghImg.data[idx + 2] = rough;
      rghImg.data[idx + 3] = 255;

      const bump = clamp(128 + (n2 - 0.5) * 70 + (fine - 0.5) * 36 + pore * 1.4, 0, 255);
      bmpImg.data[idx] = bmpImg.data[idx + 1] = bmpImg.data[idx + 2] = bump;
      bmpImg.data[idx + 3] = 255;
    }
  }

  albCtx.putImageData(albImg, 0, 0);
  rghCtx.putImageData(rghImg, 0, 0);
  bmpCtx.putImageData(bmpImg, 0, 0);

  return {
    map: finishTexture(albC, true, 1, 1),
    roughnessMap: finishTexture(rghC, false, 1, 1),
    bumpMap: finishTexture(bmpC, false, 1, 1),
  };
}

function createPlumageTextures() {
  const size = 512;
  const albC = makeCanvas(size, size);
  const bmpC = makeCanvas(size, size);
  const rghC = makeCanvas(size, size);
  const albCtx = albC.getContext('2d');
  const bmpCtx = bmpC.getContext('2d');
  const rghCtx = rghC.getContext('2d');

  // Base dove-gray gradient (lighter belly, rich cool dove-gray mantle)
  const grad = albCtx.createLinearGradient(0, 0, 0, size);
  grad.addColorStop(0.0, '#b5bcc7');
  grad.addColorStop(0.45, '#9ca5b3');
  grad.addColorStop(1.0, '#86909f');
  albCtx.fillStyle = grad;
  albCtx.fillRect(0, 0, size, size);

  bmpCtx.fillStyle = '#808080';
  bmpCtx.fillRect(0, 0, size, size);

  rghCtx.fillStyle = '#b4b4b4';
  rghCtx.fillRect(0, 0, size, size);

  const rng = mulberry32(4401);
  const rows = 28;
  const cols = 20;
  for (let r = 0; r < rows; r++) {
    const cy = (r / rows) * size;
    const offset = (r % 2) * (size / cols) * 0.5;
    for (let c = -1; c <= cols; c++) {
      const cx = c * (size / cols) + offset;
      const radX = (size / cols) * 0.62;
      const radY = (size / rows) * 0.92;
      const shade = 160 + Math.floor((rng() - 0.5) * 10);

      albCtx.save();
      albCtx.translate(cx, cy);
      const fg = albCtx.createRadialGradient(0, -radY * 0.15, radX * 0.1, 0, 0, radY);
      fg.addColorStop(0, `rgba(${shade + 14}, ${shade + 18}, ${shade + 26}, 0.26)`);
      fg.addColorStop(0.78, `rgba(${shade}, ${shade + 4}, ${shade + 11}, 0.18)`);
      fg.addColorStop(1, 'rgba(128, 136, 148, 0.14)');
      albCtx.fillStyle = fg;
      albCtx.beginPath();
      albCtx.ellipse(0, 0, radX, radY, 0, 0, Math.PI * 2);
      albCtx.fill();
      albCtx.restore();

      bmpCtx.save();
      bmpCtx.translate(cx, cy);
      const bg = bmpCtx.createRadialGradient(0, -radY * 0.15, 2, 0, 0, radY);
      bg.addColorStop(0, 'rgba(185,185,185,0.45)');
      bg.addColorStop(0.8, 'rgba(140,140,140,0.35)');
      bg.addColorStop(1, 'rgba(102,102,102,0.4)');
      bmpCtx.fillStyle = bg;
      bmpCtx.beginPath();
      bmpCtx.ellipse(0, 0, radX, radY, 0, 0, Math.PI * 2);
      bmpCtx.fill();
      // Micro barbules
      bmpCtx.strokeStyle = 'rgba(175,175,175,0.18)';
      bmpCtx.lineWidth = 1;
      for (let k = -4; k <= 4; k++) {
        bmpCtx.beginPath();
        bmpCtx.moveTo(0, -radY * 0.5);
        bmpCtx.lineTo(k * radX * 0.22, radY * 0.7);
        bmpCtx.stroke();
      }
      bmpCtx.restore();
    }
  }

  return {
    map: finishTexture(albC, true, 1, 1),
    bumpMap: finishTexture(bmpC, false, 1, 1),
    roughnessMap: finishTexture(rghC, false, 1, 1),
  };
}

function createWingTextures() {
  const size = 512;
  const albC = makeCanvas(size, size);
  const bmpC = makeCanvas(size, size);
  const albCtx = albC.getContext('2d');
  const bmpCtx = bmpC.getContext('2d');

  // v goes 0 (shoulder/anterior) -> 1 (primary wingtips/posterior)
  const g = albCtx.createLinearGradient(0, 0, 0, size);
  g.addColorStop(0.0, '#a4aebc');
  g.addColorStop(0.46, '#98a3b2');
  g.addColorStop(0.50, '#272c35'); // First distinct dark slate-black wing bar!
  g.addColorStop(0.56, '#232830');
  g.addColorStop(0.59, '#939ead');
  g.addColorStop(0.66, '#8f9aa9');
  g.addColorStop(0.70, '#222730'); // Second distinct dark slate-black wing bar!
  g.addColorStop(0.76, '#1f242c');
  g.addColorStop(0.79, '#6a7483');
  g.addColorStop(1.0, '#363d48');  // Darker slate primary flight feathers
  albCtx.fillStyle = g;
  albCtx.fillRect(0, 0, size, size);

  bmpCtx.fillStyle = '#808080';
  bmpCtx.fillRect(0, 0, size, size);

  //Layered feather vanes & subtle covert scalloping
  for (let r = 0; r < 22; r++) {
    const y = (r / 22) * size;
    const isPrimary = r >= 15;
    const cols = isPrimary ? 9 : 14;
    for (let c = 0; c <= cols; c++) {
      const x = (c / cols) * size + (r % 2) * 14;
      const rx = (size / cols) * 0.54;
      const ry = isPrimary ? 38 : 20;

      albCtx.strokeStyle = isPrimary ? 'rgba(34,40,48,0.28)' : 'rgba(110,120,134,0.14)';
      albCtx.lineWidth = 1.3;
      albCtx.beginPath();
      albCtx.ellipse(x, y, rx, ry, 0, 0, Math.PI);
      albCtx.stroke();

      bmpCtx.fillStyle = 'rgba(188,188,188,0.24)';
      bmpCtx.beginPath();
      bmpCtx.ellipse(x, y, rx * 0.9, ry * 0.9, 0, 0, Math.PI);
      bmpCtx.fill();
      bmpCtx.strokeStyle = 'rgba(92,92,92,0.38)';
      bmpCtx.lineWidth = 1.6;
      bmpCtx.beginPath();
      bmpCtx.ellipse(x, y, rx, ry, 0, 0, Math.PI);
      bmpCtx.stroke();
    }
  }

  return {
    map: finishTexture(albC, true, 1, 1),
    bumpMap: finishTexture(bmpC, false, 1, 1),
  };
}

function createNeckIridescenceTextures() {
  const size = 256;
  const albC = makeCanvas(size, size);
  const bmpC = makeCanvas(size, size);
  const albCtx = albC.getContext('2d');
  const bmpCtx = bmpC.getContext('2d');

  // Iridescent emerald-to-violet metallic base gradient across neck
  const g = albCtx.createLinearGradient(0, 0, size, size);
  g.addColorStop(0.0, '#2a7d5f');
  g.addColorStop(0.35, '#1f8a68');
  g.addColorStop(0.68, '#5f3d8c');
  g.addColorStop(1.0, '#317864');
  albCtx.fillStyle = g;
  albCtx.fillRect(0, 0, size, size);

  bmpCtx.fillStyle = '#808080';
  bmpCtx.fillRect(0, 0, size, size);

  // Fine metallic throat plumelets
  for (let r = 0; r < 24; r++) {
    for (let c = 0; c < 20; c++) {
      const x = (c + (r % 2) * 0.5) * (size / 20);
      const y = r * (size / 24);
      bmpCtx.fillStyle = 'rgba(225,225,225,0.45)';
      bmpCtx.beginPath();
      bmpCtx.ellipse(x, y, 6.5, 5.5, 0, 0, Math.PI * 2);
      bmpCtx.fill();
      albCtx.strokeStyle = r % 2 === 0 ? 'rgba(82, 230, 178, 0.22)' : 'rgba(182, 118, 245, 0.22)';
      albCtx.lineWidth = 1.2;
      albCtx.beginPath();
      albCtx.arc(x, y, 5.5, 0.15 * Math.PI, 0.85 * Math.PI);
      albCtx.stroke();
    }
  }

  return {
    map: finishTexture(albC, true, 2, 1),
    bumpMap: finishTexture(bmpC, false, 2, 1),
  };
}

function createCoralLegTextures() {
  const size = 256;
  const albC = makeCanvas(size, size);
  const bmpC = makeCanvas(size, size);
  const albCtx = albC.getContext('2d');
  const bmpCtx = bmpC.getContext('2d');

  albCtx.fillStyle = '#d96b70';
  albCtx.fillRect(0, 0, size, size);
  bmpCtx.fillStyle = '#787878';
  bmpCtx.fillRect(0, 0, size, size);

  // Avian tarsus transverse scute scales
  for (let r = 0; r < 28; r++) {
    const y = (r / 28) * size;
    const h = size / 28;
    albCtx.fillStyle = r % 2 === 0 ? '#e3777c' : '#cf5f65';
    albCtx.fillRect(0, y + 1, size, h - 2);
    albCtx.fillStyle = '#a8444a';
    albCtx.fillRect(0, y, size, 1.5);

    bmpCtx.fillStyle = '#c8c8c8';
    bmpCtx.fillRect(0, y + 2, size, h - 3);
    bmpCtx.fillStyle = '#383838';
    bmpCtx.fillRect(0, y, size, 2);
  }

  return {
    map: finishTexture(albC, true, 1, 1),
    bumpMap: finishTexture(bmpC, false, 1, 1),
  };
}

function createIrisTexture() {
  const size = 256;
  const c = makeCanvas(size, size);
  const ctx = c.getContext('2d');
  const cx = size / 2;
  const cy = size / 2;

  // Outer dark scleral limbal ring
  ctx.fillStyle = '#1b0d06';
  ctx.fillRect(0, 0, size, size);

  const grad = ctx.createRadialGradient(cx, cy, size * 0.16, cx, cy, size * 0.48);
  grad.addColorStop(0.0, '#ffb703');
  grad.addColorStop(0.35, '#fb8500');
  grad.addColorStop(0.78, '#e85d04');
  grad.addColorStop(0.93, '#9d0208');
  grad.addColorStop(1.0, '#1e0b05');
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(cx, cy, size * 0.48, 0, Math.PI * 2);
  ctx.fill();

  // Radial iris fibers
  const rng = mulberry32(9911);
  for (let i = 0; i < 140; i++) {
    const a = (i / 140) * Math.PI * 2;
    const rIn = size * (0.17 + rng() * 0.04);
    const rOut = size * (0.42 + rng() * 0.05);
    ctx.strokeStyle = i % 2 === 0 ? 'rgba(255, 224, 110, 0.36)' : 'rgba(140, 35, 5, 0.34)';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(a) * rIn, cy + Math.sin(a) * rIn);
    ctx.lineTo(cx + Math.cos(a + 0.03) * rOut, cy + Math.sin(a + 0.03) * rOut);
    ctx.stroke();
  }

  // Deep black pupil
  ctx.fillStyle = '#050507';
  ctx.beginPath();
  ctx.arc(cx, cy, size * 0.195, 0, Math.PI * 2);
  ctx.fill();

  return finishTexture(c, true, 1, 1);
}

function createWoodTextures() {
  const size = 512;
  const albC = makeCanvas(size, size);
  const rghC = makeCanvas(size, size);
  const bmpC = makeCanvas(size, size);
  const albCtx = albC.getContext('2d');
  const rghCtx = rghC.getContext('2d');
  const bmpCtx = bmpC.getContext('2d');

  const albImg = albCtx.createImageData(size, size);
  const rghImg = rghCtx.createImageData(size, size);
  const bmpImg = bmpCtx.createImageData(size, size);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const warp = fbm2D(x * 0.008, y * 0.035, 3, 555) * 14;
      const ring = Math.sin((y * 0.18 + warp)) * 0.5 + 0.5;
      const fiber = fbm2D(x * 0.09, y * 0.45, 3, 777);

      const lum = ring * 0.65 + fiber * 0.35;
      albImg.data[idx] = clamp(128 + lum * 58, 0, 255);
      albImg.data[idx + 1] = clamp(82 + lum * 44, 0, 255);
      albImg.data[idx + 2] = clamp(46 + lum * 28, 0, 255);
      albImg.data[idx + 3] = 255;

      const r = clamp(120 + (1 - lum) * 75, 0, 255);
      rghImg.data[idx] = rghImg.data[idx + 1] = rghImg.data[idx + 2] = r;
      rghImg.data[idx + 3] = 255;

      const b = clamp(100 + lum * 75, 0, 255);
      bmpImg.data[idx] = bmpImg.data[idx + 1] = bmpImg.data[idx + 2] = b;
      bmpImg.data[idx + 3] = 255;
    }
  }

  albCtx.putImageData(albImg, 0, 0);
  rghCtx.putImageData(rghImg, 0, 0);
  bmpCtx.putImageData(bmpImg, 0, 0);

  return {
    map: finishTexture(albC, true, 1, 1),
    roughnessMap: finishTexture(rghC, false, 1, 1),
    bumpMap: finishTexture(bmpC, false, 1, 1),
  };
}

function createCastIronTextures() {
  const size = 256;
  const bmpC = makeCanvas(size, size);
  const rghC = makeCanvas(size, size);
  const bmpCtx = bmpC.getContext('2d');
  const rghCtx = rghC.getContext('2d');
  const bmpImg = bmpCtx.createImageData(size, size);
  const rghImg = rghCtx.createImageData(size, size);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const n = fbm2D(x * 0.16, y * 0.16, 4, 808);
      const b = clamp(96 + n * 72, 0, 255);
      const r = clamp(115 + (1 - n) * 65, 0, 255);
      bmpImg.data[idx] = bmpImg.data[idx + 1] = bmpImg.data[idx + 2] = b;
      bmpImg.data[idx + 3] = 255;
      rghImg.data[idx] = rghImg.data[idx + 1] = rghImg.data[idx + 2] = r;
      rghImg.data[idx + 3] = 255;
    }
  }
  bmpCtx.putImageData(bmpImg, 0, 0);
  rghCtx.putImageData(rghImg, 0, 0);
  return {
    bumpMap: finishTexture(bmpC, false, 2, 2),
    roughnessMap: finishTexture(rghC, false, 2, 2),
  };
}

function createBioLabSuitTexture() {
  const size = 512;
  const c = makeCanvas(size, size);
  const ctx = c.getContext('2d');

  // Sky-blue vinyl collectible tracksuit albedo
  const g = ctx.createLinearGradient(0, 0, 0, size);
  g.addColorStop(0, '#56b4e9');
  g.addColorStop(0.5, '#43a5de');
  g.addColorStop(1, '#348ec5');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);

  // Sport tracksuit side racing stripes (u = 0 and u = 0.5 are sides, u = 0.25 is front chest in LatheGeometry!)
  // Wait: in LatheGeometry, phi=0 is +X, phi=PI/2 is +Z (front facing camera!).
  // With u = phi / (2*PI), front (+Z) is u = 0.75 or u = 0.25 depending on Lathe winding.
  // Let's check Three.js LatheGeometry:
  // x = sin(phi) * r, z = cos(phi) * r! Wait: at phi = 0, x = 0, z = +r (+Z, directly facing camera!), and u = 0 / 1!
  // Wait: if u = 0/1 is at +Z, wrapping text across u = 0 would split the word!
  // If we rotate the torso mesh by `rotation.y = Math.PI`, then phi = PI (u = 0.5, dead center of the canvas!) faces +Z directly toward the camera!
  // Let's put the front zipper and "BIO-LAB" chest lettering right around x = size * 0.5 (u = 0.5)!

  // White athletic side stripes at u = 0.25 and u = 0.75
  ctx.fillStyle = '#eef7fc';
  ctx.fillRect(size * 0.235, 30, size * 0.03, size - 60);
  ctx.fillRect(size * 0.735, 30, size * 0.03, size - 60);

  // Ribbed navy collar & waist trim (v=1 top, v=0 bottom in LatheGeometry)
  ctx.fillStyle = '#1b3b5a';
  ctx.fillRect(0, 0, size, 34);
  ctx.fillRect(0, size - 36, size, 36);

  // Center front subtle zipper seam
  ctx.strokeStyle = 'rgba(20, 52, 82, 0.50)';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(size * 0.5, 36);
  ctx.lineTo(size * 0.5, size * 0.36);
  ctx.moveTo(size * 0.5, size * 0.56);
  ctx.lineTo(size * 0.5, size - 36);
  ctx.stroke();

  // Crisp dark-navy rounded badge centered cleanly across front chest
  const bx = size * 0.32;
  const by = size * 0.38;
  const bw = size * 0.36;
  const bh = size * 0.16;
  ctx.fillStyle = '#132a42';
  ctx.beginPath();
  ctx.roundRect(bx, by, bw, bh, 16);
  ctx.fill();
  ctx.strokeStyle = '#ffd166';
  ctx.lineWidth = 3.5;
  ctx.stroke();

  ctx.fillStyle = '#ffffff';
  ctx.font = '900 36px "Inter", "Segoe UI", Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('BIO-LAB', size * 0.5, by + bh * 0.53);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

function createFoliageTextures() {
  const size = 256;
  const albC = makeCanvas(size, size);
  const bmpC = makeCanvas(size, size);
  const albCtx = albC.getContext('2d');
  const bmpCtx = bmpC.getContext('2d');

  const g = albCtx.createLinearGradient(0, size, 0, 0);
  g.addColorStop(0, '#2b5e28');
  g.addColorStop(0.55, '#3e7c34');
  g.addColorStop(1, '#5ca146');
  albCtx.fillStyle = g;
  albCtx.fillRect(0, 0, size, size);

  bmpCtx.fillStyle = '#808080';
  bmpCtx.fillRect(0, 0, size, size);

  // Central leaf midrib & lateral veins
  albCtx.strokeStyle = 'rgba(165, 218, 120, 0.45)';
  albCtx.lineWidth = 5;
  albCtx.beginPath();
  albCtx.moveTo(size * 0.5, size);
  albCtx.lineTo(size * 0.5, 16);
  albCtx.stroke();

  bmpCtx.strokeStyle = '#dcdcdc';
  bmpCtx.lineWidth = 6;
  bmpCtx.beginPath();
  bmpCtx.moveTo(size * 0.5, size);
  bmpCtx.lineTo(size * 0.5, 16);
  bmpCtx.stroke();

  for (let i = 1; i <= 6; i++) {
    const y = size - (i / 7) * size * 0.85;
    albCtx.lineWidth = 2.5;
    bmpCtx.lineWidth = 3;
    for (const dir of [-1, 1]) {
      albCtx.beginPath();
      albCtx.moveTo(size * 0.5, y);
      albCtx.quadraticCurveTo(size * 0.5 + dir * 45, y - 12, size * 0.5 + dir * 92, y - 34);
      albCtx.stroke();

      bmpCtx.beginPath();
      bmpCtx.moveTo(size * 0.5, y);
      bmpCtx.quadraticCurveTo(size * 0.5 + dir * 45, y - 12, size * 0.5 + dir * 92, y - 34);
      bmpCtx.stroke();
    }
  }

  return {
    map: finishTexture(albC, true, 1, 1),
    bumpMap: finishTexture(bmpC, false, 1, 1),
  };
}

function createBeltTextures() {
  const size = 512;
  const albC = makeCanvas(size, size);
  const bmpC = makeCanvas(size, size);
  const albCtx = albC.getContext('2d');
  const bmpCtx = bmpC.getContext('2d');

  albCtx.fillStyle = '#262b33';
  albCtx.fillRect(0, 0, size, size);
  bmpCtx.fillStyle = '#707070';
  bmpCtx.fillRect(0, 0, size, size);

  const slats = 16;
  const pitch = size / slats;
  for (let i = 0; i < slats; i++) {
    const x = i * pitch;
    const g = albCtx.createLinearGradient(x, 0, x + pitch, 0);
    g.addColorStop(0.0, '#16191e');
    g.addColorStop(0.15, '#353c47');
    g.addColorStop(0.5, '#2e3540');
    g.addColorStop(0.85, '#3b4350');
    g.addColorStop(1.0, '#14171c');
    albCtx.fillStyle = g;
    albCtx.fillRect(x, 0, pitch, size);

    // Subtle yellow-gold calibration tick along near edge of every 4th slat
    if (i % 4 === 0) {
      albCtx.fillStyle = '#eab308';
      albCtx.fillRect(x + 6, size - 26, pitch - 12, 12);
      albCtx.fillRect(x + 6, 14, pitch - 12, 12);
    }

    bmpCtx.fillStyle = '#d0d0d0';
    bmpCtx.fillRect(x + 4, 0, pitch - 8, size);
    bmpCtx.fillStyle = '#252525';
    bmpCtx.fillRect(x, 0, 4, size);
  }

  return {
    map: finishTexture(albC, true, 1, 1),
    bumpMap: finishTexture(bmpC, false, 1, 1),
  };
}

function createRoofShingleTextures() {
  const size = 512;
  const albC = makeCanvas(size, size);
  const bmpC = makeCanvas(size, size);
  const albCtx = albC.getContext('2d');
  const bmpCtx = bmpC.getContext('2d');

  albCtx.fillStyle = '#6c4d43';
  albCtx.fillRect(0, 0, size, size);
  bmpCtx.fillStyle = '#808080';
  bmpCtx.fillRect(0, 0, size, size);

  const rng = mulberry32(3131);
  const rows = 12;
  const cols = 10;
  const rh = size / rows;
  const cw = size / cols;
  for (let r = 0; r < rows; r++) {
    const off = (r % 2) * cw * 0.5;
    for (let c = -1; c <= cols; c++) {
      const v = Math.floor((rng() - 0.5) * 22);
      albCtx.fillStyle = `rgb(${114 + v}, ${76 + v}, ${65 + v})`;
      albCtx.fillRect(c * cw + off + 2, r * rh + 2, cw - 4, rh - 4);
      bmpCtx.fillStyle = '#c8c8c8';
      bmpCtx.fillRect(c * cw + off + 2, r * rh + 3, cw - 4, rh - 5);
    }
  }
  return {
    map: finishTexture(albC, true, 3, 2),
    bumpMap: finishTexture(bmpC, false, 3, 2),
  };
}

function createSkyDomeTexture() {
  const w = 1024;
  const h = 512;
  const c = makeCanvas(w, h);
  const ctx = c.getContext('2d');

  const skyGrad = ctx.createLinearGradient(0, 0, 0, h);
  skyGrad.addColorStop(0.0, '#2e77c7');
  skyGrad.addColorStop(0.35, '#5ca3e6');
  skyGrad.addColorStop(0.66, '#9fd0f7');
  skyGrad.addColorStop(0.84, '#dfeffc');
  skyGrad.addColorStop(1.0, '#f3efe4');
  ctx.fillStyle = skyGrad;
  ctx.fillRect(0, 0, w, h);

  // Soft sunlit cumulus clouds
  const rng = mulberry32(2026);
  for (let cl = 0; cl < 18; cl++) {
    const cx = rng() * w;
    const cy = h * (0.28 + rng() * 0.38);
    const baseR = 34 + rng() * 56;
    for (let p = 0; p < 9; p++) {
      const px = cx + (p - 4) * baseR * 0.45 + (rng() - 0.5) * 18;
      const py = cy - Math.sin((p / 8) * Math.PI) * baseR * 0.35 + (rng() - 0.5) * 12;
      const pr = baseR * (0.55 + Math.sin((p / 8) * Math.PI) * 0.55);
      const cg = ctx.createRadialGradient(px, py - pr * 0.25, pr * 0.1, px, py, pr);
      cg.addColorStop(0, 'rgba(255, 254, 250, 0.72)');
      cg.addColorStop(0.55, 'rgba(244, 249, 255, 0.38)');
      cg.addColorStop(1, 'rgba(220, 238, 252, 0.0)');
      ctx.fillStyle = cg;
      ctx.beginPath();
      ctx.arc(px, py, pr, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function createProceduralEnvironment(renderer) {
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();

  const envScene = new THREE.Scene();
  const domePts = [];
  for (let i = 0; i <= 20; i++) {
    const a = (i / 20) * Math.PI;
    domePts.push(new THREE.Vector2(Math.sin(a) * 20, -Math.cos(a) * 20));
  }
  const domeGeom = new THREE.LatheGeometry(domePts, 32);

  const envCanvas = makeCanvas(512, 256);
  const ctx = envCanvas.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 0, 256);
  g.addColorStop(0.0, '#4f9cf0');
  g.addColorStop(0.45, '#a8d5ff');
  g.addColorStop(0.52, '#fff5dc');
  g.addColorStop(0.62, '#4d7c42'); // Foliage horizon bounce
  g.addColorStop(1.0, '#d6c3a5');  // Warm sandstone ground bounce
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 512, 256);

  // Bright solar highlight + secondary catchlight panel for crisp eye speculars & neck iridescence
  const sunG = ctx.createRadialGradient(360, 68, 2, 360, 68, 42);
  sunG.addColorStop(0, '#ffffff');
  sunG.addColorStop(0.3, '#fff6d6');
  sunG.addColorStop(1, 'rgba(255,246,214,0)');
  ctx.fillStyle = sunG;
  ctx.fillRect(300, 15, 120, 110);

  const catchG = ctx.createRadialGradient(145, 86, 2, 145, 86, 28);
  catchG.addColorStop(0, '#ffffff');
  catchG.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = catchG;
  ctx.fillRect(110, 52, 70, 70);

  const envTex = new THREE.CanvasTexture(envCanvas);
  envTex.colorSpace = THREE.SRGBColorSpace;
  const domeMesh = new THREE.Mesh(
    domeGeom,
    new THREE.MeshBasicMaterial({ map: envTex, side: THREE.BackSide })
  );
  envScene.add(domeMesh);

  const rt = pmrem.fromScene(envScene, 0.02);
  pmrem.dispose();
  domeGeom.dispose();
  envTex.dispose();
  return rt.texture;
}

// ============================================================================
// DETERMINISTIC 240Hz BIOMECHANICAL KINEMATICS PRE-INTEGRATOR (0.0s .. 32.5s)
// ============================================================================
const KIN_RATE = 240;
const KIN_STEPS = Math.round(TOTAL_DURATION * KIN_RATE) + 1;
const STRIDE_PER_STEP = 0.175; // meters per single foot step (0.35m full left+right cycle)
const TREADMILL_BELT_SPEED = 0.30; // m/s backward when running

const kinTable = new Array(KIN_STEPS);
const footstepEvents = []; // { time, foot: 'L'|'R', x, onBelt }

function buildDeterministicKinematics() {
  // We design the gait phase u(t) (1.0 = one single foot step; 2.0 = full L+R stride)
  // so that:
  // - Beat 1 (0..3s): crisp natural walking (~1.72 steps/sec, v ≈ 0.30 m/s)
  // - Beat 2 (3..5s): 0.65x subtle slow-motion emphasis (~1.12 steps/sec)
  //   landing cleanly at an integer step boundary right at t = 4.96s!
  // - Beat 3 (5.0..9.0s): Slow-motion Hold Phase dissection!
  //   From t = 4.96s to t = 9.00s, step phase advances across the 70% Hold Phase (frac 0.0 -> 0.70),
  //   keeping headWorldX 100% FROZEN at anchor1X while bodyWorldX glides forward +0.175m!
  // - Beat 4 (9.0..12.0s): Rapid Thrust Phase fires at t = 9.00s..9.72s (frac 0.70 -> 1.00),
  //   lunging headWorldX forward by +0.175m to anchor2X! Then holds cleanly at anchor2X (9.72s..10.95s)
  //   and resumes smooth natural walking rate into Beat 5!
  // - Beat 5 (12..16s): Brisk natural walking (~1.68 steps/sec) toward treadmill ramp
  // - Beat 6 (16..19s): Pigeon walks up entry ramp onto treadmill deck (x ≈ 1.93m) as belt absorbs speed
  // - Beat 7 & 8 (19..26s): Pigeon steps steadily at 1.71 steps/sec on belt (worldSpeed = 0, bobAmp = 0!)
  // - Beat 9 (26..32.5s): Belt slows / pigeon advances off exit ramp onto right patio tiles,
  //   immediately resuming 100% classic hold-and-thrust head bobbing as it exits frame right!

  const dt = 1 / KIN_RATE;

  // Step 1: Build exact step-phase trajectory stepCoord(t)
  const stepCoords = new Float64Array(KIN_STEPS);

  // Keyframe anchors for stepCoord at key beat transitions for mathematical exactness:
  // t=0.00 -> 0.15
  // t=3.00 -> 5.30  (rate ~1.717 steps/s)
  // t=4.96 -> 7.00  (exact integer step start for Beat 3 Hold Phase! rate ~0.87 -> 0.65x feel)
  // t=9.00 -> 7.70  (end of 70% Hold Phase across Beat 3!)
  // t=9.72 -> 8.00  (end of 30% Rapid Thrust Phase at start of Beat 4!)
  // t=10.95 -> 8.70 (hold at new anchor2X so viewer sees new anchor lock!)
  // t=11.35 -> 9.00 (second quick thrust)
  // t=16.00 -> 16.80 (rate ~1.68 steps/s across Beat 5)
  // t=18.85 -> 21.45 (climbs ramp onto treadmill center x ≈ 1.93m!)
  // t=26.20 -> 34.05 (walks in place on treadmill at 1.714 steps/s)
  // t=32.50 -> 44.85 (walks down exit ramp and struts off right at 1.714 steps/s)

  const phaseAnchors = [
    { t: 0.00, u: 0.15 },
    { t: 3.00, u: 5.30 },
    { t: 4.96, u: 7.00 },
    { t: 9.00, u: 7.70 },
    { t: 9.72, u: 8.00 },
    { t: 10.95, u: 8.70 },
    { t: 11.38, u: 9.00 },
    { t: 16.00, u: 16.75 },
    { t: 18.85, u: 21.35 },
    { t: 26.20, u: 33.95 },
    { t: 32.50, u: 44.80 },
  ];

  // Evaluate piecewise monotone C1 Hermite spline across phaseAnchors
  const nA = phaseAnchors.length;
  const slopes = new Array(nA);
  const secants = new Array(nA - 1);
  for (let i = 0; i < nA - 1; i++) {
    secants[i] = (phaseAnchors[i + 1].u - phaseAnchors[i].u) / (phaseAnchors[i + 1].t - phaseAnchors[i].t);
  }
  slopes[0] = secants[0];
  slopes[nA - 1] = secants[nA - 2];
  for (let i = 1; i < nA - 1; i++) {
    slopes[i] = 0.5 * (secants[i - 1] + secants[i]);
    // Fritsch-Carlson monotone clamp
    if (secants[i - 1] * secants[i] <= 0) {
      slopes[i] = 0;
    } else {
      const maxS = 2.6 * Math.min(secants[i - 1], secants[i]);
      if (slopes[i] > maxS) slopes[i] = maxS;
    }
  }
  // Keep Beat 3 Hold (4.96..9.00) linear-steady and Beat 4 Thrust (9.00..9.72) crisp!
  slopes[2] = secants[2];
  slopes[3] = secants[2] * 1.1;
  slopes[4] = secants[4];

  function evalStepCoord(t) {
    if (t <= phaseAnchors[0].t) return phaseAnchors[0].u;
    if (t >= phaseAnchors[nA - 1].t) return phaseAnchors[nA - 1].u;
    let seg = 0;
    while (seg < nA - 2 && t > phaseAnchors[seg + 1].t) seg++;
    const t0 = phaseAnchors[seg].t;
    const t1 = phaseAnchors[seg + 1].t;
    const h = t1 - t0;
    const s = (t - t0) / h;
    const h00 = 2 * s * s * s - 3 * s * s + 1;
    const h10 = s * s * s - 2 * s * s + s;
    const h01 = -2 * s * s * s + 3 * s * s;
    const h11 = s * s * s - s * s;
    return (
      h00 * phaseAnchors[seg].u +
      h10 * h * slopes[seg] +
      h01 * phaseAnchors[seg + 1].u +
      h11 * h * slopes[seg + 1]
    );
  }

  for (let i = 0; i < KIN_STEPS; i++) {
    stepCoords[i] = evalStepCoord(i * dt);
  }

  // Step 2: Integrate torso world X, belt scroll distance, and head-bobbing state
  let bodyX = -1.68; // Starting patio X at t = 0
  let beltScroll = 0;

  // Compute bodyX forward so we know exact treadmill entry/dwell/exit
  const bodyXs = new Float64Array(KIN_STEPS);
  const beltSpeeds = new Float64Array(KIN_STEPS);
  const beltScrolls = new Float64Array(KIN_STEPS);
  const bobWeights = new Float64Array(KIN_STEPS);

  bodyXs[0] = bodyX;
  for (let i = 1; i < KIN_STEPS; i++) {
    const t = i * dt;
    const du = stepCoords[i] - stepCoords[i - 1];
    const footAdvance = du * STRIDE_PER_STEP;

    // Treadmill belt runs smoothly from t=15.5s, holds full speed while pigeon is on deck (t <= 26.15s),
    // then smoothly winds down at t=26.15..27.25s so the pigeon walks off the exit ramp onto the tiles!
    const beltActive =
      smoothstep(15.0, 16.4, t) * (1.0 - smoothstep(26.10, 27.15, t));
    const currentBeltSpeed = TREADMILL_BELT_SPEED * beltActive;
    beltSpeeds[i] = currentBeltSpeed;
    beltScroll += currentBeltSpeed * dt;
    beltScrolls[i] = beltScroll;

    // When the pigeon is on the treadmill belt (x near 1.93m during t ∈ [18.4, 26.25]),
    // backward belt motion cancels forward walking progression cleanly!
    const onDeckTime = smoothstep(18.25, 18.95, t) * (1.0 - smoothstep(26.10, 26.75, t));
    const contactW = Math.max(onDeckTime, getBeltContactWeight(bodyX) * beltActive * 0.92);

    // Gentle centering servo onto x = 1.93m during treadmill dwell (Beats 7 & 8)
    const dwellLock = smoothstep(18.75, 19.25, t) * (1.0 - smoothstep(25.95, 26.30, t));
    let dx = footAdvance * (1.0 - onDeckTime);
    if (dwellLock > 0.001) {
      dx = lerp(dx, (1.93 - bodyX) * 4.0 * dt, dwellLock);
    }

    bodyX += dx;
    bodyXs[i] = bodyX;

    // Head-bobbing weight: 1.0 when advancing over world ground, 0.0 on stationary treadmill walk!
    const bobW = 1.0 - smoothstep(18.25, 18.95, t) * (1.0 - smoothstep(26.20, 26.95, t));
    bobWeights[i] = clamp(bobW, 0, 1);
  }
  bobWeights[0] = 1.0;

  // Step 3: Exact world-locked Head X trajectory during hold-and-thrust!
  // Notice: for every integer step index k = floor(u), frac = u - k:
  // - For frac ∈ [0.0, 0.70] (70% Hold Phase): head stays locked at the step's anchor X!
  // - For frac ∈ (0.70, 1.00] (30% Thrust Phase): head lunges smoothly to the next step's anchor X!
  // Let's determine each integer step's world anchor X directly from bodyXs at the midpoint of that step's hold!
  const maxStepInt = Math.ceil(stepCoords[KIN_STEPS - 1]) + 2;
  const stepHoldTimes = new Float64Array(maxStepInt + 1);
  let searchIdx = 0;
  for (let k = 0; k <= maxStepInt; k++) {
    const targetU = k + 0.35; // Midpoint of hold phase (0..0.70)
    while (searchIdx < KIN_STEPS - 1 && stepCoords[searchIdx] < targetU) {
      searchIdx++;
    }
    stepHoldTimes[k] = searchIdx;
  }

  const NEUTRAL_NECK_OFFSET_X = 0.082; // Neutral head X ahead of torso center

  function getAnchorHeadXForStep(k) {
    const idx = clamp(Math.round(stepHoldTimes[k]), 0, KIN_STEPS - 1);
    // At the midpoint of the hold phase, neck is centered at neutral offset ahead of torso
    return bodyXs[idx] + NEUTRAL_NECK_OFFSET_X;
  }

  // Record exact Beat 3 & Beat 4 world anchors (k = 7 and k = 8) for HUD telemetry!
  const beat3AnchorX = getAnchorHeadXForStep(7);
  const beat4AnchorX = getAnchorHeadXForStep(8);

  // Step 4: Exact zero-slip left & right foot trajectories!
  // Left foot steps on even integer intervals (stance: u mod 2 ∈ [0.0, 1.18], swing: [1.18, 2.0))
  // Right foot is 1.0 step (180 degrees) out of phase!
  // Let's track stance plant X dynamically so feet NEVER slide on tiles OR scrolling treadmill belt!
  function buildFootTrack(phaseOffset, footLabel) {
    const footX = new Float64Array(KIN_STEPS);
    const footY = new Float64Array(KIN_STEPS);
    const footLift = new Float64Array(KIN_STEPS);
    const stanceFlag = new Uint8Array(KIN_STEPS);

    const STANCE_FRAC = 0.60; // 60% of full 2-step gait cycle is stance (double-support overlap!)
    // Step 4a: First find every touchdown index so swing can aim smoothly at the exact next touchdown X!
    const cycleValues = new Float64Array(KIN_STEPS);
    for (let i = 0; i < KIN_STEPS; i++) {
      cycleValues[i] = (stepCoords[i] + phaseOffset) * 0.5;
    }

    const touchdowns = []; // { idx, cycleInt, plantX }
    let prevCycleInt = Math.floor(cycleValues[0]);
    // Initial plant position
    touchdowns.push({
      idx: 0,
      cycleInt: prevCycleInt,
      plantX: bodyXs[0] + 0.02,
    });

    for (let i = 1; i < KIN_STEPS; i++) {
      const cInt = Math.floor(cycleValues[i]);
      if (cInt > prevCycleInt) {
        // Foot touches down slightly ahead of current hip (+0.088m half-stride reach)
        const reach = 0.086;
        const plantX = bodyXs[i] + reach;
        touchdowns.push({ idx: i, cycleInt: cInt, plantX });
        const tSec = i * dt;
        footstepEvents.push({
          time: Number(tSec.toFixed(4)),
          foot: footLabel,
          x: Number(plantX.toFixed(3)),
          onBelt: getBeltContactWeight(plantX) > 0.4 && beltSpeeds[i] > 0.05,
        });
        prevCycleInt = cInt;
      }
    }

    // Step 4b: Forward pass simulating exact planted foot transport (zero slip!) and smooth cycloid swing!
    let tdPtr = 0;
    let currentGroundX = touchdowns[0].plantX;
    let swingStartX = currentGroundX;

    for (let i = 0; i < KIN_STEPS; i++) {
      const cyc = cycleValues[i];
      const cInt = Math.floor(cyc);
      const frac = cyc - cInt;

      while (tdPtr + 1 < touchdowns.length && touchdowns[tdPtr + 1].idx <= i) {
        tdPtr++;
        currentGroundX = touchdowns[tdPtr].plantX;
      }

      if (frac <= STANCE_FRAC) {
        // Stance phase: foot is planted firmly on the surface!
        // If on patio/ramp, beltW = 0 => dx = 0.0000 (rock-solid plant!).
        // If on moving treadmill belt, foot travels backward at exact -beltSpeed * dt!
        if (i > 0 && touchdowns[tdPtr].idx < i) {
          const beltW = getBeltContactWeight(currentGroundX);
          currentGroundX -= beltSpeeds[i] * beltW * dt;
        }
        footX[i] = currentGroundX;
        footLift[i] = 0;
        footY[i] = getSurfaceHeight(currentGroundX);
        stanceFlag[i] = 1;
        swingStartX = currentGroundX;
      } else {
        // Swing phase: lift smoothly from swingStartX to exact next touchdown plantX!
        const s = (frac - STANCE_FRAC) / (1.0 - STANCE_FRAC);
        const nextPlantX =
          tdPtr + 1 < touchdowns.length
            ? touchdowns[tdPtr + 1].plantX
            : bodyXs[i] + 0.086;

        const smoothS = smootherstep(0, 1, s);
        const fx = lerp(swingStartX, nextPlantX, smoothS);
        const arcLift = Math.sin(Math.PI * Math.pow(s, 0.88)) * 0.034;
        footX[i] = fx;
        footLift[i] = arcLift;
        footY[i] = getSurfaceHeight(fx) + arcLift;
        stanceFlag[i] = 0;
      }
    }

    return { footX, footY, footLift, stanceFlag };
  }

  const leftTrack = buildFootTrack(0.0, 'L');
  const rightTrack = buildFootTrack(1.0, 'R');
  footstepEvents.sort((a, b) => a.time - b.time);

  // Step 5: Assemble complete kinematic snapshot at every 240Hz sample
  for (let i = 0; i < KIN_STEPS; i++) {
    const t = i * dt;
    const u = stepCoords[i];
    const k = Math.floor(u);
    const frac = u - k; // 0..1 within current single-foot step

    const bx = bodyXs[i];
    const groundY = getSurfaceHeight(bx);
    const slopeAngle = getSurfaceSlopeAngle(bx);

    // Subtle torso walking bob (2 cycles per full stride = 1 per step)
    const walkBounce = Math.sin(frac * Math.PI * 2 - 0.6) * 0.0045;
    const breath = Math.sin(t * 3.4) * 0.0015;
    const torsoY = groundY + 0.168 + walkBounce + breath;

    // Head-bobbing calculation (70% Hold, 30% Thrust)
    const anchorA = getAnchorHeadXForStep(k);
    const anchorB = getAnchorHeadXForStep(k + 1);
    let bobbingHeadX;
    let isHoldPhase = true;
    let thrustProgress = 0;

    if (frac <= 0.70) {
      bobbingHeadX = anchorA;
      isHoldPhase = true;
      thrustProgress = 0;
    } else {
      thrustProgress = smootherstep(0.70, 1.0, frac);
      bobbingHeadX = lerp(anchorA, anchorB, thrustProgress);
      isHoldPhase = false;
    }

    const steadyHeadX = bx + NEUTRAL_NECK_OFFSET_X;
    const bobW = bobWeights[i];
    const headX = lerp(steadyHeadX, bobbingHeadX, bobW);

    // Head Y: during hold phase on level patio, head Y is also stabilized!
    const anchorSurfY = getSurfaceHeight(lerp(bx, headX - NEUTRAL_NECK_OFFSET_X, bobW));
    const steadyHeadY = groundY + 0.278 + breath * 0.4;
    const bobbingHeadY = anchorSurfY + 0.278 + (isHoldPhase ? 0 : Math.sin(thrustProgress * Math.PI) * 0.003);
    const headY = lerp(steadyHeadY, bobbingHeadY, bobW);

    kinTable[i] = {
      t,
      u,
      stepIndex: k,
      stepFrac: frac,
      isHoldPhase,
      thrustProgress,
      bobWeight: bobW,
      bodyX: bx,
      bodyY: torsoY,
      groundY,
      slopeAngle,
      headX,
      headY,
      beltSpeed: beltSpeeds[i],
      beltScroll: beltScrolls[i],
      leftX: leftTrack.footX[i],
      leftY: leftTrack.footY[i],
      leftLift: leftTrack.footLift[i],
      leftStance: leftTrack.stanceFlag[i],
      rightX: rightTrack.footX[i],
      rightY: rightTrack.footY[i],
      rightLift: rightTrack.footLift[i],
      rightStance: rightTrack.stanceFlag[i],
      beat3AnchorX,
      beat4AnchorX,
    };
  }
}

function sampleKinematics(timeSec) {
  const clamped = clamp(timeSec, 0, TOTAL_DURATION);
  const exact = clamped * KIN_RATE;
  const i0 = Math.min(KIN_STEPS - 1, Math.floor(exact));
  const i1 = Math.min(KIN_STEPS - 1, i0 + 1);
  const f = exact - i0;
  const a = kinTable[i0];
  const b = kinTable[i1];
  if (f === 0 || i0 === i1) return a;

  return {
    t: clamped,
    u: lerp(a.u, b.u, f),
    stepIndex: a.stepIndex,
    stepFrac: lerp(a.stepFrac, b.stepFrac >= a.stepFrac ? b.stepFrac : b.stepFrac + 1, f) % 1,
    isHoldPhase: a.isHoldPhase,
    thrustProgress: lerp(a.thrustProgress, b.thrustProgress, f),
    bobWeight: lerp(a.bobWeight, b.bobWeight, f),
    bodyX: lerp(a.bodyX, b.bodyX, f),
    bodyY: lerp(a.bodyY, b.bodyY, f),
    groundY: lerp(a.groundY, b.groundY, f),
    slopeAngle: lerp(a.slopeAngle, b.slopeAngle, f),
    headX: lerp(a.headX, b.headX, f),
    headY: lerp(a.headY, b.headY, f),
    beltSpeed: lerp(a.beltSpeed, b.beltSpeed, f),
    beltScroll: lerp(a.beltScroll, b.beltScroll, f),
    leftX: lerp(a.leftX, b.leftX, f),
    leftY: lerp(a.leftY, b.leftY, f),
    leftLift: lerp(a.leftLift, b.leftLift, f),
    leftStance: a.leftStance,
    rightX: lerp(a.rightX, b.rightX, f),
    rightY: lerp(a.rightY, b.rightY, f),
    rightLift: lerp(a.rightLift, b.rightLift, f),
    rightStance: a.rightStance,
    beat3AnchorX: a.beat3AnchorX,
    beat4AnchorX: a.beat4AnchorX,
  };
}

// ============================================================================
// CAPTION CUES (EXACT NARRATION TIMESTAMPS & GOLD UNDERLINED EMPHASIS WORDS)
// ============================================================================
const CAPTION_CUES = [
  {
    start: 0.05,
    end: 2.96,
    text: 'At first glance, it seems like a walking pigeon is jerking its head BACKWARD.',
    highlights: ['BACKWARD.'],
  },
  {
    start: 3.04,
    end: 4.96,
    text: 'Instead, keep your eyes locked on its GAZE.',
    highlights: ['GAZE.'],
  },
  {
    start: 5.04,
    end: 8.96,
    text: 'For a brief instant, the head freezes in ONE EXACT SPOT while the rest of the body glides smoothly underneath.',
    highlights: ['ONE', 'EXACT', 'SPOT'],
  },
  {
    start: 9.04,
    end: 11.96,
    text: 'Then, in a split second, the neck lunges FORWARD, establishing a fresh anchor point.',
    highlights: ['FORWARD,'],
  },
  {
    start: 12.04,
    end: 15.96,
    text: 'This rapid pause-and-lunge rhythm works like an OPTICAL STABILIZER, preventing motion blur while the bird is on the move.',
    highlights: ['OPTICAL', 'STABILIZER,'],
  },
  {
    start: 16.04,
    end: 18.96,
    text: 'Watch what happens when you transfer that same pigeon onto a moving TREADMILL.',
    highlights: ['TREADMILL.'],
  },
  {
    start: 19.04,
    end: 21.96,
    text: 'Its feet continue stepping, yet the head-bobbing STOPS COMPLETELY.',
    highlights: ['STOPS', 'COMPLETELY.'],
  },
  {
    start: 22.04,
    end: 25.96,
    text: "Because the bird isn't advancing through space, the scenery around it REMAINS STATIONARY on its retina.",
    highlights: ['REMAINS', 'STATIONARY'],
  },
  {
    start: 26.04,
    end: 32.15,
    text: "What looks like an awkward strut is actually nature's way of giving a pigeon a STEADY, BLUR-FREE picture of its surroundings.",
    highlights: ['STEADY,', 'BLUR-FREE'],
  },
];

// ============================================================================
// THREE.JS SCENE CONSTRUCTION
// ============================================================================
const container = document.getElementById('webgl-container');
const hudCanvas = document.getElementById('hud-canvas');
const hudCtx = hudCanvas.getContext('2d');

const renderer = new THREE.WebGLRenderer({
  antialias: true,
  powerPreference: 'high-performance',
  preserveDrawingBuffer: true,
});
renderer.setPixelRatio(1);
renderer.setSize(WIDTH, HEIGHT);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.06;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
container.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x9fd0f7); // safety fill so no pixel can ever render black behind the sky dome
scene.fog = new THREE.FogExp2(0xdcebf7, 0.018);

const envMap = createProceduralEnvironment(renderer);
scene.environment = envMap;
scene.environmentIntensity = 0.85;

const camera = new THREE.PerspectiveCamera(36, WIDTH / HEIGHT, 0.08, 65);
camera.layers.enable(0);

// Dedicated stabilized First-Person Retina Camera for Beat 5 PiP lens
const RETINA_RES = 380;
const retinaCamera = new THREE.PerspectiveCamera(44, 1.0, 0.04, 35);
retinaCamera.layers.enable(0);
retinaCamera.layers.enable(LAYER_RETINA_ONLY);

const retinaRenderTarget = new THREE.WebGLRenderTarget(RETINA_RES, RETINA_RES, {
  minFilter: THREE.LinearFilter,
  magFilter: THREE.LinearFilter,
  format: THREE.RGBAFormat,
  type: THREE.UnsignedByteType,
  depthBuffer: true,
});
const retinaPixelBuf = new Uint8Array(RETINA_RES * RETINA_RES * 4);
const retinaOffscreenCanvas = makeCanvas(RETINA_RES, RETINA_RES);
const retinaOffscreenCtx = retinaOffscreenCanvas.getContext('2d');
const retinaImgData = retinaOffscreenCtx.createImageData(RETINA_RES, RETINA_RES);

// Post-processing Composer (RenderPass -> BokehPass -> UnrealBloomPass -> OutputPass)
// MSAA sample count is configurable (?msaa=0|2|4) so CPU-only CI runners (SwiftShader) can trade a little edge AA for speed
const MSAA_SAMPLES = clamp(parseInt(new URLSearchParams(window.location.search).get('msaa') ?? '4', 10) || 0, 0, 8);
const composerTarget = new THREE.WebGLRenderTarget(WIDTH, HEIGHT, {
  type: THREE.HalfFloatType,
  samples: MSAA_SAMPLES,
});
const composer = new EffectComposer(renderer, composerTarget);
composer.setPixelRatio(1);
composer.setSize(WIDTH, HEIGHT);

const renderPass = new RenderPass(scene, camera);
composer.addPass(renderPass);

const bokehPass = new BokehPass(scene, camera, {
  focus: 1.5,
  aperture: 0.0014,
  maxblur: 0.0085,
});
composer.addPass(bokehPass);

const bloomPass = new UnrealBloomPass(new THREE.Vector2(WIDTH, HEIGHT), 0.20, 0.42, 0.89);
composer.addPass(bloomPass);

const outputPass = new OutputPass();
composer.addPass(outputPass);

// Lighting: Warm Sunlit Key + Sky/Ground Hemisphere + Soft Fill
const hemiLight = new THREE.HemisphereLight(0x9bd1ff, 0xd8c3a3, 0.82);
hemiLight.position.set(0, 12, 0);
scene.add(hemiLight);

const sunLight = new THREE.DirectionalLight(0xfff1d6, 2.75);
sunLight.position.set(3.5, 6.8, 3.8);
sunLight.castShadow = true;
sunLight.shadow.mapSize.set(2048, 2048);
sunLight.shadow.camera.near = 1.0;
sunLight.shadow.camera.far = 18.0;
sunLight.shadow.camera.left = -2.6;
sunLight.shadow.camera.right = 2.6;
sunLight.shadow.camera.top = 2.6;
sunLight.shadow.camera.bottom = -2.6;
sunLight.shadow.bias = -0.00035;
sunLight.shadow.normalBias = 0.012;
scene.add(sunLight);
scene.add(sunLight.target);

const rimLight = new THREE.DirectionalLight(0xcfe7ff, 0.65);
rimLight.position.set(-3.2, 3.0, -3.5);
scene.add(rimLight);

// ============================================================================
// 1. ENVIRONMENT: SKY, SANDSTONE PATIO, BENCH, HEDGE, TREES, SUBURB, DUST
// ============================================================================
function buildEnvironment() {
  // 1a. Sky Dome (LatheGeometry)
  const skyPts = [];
  for (let i = 0; i <= 24; i++) {
    const a = (i / 24) * Math.PI * 0.58;
    skyPts.push(new THREE.Vector2(Math.sin(a) * 42, Math.cos(a) * 28 - 2.0));
  }
  const skyGeom = new THREE.LatheGeometry(skyPts, 40);
  const skyMat = new THREE.MeshBasicMaterial({
    map: createSkyDomeTexture(),
    side: THREE.BackSide,
    fog: false,
  });
  const skyDome = new THREE.Mesh(skyGeom, skyMat);
  scene.add(skyDome);

  // 1b. Recessed Dark Grout Bed + Instanced Beveled Sandstone Patio Tiles
  const groutBedGeom = createBeveledSlabGeometry(18.0, 6.4, 0.04, 0.02, 0.004, 2);
  const groutMat = new THREE.MeshStandardMaterial({
    color: 0x3b352e,
    roughness: 0.94,
    metalness: 0.0,
  });
  const groutBed = new THREE.Mesh(groutBedGeom, groutMat);
  groutBed.position.set(1.2, -0.052, -0.2);
  groutBed.receiveShadow = true;
  scene.add(groutBed);

  const sandstoneTex = createSandstoneTextures();
  const tileGeom = createBeveledSlabGeometry(0.388, 0.388, 0.036, 0.009, 0.0045, 3);
  const tileMat = new THREE.MeshStandardMaterial({
    map: sandstoneTex.map,
    roughnessMap: sandstoneTex.roughnessMap,
    bumpMap: sandstoneTex.bumpMap,
    bumpScale: 0.004,
    roughness: 0.86,
    metalness: 0.02,
  });

  const cols = 36; // x from -4.8 to +9.2
  const rows = 13; // z from -2.6 to +2.2
  const tileInst = new THREE.InstancedMesh(tileGeom, tileMat, cols * rows);
  tileInst.receiveShadow = true;
  tileInst.castShadow = false;

  const dummy = new THREE.Object3D();
  const colorVar = new THREE.Color();
  const rng = mulberry32(7171);
  let idx = 0;
  for (let r = 0; r < rows; r++) {
    const tz = -2.4 + r * TILE_PITCH;
    for (let c = 0; c < cols; c++) {
      const tx = -4.6 + c * TILE_PITCH;
      dummy.position.set(tx, -0.036, tz);
      dummy.rotation.set(0, (Math.floor(rng() * 4) * Math.PI) / 2, 0);
      dummy.updateMatrix();
      tileInst.setMatrixAt(idx, dummy.matrix);

      const tint = 0.94 + rng() * 0.11;
      colorVar.setRGB(tint, tint * (0.98 + rng() * 0.03), tint * (0.95 + rng() * 0.04));
      tileInst.setColorAt(idx, colorVar);
      idx++;
    }
  }
  tileInst.instanceMatrix.needsUpdate = true;
  tileInst.instanceColor.needsUpdate = true;
  scene.add(tileInst);

  // Beat 5 Highlighted Gold Reference Tile Overlay (visible ONLY in Retina PiP Camera!)
  const refTileGroup = new THREE.Group();
  const refFrameShape = createRoundedRectShape(0.386, 0.386, 0.014);
  const refHole = createRoundedRectShape(0.335, 0.335, 0.008);
  refFrameShape.holes.push(refHole);
  const refFrameGeom = new THREE.ExtrudeGeometry(refFrameShape, {
    depth: 0.006,
    bevelEnabled: false,
  });
  refFrameGeom.rotateX(-Math.PI / 2);
  const refFrameMat = new THREE.MeshBasicMaterial({ color: 0xffd166 });
  const refFrameMesh = new THREE.Mesh(refFrameGeom, refFrameMat);
  refFrameMesh.layers.set(LAYER_RETINA_ONLY);

  const refGlowSlab = new THREE.Mesh(
    createBeveledSlabGeometry(0.34, 0.34, 0.004, 0.008, 0.001, 1),
    new THREE.MeshBasicMaterial({
      color: 0xffd166,
      transparent: true,
      opacity: 0.24,
    })
  );
  refGlowSlab.layers.set(LAYER_RETINA_ONLY);
  refTileGroup.add(refFrameMesh, refGlowSlab);
  // Placed ahead on open sandstone patio at tile center x = 1.00, z = 0.0 (cleanly ahead of treadmill ramp)
  refTileGroup.position.set(1.00, 0.002, 0.0);
  scene.add(refTileGroup);

  // Stone patio curb border behind patio before hedge
  const curbGeom = createBeveledSlabGeometry(18.0, 0.22, 0.09, 0.015, 0.006, 2);
  const curbMesh = new THREE.Mesh(curbGeom, tileMat);
  curbMesh.position.set(1.2, -0.01, -2.02);
  curbMesh.receiveShadow = true;
  curbMesh.castShadow = true;
  scene.add(curbMesh);

  // 1c. Midground Park Bench (x > 0, right side of patio behind treadmill)
  const benchGroup = buildParkBench();
  benchGroup.position.set(2.34, 0.0, -1.24);
  benchGroup.rotation.y = -0.08;
  scene.add(benchGroup);

  // 1d. Lush Sculpted Boxwood Hedge Wall (Instanced 3D Leaf Clusters!)
  buildBoxwoodHedge();

  // 1e. Softly Blurred Background Trees & Distant Suburban House Roofline
  buildSuburbanBackground();

  // 1f. Floating Sunlit Golden Dust Motes
  const dustData = buildDustMotes();

  return { refTileGroup, dustData };
}

function buildParkBench() {
  const group = new THREE.Group();
  const ironTex = createCastIronTextures();
  const woodTex = createWoodTextures();

  const ironMat = new THREE.MeshStandardMaterial({
    color: 0x1e2329,
    metalness: 0.78,
    roughness: 0.42,
    roughnessMap: ironTex.roughnessMap,
    bumpMap: ironTex.bumpMap,
    bumpScale: 0.004,
  });

  const woodMat = new THREE.MeshStandardMaterial({
    map: woodTex.map,
    roughnessMap: woodTex.roughnessMap,
    bumpMap: woodTex.bumpMap,
    bumpScale: 0.005,
    roughness: 0.62,
    metalness: 0.04,
  });

  const brassMat = new THREE.MeshStandardMaterial({
    color: 0xd4a84f,
    metalness: 0.88,
    roughness: 0.28,
  });

  const benchWidth = 1.46;
  const sideOffsets = [-benchWidth * 0.46, benchWidth * 0.46];

  // Cast-iron curved legs, seat cradle, backrest uprights, and scrolled armrests
  for (const sx of sideOffsets) {
    const frameSide = new THREE.Group();
    frameSide.position.x = sx;

    // Front cabriole leg + scrolled armrest curve
    const frontLegCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, 0.01, 0.24),
      new THREE.Vector3(0, 0.16, 0.20),
      new THREE.Vector3(0, 0.36, 0.22),
      new THREE.Vector3(0, 0.56, 0.23),
      new THREE.Vector3(0, 0.59, 0.16),
      new THREE.Vector3(0, 0.57, -0.02),
      new THREE.Vector3(0, 0.56, -0.20),
    ]);
    const frontTube = new THREE.Mesh(new THREE.TubeGeometry(frontLegCurve, 36, 0.021, 12, false), ironMat);
    frontTube.castShadow = true;
    frontTube.receiveShadow = true;
    frameSide.add(frontTube);

    // Rear leg + reclined backrest curve
    const rearLegCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, 0.01, -0.25),
      new THREE.Vector3(0, 0.20, -0.19),
      new THREE.Vector3(0, 0.38, -0.18),
      new THREE.Vector3(0, 0.62, -0.24),
      new THREE.Vector3(0, 0.84, -0.30),
      new THREE.Vector3(0, 0.87, -0.34),
    ]);
    const rearTube = new THREE.Mesh(new THREE.TubeGeometry(rearLegCurve, 32, 0.022, 12, false), ironMat);
    rearTube.castShadow = true;
    rearTube.receiveShadow = true;
    frameSide.add(rearTube);

    // Curved seat cradle bar
    const seatCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, 0.38, 0.23),
      new THREE.Vector3(0, 0.365, 0.04),
      new THREE.Vector3(0, 0.375, -0.18),
    ]);
    const seatBar = new THREE.Mesh(new THREE.TubeGeometry(seatCurve, 20, 0.019, 10, false), ironMat);
    seatBar.castShadow = true;
    frameSide.add(seatBar);

    // Decorative S-scroll filigree inside side frame
    const scrollCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, 0.22, 0.17),
      new THREE.Vector3(0, 0.31, 0.07),
      new THREE.Vector3(0, 0.25, -0.07),
      new THREE.Vector3(0, 0.33, -0.16),
    ]);
    const scrollMesh = new THREE.Mesh(new THREE.TubeGeometry(scrollCurve, 22, 0.012, 8, false), ironMat);
    scrollMesh.castShadow = true;
    frameSide.add(scrollMesh);

    // Cast-iron foot pads (LatheGeometry)
    const padPts = [
      new THREE.Vector2(0, 0),
      new THREE.Vector2(0.036, 0),
      new THREE.Vector2(0.032, 0.014),
      new THREE.Vector2(0.018, 0.022),
      new THREE.Vector2(0, 0.022),
    ];
    const padGeom = new THREE.LatheGeometry(padPts, 16);
    const fPad = new THREE.Mesh(padGeom, ironMat);
    fPad.position.set(0, 0, 0.24);
    const rPad = new THREE.Mesh(padGeom, ironMat);
    rPad.position.set(0, 0, -0.25);
    frameSide.add(fPad, rPad);

    group.add(frameSide);
  }

  // Under-seat cast-iron stretcher rod
  const stretcherCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-benchWidth * 0.46, 0.21, 0.0),
    new THREE.Vector3(0, 0.23, 0.0),
    new THREE.Vector3(benchWidth * 0.46, 0.21, 0.0),
  ]);
  const stretcher = new THREE.Mesh(new THREE.TubeGeometry(stretcherCurve, 16, 0.015, 10, false), ironMat);
  stretcher.castShadow = true;
  group.add(stretcher);

  // Domed carriage bolt head geometry
  const boltGeom = new THREE.LatheGeometry(
    [
      new THREE.Vector2(0, 0),
      new THREE.Vector2(0.008, 0),
      new THREE.Vector2(0.007, 0.004),
      new THREE.Vector2(0, 0.006),
    ],
    10
  );

  // Horizontal warm wood seat slats (4 slats)
  const slatGeom = createBeveledSlabGeometry(benchWidth, 0.082, 0.024, 0.008, 0.004, 2);
  const seatPositions = [
    { y: 0.392, z: 0.20, rx: 0.08 },
    { y: 0.380, z: 0.10, rx: 0.02 },
    { y: 0.378, z: 0.00, rx: -0.02 },
    { y: 0.386, z: -0.10, rx: -0.05 },
  ];
  for (const sp of seatPositions) {
    const slat = new THREE.Mesh(slatGeom, woodMat);
    slat.position.set(0, sp.y, sp.z);
    slat.rotation.x = sp.rx;
    slat.castShadow = true;
    slat.receiveShadow = true;
    group.add(slat);

    for (const sx of sideOffsets) {
      const bolt = new THREE.Mesh(boltGeom, brassMat);
      bolt.position.set(sx, sp.y + 0.024, sp.z);
      group.add(bolt);
    }
  }

  // Horizontal warm wood backrest slats (4 slats)
  const backPositions = [
    { y: 0.50, z: -0.205, rx: 1.32 },
    { y: 0.60, z: -0.235, rx: 1.32 },
    { y: 0.70, z: -0.265, rx: 1.32 },
    { y: 0.80, z: -0.295, rx: 1.32 },
  ];
  for (const bp of backPositions) {
    const slat = new THREE.Mesh(slatGeom, woodMat);
    slat.position.set(0, bp.y, bp.z);
    slat.rotation.x = bp.rx;
    slat.castShadow = true;
    slat.receiveShadow = true;
    group.add(slat);

    for (const sx of sideOffsets) {
      const bolt = new THREE.Mesh(boltGeom, brassMat);
      bolt.position.set(sx, bp.y + 0.004, bp.z + 0.016);
      bolt.rotation.x = Math.PI * 0.45;
      group.add(bolt);
    }
  }

  return group;
}

function buildBoxwoodHedge() {
  const foliageTex = createFoliageTextures();

  // Manicured garden boxwood hedge (~0.66m tall so blurred trees, suburban house roofline & clouds frame cleanly above!)
  const hedgeSections = [];
  for (let i = 0; i <= 28; i++) {
    const u = i / 28;
    const x = lerp(-7.5, 9.5, u);
    const wave = Math.sin(x * 1.6) * 0.022 + Math.cos(x * 2.9) * 0.012;
    hedgeSections.push({
      x,
      y: 0.34 + wave * 0.4,
      z: -2.36,
      ry: 0.35 + wave,
      rz: 0.32 + Math.sin(x * 1.9) * 0.02,
      flattenBottom: 0.45,
      crown: 0.10,
    });
  }
  const coreGeom = createLoftedGeometry(hedgeSections, 18, true);
  const coreMat = new THREE.MeshStandardMaterial({
    color: 0x245421,
    roughness: 0.90,
    bumpMap: foliageTex.bumpMap,
    bumpScale: 0.015,
  });
  const coreMesh = new THREE.Mesh(coreGeom, coreMat);
  coreMesh.receiveShadow = true;
  coreMesh.castShadow = true;
  scene.add(coreMesh);

  // 4,600 Densely Packed Instanced 3D Botanical Leaf Clusters across the sculpted hedge
  const clusterGeom = createLeafClusterGeometry();
  const clusterMat = new THREE.MeshStandardMaterial({
    map: foliageTex.map,
    bumpMap: foliageTex.bumpMap,
    bumpScale: 0.004,
    roughness: 0.56,
    metalness: 0.02,
    side: THREE.DoubleSide,
  });

  const count = 4600;
  const inst = new THREE.InstancedMesh(clusterGeom, clusterMat, count);
  inst.castShadow = true;
  inst.receiveShadow = true;

  const rng = mulberry32(6262);
  const dummy = new THREE.Object3D();
  const col = new THREE.Color();

  for (let i = 0; i < count; i++) {
    const x = lerp(-5.8, 7.6, rng());
    const theta = lerp(-0.34 * Math.PI, 0.74 * Math.PI, rng());
    const wave = Math.sin(x * 1.6) * 0.022 + Math.cos(x * 2.9) * 0.012;
    const ry = 0.36 + wave;
    const rz = 0.33;

    const py = 0.34 + Math.sin(theta) * ry + (rng() - 0.5) * 0.04;
    const pz = -2.36 + Math.cos(theta) * rz + (rng() - 0.5) * 0.04;

    dummy.position.set(x, Math.max(0.04, py), pz);
    dummy.rotation.set(
      (rng() - 0.5) * 0.95 + (Math.PI * 0.5 - theta) * 0.5,
      rng() * Math.PI * 2,
      (rng() - 0.5) * 0.75
    );
    const sc = 1.05 + rng() * 0.75;
    dummy.scale.setScalar(sc);
    dummy.updateMatrix();
    inst.setMatrixAt(i, dummy.matrix);

    const sunBoost = clamp((py - 0.25) * 0.48, 0, 0.28);
    const hue = 0.26 + (rng() - 0.5) * 0.055;
    const sat = 0.48 + rng() * 0.22;
    const lit = 0.26 + rng() * 0.16 + sunBoost;
    col.setHSL(hue, sat, lit);
    inst.setColorAt(i, col);
  }
  inst.instanceMatrix.needsUpdate = true;
  inst.instanceColor.needsUpdate = true;
  scene.add(inst);
}

function buildSuburbanBackground() {
  const bgGroup = new THREE.Group();
  const woodTex = createWoodTextures();
  const foliageTex = createFoliageTextures();
  const roofTex = createRoofShingleTextures();

  // Soft rolling grass lawn strip behind hedge
  const lawnGeom = createBeveledSlabGeometry(36, 16, 0.1, 0.05, 0.01, 1);
  const lawnMesh = new THREE.Mesh(
    lawnGeom,
    new THREE.MeshStandardMaterial({ color: 0x4f843d, roughness: 0.92 })
  );
  lawnMesh.position.set(1.0, -0.08, -9.5);
  bgGroup.add(lawnMesh);

  // Leafy background trees (z = -5.5m .. -9.5m)
  const trunkMat = new THREE.MeshStandardMaterial({
    color: 0x5c4738,
    map: woodTex.map,
    roughness: 0.88,
  });

  const treePositions = [
    { x: -3.8, z: -6.2, s: 1.15 },
    { x: -0.6, z: -7.4, s: 1.32 },
    { x: 2.4, z: -6.6, s: 1.08 },
    { x: 5.4, z: -7.2, s: 1.25 },
  ];

  // Sculpted organic canopy puff mesh (LatheGeometry deformed with smooth lobes, NOT a raw sphere)
  const puffPts = [];
  for (let i = 0; i <= 16; i++) {
    const a = (i / 16) * Math.PI;
    const r = Math.sin(a) * (0.85 + 0.12 * Math.cos(a * 3));
    puffPts.push(new THREE.Vector2(r, -Math.cos(a) * 0.72));
  }
  const canopyLobeGeom = new THREE.LatheGeometry(puffPts, 18);
  const canopyMat = new THREE.MeshStandardMaterial({
    map: foliageTex.map,
    roughness: 0.78,
  });

  const rng = mulberry32(9090);
  const totalCanopyLobes = treePositions.length * 14;
  const canopyInst = new THREE.InstancedMesh(canopyLobeGeom, canopyMat, totalCanopyLobes);
  const dummy = new THREE.Object3D();
  const col = new THREE.Color();
  let cIdx = 0;

  for (const tp of treePositions) {
    // Curved trunk + two primary branches
    const trunkCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(tp.x, 0, tp.z),
      new THREE.Vector3(tp.x + 0.08, 1.2 * tp.s, tp.z + 0.04),
      new THREE.Vector3(tp.x - 0.05, 2.5 * tp.s, tp.z),
    ]);
    const trunk = new THREE.Mesh(new THREE.TubeGeometry(trunkCurve, 14, 0.16 * tp.s, 10, false), trunkMat);
    bgGroup.add(trunk);

    for (let k = 0; k < 14; k++) {
      const ang = (k / 14) * Math.PI * 2 + rng() * 0.5;
      const rad = (0.35 + rng() * 0.85) * tp.s;
      const ly = (2.35 + rng() * 1.25) * tp.s;
      dummy.position.set(tp.x + Math.cos(ang) * rad, ly, tp.z + Math.sin(ang) * rad * 0.65);
      dummy.rotation.set(rng() * 0.5, rng() * Math.PI * 2, rng() * 0.5);
      const ls = (0.65 + rng() * 0.55) * tp.s;
      dummy.scale.set(ls * 1.15, ls * 0.92, ls);
      dummy.updateMatrix();
      canopyInst.setMatrixAt(cIdx, dummy.matrix);

      col.setHSL(0.27 + (rng() - 0.5) * 0.05, 0.42 + rng() * 0.18, 0.30 + rng() * 0.18);
      canopyInst.setColorAt(cIdx, col);
      cIdx++;
    }
  }
  canopyInst.instanceMatrix.needsUpdate = true;
  canopyInst.instanceColor.needsUpdate = true;
  bgGroup.add(canopyInst);

  // Distant Suburban House Roofline (z = -12.6m) — blurred softly by BokehPass
  function createSuburbanHouse(hx, hz, scale = 1.0) {
    const house = new THREE.Group();
    house.position.set(hx, 0, hz);
    house.scale.setScalar(scale);

    const stuccoMat = new THREE.MeshStandardMaterial({ color: 0xf2eadf, roughness: 0.85 });
    const trimMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.55 });
    const roofMat = new THREE.MeshStandardMaterial({
      map: roofTex.map,
      bumpMap: roofTex.bumpMap,
      bumpScale: 0.015,
      roughness: 0.76,
    });
    const brickMat = new THREE.MeshStandardMaterial({ color: 0x9c4f3e, roughness: 0.85 });
    const glassMat = new THREE.MeshPhysicalMaterial({
      color: 0x7fb4d9,
      roughness: 0.12,
      metalness: 0.1,
      clearcoat: 0.9,
    });

    // Main wall + gabled wall (ExtrudeGeometry)
    const wallShape = new THREE.Shape();
    wallShape.moveTo(-2.4, 0);
    wallShape.lineTo(2.4, 0);
    wallShape.lineTo(2.4, 2.7);
    wallShape.lineTo(0, 4.35);
    wallShape.lineTo(-2.4, 2.7);
    wallShape.closePath();
    const wallGeom = new THREE.ExtrudeGeometry(wallShape, {
      depth: 2.6,
      bevelEnabled: true,
      bevelSize: 0.03,
      bevelThickness: 0.03,
      bevelSegments: 2,
    });
    const wallMesh = new THREE.Mesh(wallGeom, stuccoMat);
    house.add(wallMesh);

    // Pitched Roof Slopes (left & right beveled slabs)
    const slopeGeom = createBeveledSlabGeometry(3.15, 3.0, 0.14, 0.02, 0.015, 2);
    const leftSlope = new THREE.Mesh(slopeGeom, roofMat);
    leftSlope.position.set(-1.32, 3.48, 1.3);
    leftSlope.rotation.z = 0.59;

    const rightSlope = new THREE.Mesh(slopeGeom, roofMat);
    rightSlope.position.set(1.32, 3.48, 1.3);
    rightSlope.rotation.z = -0.59;
    house.add(leftSlope, rightSlope);

    // White gable fascia trim
    const fasciaGeom = createBeveledSlabGeometry(3.18, 0.08, 0.09, 0.01, 0.008, 1);
    const fL = new THREE.Mesh(fasciaGeom, trimMat);
    fL.position.set(-1.32, 3.45, 2.82);
    fL.rotation.z = 0.59;
    const fR = new THREE.Mesh(fasciaGeom, trimMat);
    fR.position.set(1.32, 3.45, 2.82);
    fR.rotation.z = -0.59;
    house.add(fL, fR);

    // Brick chimney + LatheGeometry terracotta chimney pot
    const chimney = new THREE.Mesh(createBeveledSlabGeometry(0.48, 0.48, 1.45, 0.02, 0.015, 2), brickMat);
    chimney.position.set(1.45, 3.45, 1.5);
    const pot = new THREE.Mesh(
      new THREE.LatheGeometry(
        [
          new THREE.Vector2(0.11, 0),
          new THREE.Vector2(0.13, 0.05),
          new THREE.Vector2(0.11, 0.24),
          new THREE.Vector2(0.14, 0.28),
          new THREE.Vector2(0.09, 0.28),
        ],
        14
      ),
      brickMat
    );
    pot.position.set(1.45, 4.90, 1.5);
    house.add(chimney, pot);

    // Upper gable window with white frame
    const winFrame = new THREE.Mesh(createBeveledSlabGeometry(0.68, 0.08, 0.82, 0.02, 0.01, 1), trimMat);
    winFrame.position.set(0, 2.85, 2.62);
    const winGlass = new THREE.Mesh(createBeveledSlabGeometry(0.54, 0.09, 0.68, 0.01, 0.005, 1), glassMat);
    winGlass.position.set(0, 2.89, 2.63);
    house.add(winFrame, winGlass);

    return house;
  }

  bgGroup.add(createSuburbanHouse(0.85, -13.4, 1.08));
  bgGroup.add(createSuburbanHouse(7.2, -14.8, 0.96));

  scene.add(bgGroup);
}

function buildDustMotes() {
  const motePts = [
    new THREE.Vector2(0, -0.0045),
    new THREE.Vector2(0.0038, -0.002),
    new THREE.Vector2(0.0045, 0),
    new THREE.Vector2(0.0038, 0.002),
    new THREE.Vector2(0, 0.0045),
  ];
  const moteGeom = new THREE.LatheGeometry(motePts, 8);
  const moteMat = new THREE.MeshBasicMaterial({
    color: 0xffe6a3,
    transparent: true,
    opacity: 0.55,
  });

  const count = 135;
  const inst = new THREE.InstancedMesh(moteGeom, moteMat, count);
  const rng = mulberry32(4242);
  const seeds = [];
  for (let i = 0; i < count; i++) {
    seeds.push({
      x0: lerp(-2.2, 4.5, rng()),
      y0: lerp(0.08, 1.55, rng()),
      z0: lerp(-1.6, 1.1, rng()),
      fx: 0.18 + rng() * 0.35,
      fy: 0.22 + rng() * 0.4,
      fz: 0.15 + rng() * 0.3,
      ph: rng() * Math.PI * 2,
      sc: 0.55 + rng() * 1.1,
    });
  }
  scene.add(inst);
  return { inst, seeds };
}

function updateDustMotes(dustData, t) {
  const { inst, seeds } = dustData;
  const dummy = new THREE.Object3D();
  for (let i = 0; i < seeds.length; i++) {
    const s = seeds[i];
    const x = s.x0 + Math.sin(t * s.fx + s.ph) * 0.14 + t * 0.012;
    const y = s.y0 + Math.cos(t * s.fy + s.ph * 1.3) * 0.08 + Math.sin(t * 0.5 + i) * 0.03;
    const z = s.z0 + Math.sin(t * s.fz + s.ph * 0.7) * 0.11;
    const pulse = s.sc * (0.75 + 0.25 * Math.sin(t * 1.8 + s.ph));
    dummy.position.set(x, y, z);
    dummy.scale.setScalar(pulse);
    dummy.updateMatrix();
    inst.setMatrixAt(i, dummy.matrix);
  }
  inst.instanceMatrix.needsUpdate = true;
}

// ============================================================================
// 2. MINI TREADMILL (SYNCHRONIZED SLATTED BELT + RAMPS + ROLLERS)
// ============================================================================
function buildMiniTreadmill() {
  const group = new THREE.Group();
  group.position.set(TM_CENTER_X, 0, 0);

  const beltTex = createBeltTextures();

  const slateBlueMat = new THREE.MeshPhysicalMaterial({
    color: 0x365573,
    roughness: 0.32,
    metalness: 0.35,
    clearcoat: 0.35,
    clearcoatRoughness: 0.25,
  });

  const brushedSilverMat = new THREE.MeshStandardMaterial({
    color: 0xd0d8e2,
    roughness: 0.26,
    metalness: 0.86,
  });

  const darkRubberMat = new THREE.MeshStandardMaterial({
    color: 0x22262e,
    roughness: 0.78,
    metalness: 0.08,
  });

  const beltSurfaceMat = new THREE.MeshStandardMaterial({
    map: beltTex.map,
    bumpMap: beltTex.bumpMap,
    bumpScale: 0.004,
    roughness: 0.68,
    metalness: 0.12,
  });

  const deckLen = TM_DECK_HALF * 2; // 0.76m
  const beltWidth = 0.28;

  // Inner deck support bed
  const bedMesh = new THREE.Mesh(
    createBeveledSlabGeometry(deckLen - 0.02, beltWidth, 0.068, 0.01, 0.004, 2),
    darkRubberMat
  );
  bedMesh.position.set(0, 0.012, 0);
  bedMesh.receiveShadow = true;
  bedMesh.castShadow = true;
  group.add(bedMesh);

  // Textured scrolling belt sheet (sits right under physical 3D slats)
  const beltTopSheet = new THREE.Mesh(
    createBeveledSlabGeometry(deckLen - 0.01, beltWidth - 0.01, 0.008, 0.004, 0.002, 1),
    beltSurfaceMat
  );
  beltTopSheet.position.set(0, TM_DECK_Y - 0.010, 0);
  beltTopSheet.receiveShadow = true;
  group.add(beltTopSheet);

  // 30 Physical 3D Beveled Slats wrapping continuously around front & rear rollers!
  const slatCount = 30;
  const rollerR = 0.036;
  const rollerCenterY = TM_DECK_Y - rollerR - 0.003; // ~0.049
  const halfSpan = TM_DECK_HALF - 0.025; // 0.355
  const loopLength = 2 * (halfSpan * 2) + 2 * Math.PI * rollerR; // exact closed stadium perimeter!

  const slatGeom = createBeveledSlabGeometry(0.034, beltWidth - 0.016, 0.007, 0.003, 0.0018, 2);
  const slatMat = new THREE.MeshStandardMaterial({
    color: 0x323944,
    roughness: 0.58,
    metalness: 0.18,
  });
  const slatInst = new THREE.InstancedMesh(slatGeom, slatMat, slatCount);
  slatInst.castShadow = true;
  slatInst.receiveShadow = true;

  // Subtle gold reference accent on every 5th slat so camera clearly sees belt motion!
  const slatColor = new THREE.Color();
  for (let i = 0; i < slatCount; i++) {
    if (i % 5 === 0) {
      slatColor.setHex(0x637387);
    } else {
      slatColor.setHex(0x343b46);
    }
    slatInst.setColorAt(i, slatColor);
  }
  slatInst.instanceColor.needsUpdate = true;
  group.add(slatInst);

  // Front and rear precision machined aluminum rollers (LatheGeometry)
  const rollerPts = [
    new THREE.Vector2(0, -beltWidth * 0.5),
    new THREE.Vector2(rollerR, -beltWidth * 0.5),
    new THREE.Vector2(rollerR, -beltWidth * 0.35),
    new THREE.Vector2(rollerR * 0.96, -beltWidth * 0.35),
    new THREE.Vector2(rollerR * 0.96, beltWidth * 0.35),
    new THREE.Vector2(rollerR, beltWidth * 0.35),
    new THREE.Vector2(rollerR, beltWidth * 0.5),
    new THREE.Vector2(0, beltWidth * 0.5),
  ];
  const rollerGeom = new THREE.LatheGeometry(rollerPts, 24);
  rollerGeom.rotateX(Math.PI / 2);

  const rearRoller = new THREE.Mesh(rollerGeom, brushedSilverMat);
  rearRoller.position.set(-halfSpan, rollerCenterY, 0);
  const frontRoller = new THREE.Mesh(rollerGeom, brushedSilverMat);
  frontRoller.position.set(halfSpan, rollerCenterY, 0);
  group.add(rearRoller, frontRoller);

  // Sleek low-profile side chassis rails (kept below deck top on the camera side z > 0 so feet are 100% visible!)
  for (const side of [-1, 1]) {
    const zPos = side * (beltWidth * 0.5 + 0.026);
    const railHeight = side > 0 ? 0.074 : 0.096; // Near rail sits cleanly below belt top so foot-plant is unobstructed!
    const sideChassis = new THREE.Mesh(
      createBeveledSlabGeometry(deckLen + 0.05, 0.044, railHeight, 0.016, 0.006, 3),
      slateBlueMat
    );
    sideChassis.position.set(0, 0.004, zPos);
    sideChassis.castShadow = true;
    sideChassis.receiveShadow = true;
    group.add(sideChassis);

    // Metallic silver trim strip along side chassis
    const trim = new THREE.Mesh(
      createBeveledSlabGeometry(deckLen - 0.04, 0.048, 0.014, 0.005, 0.002, 2),
      brushedSilverMat
    );
    trim.position.set(0, railHeight * 0.52, zPos);
    group.add(trim);

    // Rubber leveling feet
    for (const fx of [-deckLen * 0.42, deckLen * 0.42]) {
      const foot = new THREE.Mesh(
        new THREE.LatheGeometry(
          [
            new THREE.Vector2(0, 0),
            new THREE.Vector2(0.022, 0),
            new THREE.Vector2(0.019, 0.012),
            new THREE.Vector2(0, 0.012),
          ],
          14
        ),
        darkRubberMat
      );
      foot.position.set(fx, 0, zPos);
      group.add(foot);
    }
  }

  // Far-side sleek translucent polycarbonate safety guide rail (z < 0, behind pigeon)
  const guideRailCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-deckLen * 0.42, 0.095, -(beltWidth * 0.5 + 0.026)),
    new THREE.Vector3(-deckLen * 0.36, 0.21, -(beltWidth * 0.5 + 0.026)),
    new THREE.Vector3(deckLen * 0.36, 0.21, -(beltWidth * 0.5 + 0.026)),
    new THREE.Vector3(deckLen * 0.42, 0.095, -(beltWidth * 0.5 + 0.026)),
  ]);
  const guideRail = new THREE.Mesh(
    new THREE.TubeGeometry(guideRailCurve, 32, 0.009, 10, false),
    brushedSilverMat
  );
  guideRail.castShadow = true;
  group.add(guideRail);

  // Active status LED indicator bar on near chassis
  const ledMat = new THREE.MeshStandardMaterial({
    color: 0x38bdf8,
    emissive: 0x38bdf8,
    emissiveIntensity: 1.4,
    roughness: 0.2,
  });
  const ledStrip = new THREE.Mesh(
    createBeveledSlabGeometry(0.14, 0.050, 0.007, 0.002, 0.001, 1),
    ledMat
  );
  ledStrip.position.set(0.24, 0.042, beltWidth * 0.5 + 0.026);
  group.add(ledStrip);

  // Sloped Entry Ramp (left: x from -0.38 - 0.32 to -0.38) & Exit Ramp (right: +0.38 to +0.38 + 0.32)
  const entryRamp = new THREE.Mesh(
    createRampWedgeGeometry(TM_RAMP_LEN, TM_DECK_Y, beltWidth + 0.05, false, 0.004),
    brushedSilverMat
  );
  entryRamp.position.set(-TM_DECK_HALF - TM_RAMP_LEN, 0, 0);
  entryRamp.receiveShadow = true;
  entryRamp.castShadow = true;
  group.add(entryRamp);

  // Anti-slip slate grip insert on entry & exit ramps
  const entryGrip = new THREE.Mesh(
    createRampWedgeGeometry(TM_RAMP_LEN - 0.01, TM_DECK_Y - 0.001, beltWidth - 0.01, false, 0.002),
    darkRubberMat
  );
  entryGrip.position.set(-TM_DECK_HALF - TM_RAMP_LEN + 0.005, 0.002, 0);
  entryGrip.receiveShadow = true;
  group.add(entryGrip);

  const exitRamp = new THREE.Mesh(
    createRampWedgeGeometry(TM_RAMP_LEN, TM_DECK_Y, beltWidth + 0.05, true, 0.004),
    brushedSilverMat
  );
  exitRamp.position.set(TM_DECK_HALF, 0, 0);
  exitRamp.receiveShadow = true;
  exitRamp.castShadow = true;
  group.add(exitRamp);

  const exitGrip = new THREE.Mesh(
    createRampWedgeGeometry(TM_RAMP_LEN - 0.01, TM_DECK_Y - 0.001, beltWidth - 0.01, true, 0.002),
    darkRubberMat
  );
  exitGrip.position.set(TM_DECK_HALF + 0.005, 0.002, 0);
  exitGrip.receiveShadow = true;
  group.add(exitGrip);

  const slatDummy = new THREE.Object3D();

  function updateBelt(beltScrollDist, beltSpeed) {
    // Scroll underlying belt texture
    beltTex.map.offset.x = (beltScrollDist / deckLen) % 1;
    beltTex.bumpMap.offset.x = beltTex.map.offset.x;

    // Spin rollers
    const rollerAngle = beltScrollDist / rollerR;
    frontRoller.rotation.z = rollerAngle;
    rearRoller.rotation.z = rollerAngle;

    // Pulse LED strip when running
    ledMat.emissiveIntensity = beltSpeed > 0.02 ? 1.5 : 0.35;

    // Position all 30 physical 3D slats around stadium track so top slats move backward (-X) by exact beltScrollDist!
    const topLen = halfSpan * 2;
    const arcLen = Math.PI * rollerR;

    for (let i = 0; i < slatCount; i++) {
      let s = ((i / slatCount) * loopLength + beltScrollDist) % loopLength;
      if (s < 0) s += loopLength;

      let sx = 0;
      let sy = 0;
      let rotZ = 0;

      if (s < topLen) {
        // Top run moving right-to-left (+halfSpan -> -halfSpan)
        sx = halfSpan - s;
        sy = TM_DECK_Y - 0.007;
        rotZ = 0;
      } else if (s < topLen + arcLen) {
        // Rear roller wrap (-halfSpan)
        const a = ((s - topLen) / arcLen) * Math.PI; // 0 -> PI
        sx = -halfSpan - Math.sin(a) * rollerR;
        sy = rollerCenterY + Math.cos(a) * rollerR;
        rotZ = a;
      } else if (s < 2 * topLen + arcLen) {
        // Bottom return run (-halfSpan -> +halfSpan)
        const b = s - (topLen + arcLen);
        sx = -halfSpan + b;
        sy = rollerCenterY - rollerR - 0.004;
        rotZ = Math.PI;
      } else {
        // Front roller wrap (+halfSpan)
        const a = ((s - (2 * topLen + arcLen)) / arcLen) * Math.PI; // 0 -> PI
        sx = halfSpan + Math.sin(a) * rollerR;
        sy = rollerCenterY - Math.cos(a) * rollerR;
        rotZ = Math.PI + a;
      }

      slatDummy.position.set(sx, sy, 0);
      slatDummy.rotation.set(0, 0, rotZ);
      slatDummy.updateMatrix();
      slatInst.setMatrixAt(i, slatDummy.matrix);
    }
    slatInst.instanceMatrix.needsUpdate = true;
  }

  scene.add(group);
  return { group, updateBelt };
}

// ============================================================================
// 3. SEATED "BIO-LAB" VINYL-TOY OBSERVER FIGURE (ON PARK BENCH)
// ============================================================================
function buildBioLabObserver() {
  const root = new THREE.Group();
  // Seated comfortably on the park bench (bench at x = 2.34, z = -1.24, seat top y ≈ 0.39)
  root.position.set(2.22, 0.0, -1.21);
  root.rotation.y = -0.14;

  const suitTex = createBioLabSuitTexture();

  // Collectible designer vinyl materials (smooth satin-matte finish with subtle vinyl sheen)
  const vinylSkinMat = new THREE.MeshPhysicalMaterial({
    color: 0xf3c3a2,
    roughness: 0.44,
    metalness: 0.02,
    clearcoat: 0.16,
    clearcoatRoughness: 0.48,
    sheen: 0.25,
    sheenColor: 0xffd7ba,
  });

  const vinylSuitChestMat = new THREE.MeshPhysicalMaterial({
    map: suitTex,
    roughness: 0.38,
    metalness: 0.04,
    clearcoat: 0.20,
    clearcoatRoughness: 0.40,
  });

  const vinylSuitLimbMat = new THREE.MeshPhysicalMaterial({
    color: 0x45a4dd,
    roughness: 0.38,
    metalness: 0.04,
    clearcoat: 0.20,
    clearcoatRoughness: 0.40,
  });

  const navyTrimMat = new THREE.MeshPhysicalMaterial({
    color: 0x193654,
    roughness: 0.42,
    clearcoat: 0.15,
  });

  const hairMat = new THREE.MeshPhysicalMaterial({
    color: 0x2b211c,
    roughness: 0.48,
    clearcoat: 0.14,
  });

  const shoeWhiteMat = new THREE.MeshPhysicalMaterial({
    color: 0xf4f7fb,
    roughness: 0.32,
    clearcoat: 0.25,
  });

  const eyeGlossMat = new THREE.MeshPhysicalMaterial({
    color: 0x11161f,
    roughness: 0.04,
    clearcoat: 1.0,
    clearcoatRoughness: 0.02,
  });

  // Torso & Pelvis seated at y = 0.41
  const pelvisPts = [
    new THREE.Vector2(0, 0),
    new THREE.Vector2(0.11, 0.01),
    new THREE.Vector2(0.135, 0.06),
    new THREE.Vector2(0.125, 0.12),
    new THREE.Vector2(0, 0.13),
  ];
  const pelvis = new THREE.Mesh(new THREE.LatheGeometry(pelvisPts, 24), vinylSuitLimbMat);
  pelvis.position.set(0, 0.39, -0.03);
  pelvis.scale.set(1.08, 1.0, 0.88);
  pelvis.castShadow = true;
  root.add(pelvis);

  // Upper Torso Jacket with "BIO-LAB" chest texture
  const torsoPts = [
    new THREE.Vector2(0, 0),
    new THREE.Vector2(0.122, 0.01),
    new THREE.Vector2(0.138, 0.10),
    new THREE.Vector2(0.148, 0.24),
    new THREE.Vector2(0.128, 0.33),
    new THREE.Vector2(0.072, 0.36),
    new THREE.Vector2(0.066, 0.39),
    new THREE.Vector2(0, 0.39),
  ];
  const torsoGeom = new THREE.LatheGeometry(torsoPts, 32);
  const torso = new THREE.Mesh(torsoGeom, vinylSuitChestMat);
  torso.position.set(0, 0.49, -0.04);
  torso.scale.set(1.06, 1.0, 0.84);
  // Rotate by PI so u = 0.5 (center of "BIO-LAB" print) faces +Z directly toward the patio/camera!
  torso.rotation.y = Math.PI;
  torso.rotation.x = 0.05;
  torso.castShadow = true;
  torso.receiveShadow = true;
  root.add(torso);

  // Seated Articulated Legs (Left & Right) + Vinyl Sneakers
  for (const side of [-1, 1]) {
    const hipX = side * 0.088;
    const kneeX = side * 0.105;
    const legCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(hipX, 0.45, -0.02),
      new THREE.Vector3(lerp(hipX, kneeX, 0.6), 0.44, 0.13),
      new THREE.Vector3(kneeX, 0.41, 0.24),
      new THREE.Vector3(kneeX, 0.24, 0.26),
      new THREE.Vector3(kneeX, 0.08, 0.25),
    ]);
    const legMesh = new THREE.Mesh(new THREE.TubeGeometry(legCurve, 28, 0.052, 16, false), vinylSuitLimbMat);
    legMesh.castShadow = true;
    legMesh.receiveShadow = true;
    root.add(legMesh);

    // Ankle cuff
    const cuff = new THREE.Mesh(
      new THREE.LatheGeometry(
        [
          new THREE.Vector2(0.036, 0),
          new THREE.Vector2(0.048, 0.01),
          new THREE.Vector2(0.048, 0.035),
          new THREE.Vector2(0.038, 0.045),
        ],
        16
      ),
      navyTrimMat
    );
    cuff.position.set(kneeX, 0.055, 0.25);
    root.add(cuff);

    // Stylized collectible sneaker
    const shoeGroup = new THREE.Group();
    shoeGroup.position.set(kneeX, 0.0, 0.285);
    shoeGroup.rotation.y = side * 0.12;

    const sole = new THREE.Mesh(createBeveledSlabGeometry(0.092, 0.175, 0.026, 0.036, 0.005, 2), shoeWhiteMat);
    sole.castShadow = true;
    const upper = new THREE.Mesh(
      createBeveledSlabGeometry(0.084, 0.145, 0.048, 0.034, 0.012, 3),
      navyTrimMat
    );
    upper.position.set(0, 0.020, -0.008);
    upper.castShadow = true;
    shoeGroup.add(sole, upper);
    root.add(shoeGroup);
  }

  // Articulated Rounded Arms with Seamless Vinyl Shoulder Caps Resting Naturally on Thighs / Bench
  for (const side of [-1, 1]) {
    const shX = side * 0.118;
    // Rounded shoulder cap blending jacket into upper arm
    const shoulderCap = new THREE.Mesh(
      new THREE.LatheGeometry(
        [
          new THREE.Vector2(0, -0.044),
          new THREE.Vector2(0.042, -0.022),
          new THREE.Vector2(0.046, 0),
          new THREE.Vector2(0.042, 0.022),
          new THREE.Vector2(0, 0.044),
        ],
        16
      ),
      vinylSuitLimbMat
    );
    shoulderCap.position.set(side * 0.132, 0.795, -0.035);
    shoulderCap.castShadow = true;
    root.add(shoulderCap);

    const armCurve =
      side < 0
        ? new THREE.CatmullRomCurve3([
            new THREE.Vector3(shX, 0.80, -0.035),
            new THREE.Vector3(side * 0.172, 0.68, 0.01),
            new THREE.Vector3(side * 0.148, 0.54, 0.11),
            new THREE.Vector3(side * 0.105, 0.48, 0.19),
          ])
        : new THREE.CatmullRomCurve3([
            new THREE.Vector3(shX, 0.80, -0.035),
            new THREE.Vector3(side * 0.182, 0.68, 0.01),
            new THREE.Vector3(side * 0.205, 0.59, 0.10),
            new THREE.Vector3(side * 0.198, 0.58, 0.19),
          ]);
    const armMesh = new THREE.Mesh(new THREE.TubeGeometry(armCurve, 24, 0.041, 14, false), vinylSuitLimbMat);
    armMesh.castShadow = true;
    root.add(armMesh);

    // Sculpted vinyl mitten/hand (LatheGeometry)
    const handPts = [
      new THREE.Vector2(0, -0.036),
      new THREE.Vector2(0.028, -0.024),
      new THREE.Vector2(0.034, 0.0),
      new THREE.Vector2(0.028, 0.028),
      new THREE.Vector2(0, 0.038),
    ];
    const hand = new THREE.Mesh(new THREE.LatheGeometry(handPts, 16), vinylSkinMat);
    if (side < 0) {
      hand.position.set(side * 0.105, 0.475, 0.205);
    } else {
      hand.position.set(side * 0.196, 0.578, 0.205);
    }
    hand.scale.set(0.95, 0.78, 1.15);
    hand.castShadow = true;
    root.add(hand);
  }

  // Neck + Head Pivot (for smooth tracking of the pigeon & Beat 9 nod!)
  const neck = new THREE.Mesh(
    new THREE.LatheGeometry(
      [
        new THREE.Vector2(0.044, 0),
        new THREE.Vector2(0.042, 0.06),
        new THREE.Vector2(0, 0.07),
      ],
      16
    ),
    vinylSkinMat
  );
  neck.position.set(0, 0.86, -0.035);
  root.add(neck);

  const headPivot = new THREE.Group();
  headPivot.position.set(0, 0.91, -0.03);
  root.add(headPivot);

  // Stylized Designer Vinyl Head (sculpted rounded cranium + soft jaw profile via LatheGeometry)
  const headPts = [];
  for (let i = 0; i <= 24; i++) {
    const v = i / 24;
    const a = v * Math.PI;
    // Designer vinyl proportions: full smooth cranium, friendly rounded cheeks
    const r = Math.sin(a) * (0.122 + 0.012 * Math.sin(v * Math.PI * 2 - 0.6));
    const y = (1 - Math.cos(a)) * 0.125;
    headPts.push(new THREE.Vector2(r, y));
  }
  const headMesh = new THREE.Mesh(new THREE.LatheGeometry(headPts, 32), vinylSkinMat);
  headMesh.scale.set(1.06, 1.0, 0.98);
  headMesh.castShadow = true;
  headMesh.receiveShadow = true;
  headPivot.add(headMesh);

  // Sculpted Vinyl Hair Cap + Side Sweep
  const hairPts = [];
  for (let i = 8; i <= 24; i++) {
    const v = i / 24;
    const a = v * Math.PI;
    const r = Math.sin(a) * 0.129;
    const y = (1 - Math.cos(a)) * 0.128 + 0.004;
    hairPts.push(new THREE.Vector2(r, y));
  }
  const hairCap = new THREE.Mesh(new THREE.LatheGeometry(hairPts, 28), hairMat);
  hairCap.scale.set(1.08, 1.02, 1.02);
  hairCap.rotation.x = -0.18;
  hairCap.position.set(0, -0.004, -0.012);
  hairCap.castShadow = true;
  headPivot.add(hairCap);

  // Sculpted vinyl forelock wave
  const forelockCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-0.085, 0.205, 0.075),
    new THREE.Vector3(-0.02, 0.222, 0.102),
    new THREE.Vector3(0.055, 0.210, 0.095),
    new THREE.Vector3(0.095, 0.188, 0.068),
  ]);
  const forelock = new THREE.Mesh(new THREE.TubeGeometry(forelockCurve, 18, 0.026, 10, false), hairMat);
  headPivot.add(forelock);

  // Rounded vinyl ears
  const earGeom = new THREE.LatheGeometry(
    [
      new THREE.Vector2(0, -0.024),
      new THREE.Vector2(0.020, -0.015),
      new THREE.Vector2(0.023, 0),
      new THREE.Vector2(0.020, 0.015),
      new THREE.Vector2(0, 0.024),
    ],
    14
  );
  for (const side of [-1, 1]) {
    const ear = new THREE.Mesh(earGeom, vinylSkinMat);
    ear.position.set(side * 0.128, 0.115, -0.005);
    ear.scale.set(0.55, 1.0, 0.85);
    headPivot.add(ear);
  }

  // Cute sculpted vinyl nose
  const nose = new THREE.Mesh(
    new THREE.LatheGeometry(
      [
        new THREE.Vector2(0, -0.012),
        new THREE.Vector2(0.013, -0.004),
        new THREE.Vector2(0.014, 0.004),
        new THREE.Vector2(0, 0.012),
      ],
      12
    ),
    vinylSkinMat
  );
  nose.position.set(0, 0.105, 0.122);
  headPivot.add(nose);

  // Gentle curious smile (TubeGeometry)
  const smileCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-0.024, 0.074, 0.114),
    new THREE.Vector3(0, 0.068, 0.118),
    new THREE.Vector3(0.024, 0.074, 0.114),
  ]);
  const smile = new THREE.Mesh(new THREE.TubeGeometry(smileCurve, 12, 0.0032, 8, false), hairMat);
  headPivot.add(smile);

  // Glossy Vinyl Eyes + Animated Blinking Eyelids + Eyebrows
  const eyeGeom = new THREE.LatheGeometry(
    [
      new THREE.Vector2(0, -0.016),
      new THREE.Vector2(0.014, -0.009),
      new THREE.Vector2(0.016, 0),
      new THREE.Vector2(0.014, 0.009),
      new THREE.Vector2(0, 0.016),
    ],
    16
  );
  const lidGeom = new THREE.LatheGeometry(
    [
      new THREE.Vector2(0, 0),
      new THREE.Vector2(0.0175, 0.002),
      new THREE.Vector2(0.0175, 0.012),
      new THREE.Vector2(0, 0.019),
    ],
    16
  );

  const eyelids = [];
  for (const side of [-1, 1]) {
    const ex = side * 0.044;
    const ey = 0.126;
    const ez = 0.112;

    const eye = new THREE.Mesh(eyeGeom, eyeGlossMat);
    eye.position.set(ex, ey, ez);
    eye.scale.set(1.0, 1.08, 0.68);
    headPivot.add(eye);

    // Tiny white vinyl specular dot
    const spec = new THREE.Mesh(
      new THREE.LatheGeometry([new THREE.Vector2(0, -0.0035), new THREE.Vector2(0.0035, 0), new THREE.Vector2(0, 0.0035)], 8),
      shoeWhiteMat
    );
    spec.position.set(ex + 0.004, ey + 0.005, ez + 0.010);
    headPivot.add(spec);

    const lid = new THREE.Mesh(lidGeom, vinylSkinMat);
    lid.position.set(ex, ey + 0.016, ez + 0.001);
    lid.scale.set(1.05, 0.08, 0.78);
    headPivot.add(lid);
    eyelids.push(lid);

    const browCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(ex - 0.016, ey + 0.028, ez - 0.002),
      new THREE.Vector3(ex, ey + 0.033, ez + 0.002),
      new THREE.Vector3(ex + 0.016, ey + 0.027, ez - 0.002),
    ]);
    const brow = new THREE.Mesh(new THREE.TubeGeometry(browCurve, 10, 0.0036, 8, false), hairMat);
    headPivot.add(brow);
  }

  const blinkTimestamps = [2.4, 7.1, 12.8, 16.95, 20.65, 24.9, 28.1, 31.1];

  function updateObserver(t, pigeonWorldX, pigeonWorldY) {
    // Smooth head tracking watching the pigeon
    const dx = pigeonWorldX - root.position.x;
    const dz = 0.0 - root.position.z; // ~1.21m forward
    const targetYaw = clamp(Math.atan2(dx, dz) - root.rotation.y, -0.68, 0.68);
    const targetPitch = clamp(0.22 - (pigeonWorldY - 0.18) * 0.25, 0.08, 0.30);

    // Beat 9 appreciative subtle double-nod (t = 28.2s .. 30.1s) as pigeon struts off!
    let nodAngle = 0;
    if (t > 28.1 && t < 30.3) {
      const nt = (t - 28.1) / 2.2;
      const env = Math.sin(nt * Math.PI);
      nodAngle = Math.max(0, Math.sin(nt * Math.PI * 4)) * 0.14 * env;
    }

    headPivot.rotation.y = targetYaw;
    headPivot.rotation.x = targetPitch + nodAngle + Math.sin(t * 1.3) * 0.012;
    headPivot.rotation.z = -targetYaw * 0.12;

    // Subtle seated breathing
    torso.scale.z = 0.84 + Math.sin(t * 2.1) * 0.008;

    // Deterministic natural eyelid blinks
    let blinkAmt = 0;
    for (const bt of blinkTimestamps) {
      const dist = Math.abs(t - bt);
      if (dist < 0.11) {
        blinkAmt = Math.max(blinkAmt, Math.cos((dist / 0.11) * Math.PI * 0.5));
      }
    }
    for (const lid of eyelids) {
      lid.position.y = lerp(0.140, 0.122, blinkAmt);
      lid.scale.y = lerp(0.12, 1.25, blinkAmt);
    }
  }

  scene.add(root);
  return { root, updateObserver };
}

// ============================================================================
// 4. HERO CHARACTER: ANATOMICAL PIGEON + DYNAMIC IRIDESCENT NECK + 2-BONE IK
// ============================================================================
function buildHeroPigeon() {
  const pigeonRoot = new THREE.Group();
  scene.add(pigeonRoot);

  const plumageTex = createPlumageTextures();
  const wingTex = createWingTextures();
  const neckTex = createNeckIridescenceTextures();
  const legTex = createCoralLegTextures();
  const irisTex = createIrisTexture();

  const bodyMat = new THREE.MeshPhysicalMaterial({
    map: plumageTex.map,
    bumpMap: plumageTex.bumpMap,
    bumpScale: 0.0035,
    roughnessMap: plumageTex.roughnessMap,
    roughness: 0.68,
    metalness: 0.02,
    sheen: 0.65,
    sheenRoughness: 0.45,
    sheenColor: new THREE.Color(0xeef3fa),
  });

  const wingMat = new THREE.MeshPhysicalMaterial({
    map: wingTex.map,
    bumpMap: wingTex.bumpMap,
    bumpScale: 0.0045,
    roughness: 0.62,
    metalness: 0.04,
    sheen: 0.50,
    sheenRoughness: 0.5,
    sheenColor: new THREE.Color(0xdbe3ef),
  });

  // Iridescent emerald-and-violet metallic neck plumage!
  const neckMat = new THREE.MeshPhysicalMaterial({
    map: neckTex.map,
    bumpMap: neckTex.bumpMap,
    bumpScale: 0.003,
    roughness: 0.27,
    metalness: 0.46,
    iridescence: 1.0,
    iridescenceIOR: 1.42,
    iridescenceThicknessRange: [210, 560],
    sheen: 0.85,
    sheenRoughness: 0.28,
    sheenColor: new THREE.Color(0xa855f7),
  });

  const headMat = new THREE.MeshPhysicalMaterial({
    color: 0x8b95a5,
    bumpMap: plumageTex.bumpMap,
    bumpScale: 0.002,
    roughness: 0.58,
    sheen: 0.55,
    sheenColor: new THREE.Color(0xdce5f2),
  });

  const beakMat = new THREE.MeshStandardMaterial({
    color: 0x262930,
    roughness: 0.34,
    metalness: 0.12,
  });

  const cereMat = new THREE.MeshStandardMaterial({
    color: 0xe9e6e1,
    roughness: 0.76,
    bumpMap: plumageTex.bumpMap,
    bumpScale: 0.0015,
  });

  const legMat = new THREE.MeshPhysicalMaterial({
    map: legTex.map,
    bumpMap: legTex.bumpMap,
    bumpScale: 0.003,
    roughness: 0.50,
    clearcoat: 0.14,
    clearcoatRoughness: 0.45,
  });

  const clawMat = new THREE.MeshStandardMaterial({
    color: 0x232428,
    roughness: 0.28,
    metalness: 0.15,
  });

  // --------------------------------------------------------------------------
  // 4a. Torso Group (moves at bodyX, bodyY, pitches with ramp slope + stride)
  // --------------------------------------------------------------------------
  const torsoGroup = new THREE.Group();
  pigeonRoot.add(torsoGroup);

  // Sculpted organic pigeon torso & plump dove-gray breast (30 anatomical spine cross-sections!)
  // Local coordinates: +X is forward (chest), -X is rump/tail base
  const bodyProfile = [
    { t: 0.00, x: -0.145, y: 0.016, ry: 0.008, rz: 0.010, keel: 0.0 },
    { t: 0.08, x: -0.122, y: 0.018, ry: 0.024, rz: 0.028, keel: 0.05 },
    { t: 0.18, x: -0.095, y: 0.020, ry: 0.042, rz: 0.046, keel: 0.10 },
    { t: 0.30, x: -0.062, y: 0.020, ry: 0.058, rz: 0.062, keel: 0.18 },
    { t: 0.44, x: -0.025, y: 0.016, ry: 0.070, rz: 0.073, keel: 0.26 },
    { t: 0.58, x: 0.014, y: 0.012, ry: 0.076, rz: 0.076, keel: 0.34 }, // Deep plump pigeon breast keel
    { t: 0.72, x: 0.050, y: 0.014, ry: 0.072, rz: 0.070, keel: 0.32 },
    { t: 0.84, x: 0.078, y: 0.024, ry: 0.058, rz: 0.056, keel: 0.20 },
    { t: 0.93, x: 0.094, y: 0.038, ry: 0.040, rz: 0.040, keel: 0.08 },
    { t: 1.00, x: 0.102, y: 0.050, ry: 0.024, rz: 0.024, keel: 0.0 },
  ];

  // Interpolate into 32 smooth sections
  const denseBodySections = [];
  const curvePts = bodyProfile.map((p) => new THREE.Vector3(p.x, p.y, 0));
  const spineCurve = new THREE.CatmullRomCurve3(curvePts);
  const ryCurve = new THREE.SplineCurve(bodyProfile.map((p) => new THREE.Vector2(p.t, p.ry)));
  const rzCurve = new THREE.SplineCurve(bodyProfile.map((p) => new THREE.Vector2(p.t, p.rz)));

  for (let i = 0; i <= 32; i++) {
    const u = i / 32;
    const pt = spineCurve.getPoint(u);
    const ry = Math.max(0.004, ryCurve.getPoint(u).y);
    const rz = Math.max(0.004, rzCurve.getPoint(u).y);
    const keel = Math.sin(Math.pow(u, 0.85) * Math.PI) * 0.28;
    denseBodySections.push({ x: pt.x, y: pt.y, z: 0, ry, rz, keel, crown: 0.06 });
  }
  const bodyGeom = createLoftedGeometry(denseBodySections, 32, true);
  const bodyMesh = new THREE.Mesh(bodyGeom, bodyMat);
  bodyMesh.castShadow = true;
  bodyMesh.receiveShadow = true;
  torsoGroup.add(bodyMesh);

  // Folded Wings (Left & Right sculpted wing covert + primary feather shells with two dark wing bars!)
  const wingPivots = [];
  for (const side of [-1, 1]) {
    const wingPivot = new THREE.Group();
    wingPivot.position.set(0.042, 0.028, side * 0.047);

    const wingSections = [];
    const wSteps = 22;
    for (let i = 0; i <= wSteps; i++) {
      const v = i / wSteps; // 0 at shoulder -> 1 at primary wingtip over tail
      const wx = lerp(0.015, -0.232, Math.pow(v, 0.92));
      const wy = lerp(-0.004, -0.018, v) + Math.sin(v * Math.PI) * 0.010;
      const wz = side * (Math.sin(v * Math.PI * 0.80) * 0.024 - v * 0.030);
      const halfH = Math.sin(Math.pow(v, 0.58) * Math.PI) * 0.054 + 0.004;
      const thick = Math.sin(Math.pow(v, 0.68) * Math.PI) * 0.022 + 0.003;
      wingSections.push({
        x: wx,
        y: wy,
        z: wz,
        ry: halfH,
        rz: thick,
      });
    }
    const wingGeom = createLoftedGeometry(wingSections, 22, true);
    const wingMesh = new THREE.Mesh(wingGeom, wingMat);
    wingMesh.castShadow = true;
    wingMesh.receiveShadow = true;
    wingPivot.add(wingMesh);

    torsoGroup.add(wingPivot);
    wingPivots.push({ pivot: wingPivot, side });
  }

  // Sculpted Tail Fan (7 overlapping rectrix feathers with dark terminal slate band)
  const tailPivot = new THREE.Group();
  tailPivot.position.set(-0.132, 0.018, 0);
  torsoGroup.add(tailPivot);

  const tailCanvas = makeCanvas(128, 256);
  const tCtx = tailCanvas.getContext('2d');
  const tg = tCtx.createLinearGradient(0, 0, 0, 256);
  tg.addColorStop(0.0, '#7c8696');
  tg.addColorStop(0.66, '#707a8a');
  tg.addColorStop(0.73, '#1e222a'); // Classic dark terminal pigeon tail band
  tg.addColorStop(0.92, '#1c2028');
  tg.addColorStop(1.0, '#5a6372');
  tCtx.fillStyle = tg;
  tCtx.fillRect(0, 0, 128, 256);
  const tailMat = new THREE.MeshStandardMaterial({
    map: finishTexture(tailCanvas, true, 1, 1),
    bumpMap: wingTex.bumpMap,
    bumpScale: 0.002,
    roughness: 0.66,
  });

  const featherShape = new THREE.Shape();
  featherShape.moveTo(0, -0.011);
  featherShape.lineTo(-0.145, -0.017);
  featherShape.quadraticCurveTo(-0.165, 0, -0.145, 0.017);
  featherShape.lineTo(0, 0.011);
  featherShape.closePath();

  const featherGeom = new THREE.ExtrudeGeometry(featherShape, {
    depth: 0.0028,
    bevelEnabled: true,
    bevelSize: 0.001,
    bevelThickness: 0.001,
    bevelSegments: 1,
  });
  featherGeom.rotateX(Math.PI / 2);
  // Map UVs along feather length (-X) so terminal band lands cleanly near tip
  const fPos = featherGeom.attributes.position;
  const fUv = featherGeom.attributes.uv;
  for (let i = 0; i < fPos.count; i++) {
    fUv.setXY(i, fPos.getZ(i) * 20 + 0.5, clamp(-fPos.getX(i) / 0.165, 0, 1));
  }

  for (let f = -3; f <= 3; f++) {
    const fm = new THREE.Mesh(featherGeom, tailMat);
    fm.rotation.y = f * 0.075;
    fm.rotation.z = 0.08 + Math.abs(f) * 0.008;
    fm.position.y = -Math.abs(f) * 0.0012;
    fm.castShadow = true;
    tailPivot.add(fm);
  }

  // --------------------------------------------------------------------------
  // 4b. Head Group (World-positioned independently for exact world-space hold!)
  // --------------------------------------------------------------------------
  const headGroup = new THREE.Group();
  pigeonRoot.add(headGroup);

  // Sculpted Avian Cranium (LatheGeometry asymmetrically shaped into smooth pigeon crown & nape)
  const skullPts = [];
  for (let i = 0; i <= 22; i++) {
    const v = i / 22;
    const a = v * Math.PI;
    const r = Math.sin(a) * (0.036 + 0.004 * Math.sin(v * Math.PI * 2));
    const y = -Math.cos(a) * 0.038;
    skullPts.push(new THREE.Vector2(r, y));
  }
  const skullGeom = new THREE.LatheGeometry(skullPts, 28);
  // Subtle avian cranial elongation (+X toward forehead/beak)
  const sPos = skullGeom.attributes.position;
  for (let i = 0; i < sPos.count; i++) {
    let x = sPos.getX(i);
    let y = sPos.getY(i);
    let z = sPos.getZ(i);
    x *= 1.18;
    if (x > 0 && y < 0.01) x += 0.005 * (1 - Math.abs(y) * 18);
    z *= 0.90;
    sPos.setXYZ(i, x, y, z);
  }
  skullGeom.computeVertexNormals();
  const skullMesh = new THREE.Mesh(skullGeom, headMat);
  skullMesh.castShadow = true;
  skullMesh.receiveShadow = true;
  headGroup.add(skullMesh);

  // Tapered Dark Beak (Upper & Lower Mandible Lofted Geometry) + Pale Fleshy Cere
  const beakSections = [
    { x: 0.034, y: -0.004, z: 0, ry: 0.0105, rz: 0.011, flattenBottom: 0.1 },
    { x: 0.050, y: -0.005, z: 0, ry: 0.0072, rz: 0.0075, flattenBottom: 0.1 },
    { x: 0.066, y: -0.007, z: 0, ry: 0.0042, rz: 0.0042, flattenBottom: 0.05 },
    { x: 0.077, y: -0.010, z: 0, ry: 0.0014, rz: 0.0015 },
  ];
  const beakMesh = new THREE.Mesh(createLoftedGeometry(beakSections, 18, true), beakMat);
  beakMesh.castShadow = true;
  headGroup.add(beakMesh);

  // Pale Fleshy Cere at Base of Upper Beak
  const cerePts = [];
  for (let i = 0; i <= 14; i++) {
    const a = (i / 14) * Math.PI;
    cerePts.push(new THREE.Vector2(Math.sin(a) * 0.0105, -Math.cos(a) * 0.009));
  }
  const cereMesh = new THREE.Mesh(new THREE.LatheGeometry(cerePts, 18), cereMat);
  cereMesh.position.set(0.043, 0.002, 0);
  cereMesh.scale.set(1.15, 0.82, 1.05);
  cereMesh.rotation.z = -0.35;
  headGroup.add(cereMesh);

  // Expressive Orange-Amber Eyes (Left & Right) with Pale Orbital Ring & Glossy Clearcoat Cornea
  const irisMat = new THREE.MeshStandardMaterial({
    map: irisTex,
    roughness: 0.18,
    metalness: 0.05,
    side: THREE.DoubleSide,
  });
  const corneaMat = new THREE.MeshPhysicalMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.20,
    roughness: 0.01,
    metalness: 0.0,
    ior: 1.44,
    clearcoat: 1.0,
    clearcoatRoughness: 0.01,
  });

  const ringCurvePts = [];
  for (let i = 0; i < 20; i++) {
    const a = (i / 20) * Math.PI * 2;
    ringCurvePts.push(new THREE.Vector3(Math.cos(a) * 0.0096, Math.sin(a) * 0.0096, 0));
  }
  const orbitalRingGeom = new THREE.TubeGeometry(
    new THREE.CatmullRomCurve3(ringCurvePts, true),
    24,
    0.0015,
    8,
    true
  );

  const irisDomeGeom = new THREE.LatheGeometry(
    [
      new THREE.Vector2(0, 0.0034),
      new THREE.Vector2(0.0046, 0.0029),
      new THREE.Vector2(0.0086, 0.0012),
      new THREE.Vector2(0.0092, -0.0005),
    ],
    22
  );
  irisDomeGeom.rotateX(Math.PI / 2);
  // Planar UV projection for crisp radial orange-amber iris & black pupil
  const irPos = irisDomeGeom.attributes.position;
  const irUv = irisDomeGeom.attributes.uv;
  for (let i = 0; i < irPos.count; i++) {
    irUv.setXY(i, irPos.getX(i) / 0.0184 + 0.5, irPos.getY(i) / 0.0184 + 0.5);
  }
  irisDomeGeom.computeVertexNormals();

  const corneaDomeGeom = new THREE.LatheGeometry(
    [
      new THREE.Vector2(0, 0.0048),
      new THREE.Vector2(0.0054, 0.0042),
      new THREE.Vector2(0.0084, 0.0022),
      new THREE.Vector2(0.0094, -0.0005),
    ],
    22
  );
  corneaDomeGeom.rotateX(Math.PI / 2);

  let rightEyeAnchor = null;

  for (const side of [-1, 1]) {
    const eyeSocket = new THREE.Group();
    // Positioned cleanly proud of the lateral cheek skull surface so vivid amber iris & pupil shine clearly!
    eyeSocket.position.set(0.016, 0.007, side * 0.0318);
    eyeSocket.rotation.y = side > 0 ? 0.34 : Math.PI - 0.34;

    const ring = new THREE.Mesh(orbitalRingGeom, cereMat);
    const iris = new THREE.Mesh(irisDomeGeom, irisMat);
    const cornea = new THREE.Mesh(corneaDomeGeom, corneaMat);

    // Crisp specular catchlight dot in upper-front quadrant of eye
    const catchDot = new THREE.Mesh(
      new THREE.LatheGeometry(
        [new THREE.Vector2(0, -0.0017), new THREE.Vector2(0.0017, 0), new THREE.Vector2(0, 0.0017)],
        10
      ),
      new THREE.MeshBasicMaterial({ color: 0xffffff })
    );
    catchDot.position.set(0.0024 * side, 0.0026, 0.0048);

    eyeSocket.add(ring, iris, cornea, catchDot);
    headGroup.add(eyeSocket);

    if (side > 0) {
      rightEyeAnchor = eyeSocket;
    }
  }

  // --------------------------------------------------------------------------
  // 4c. Real-Time Dynamic Iridescent Neck Mesh (Seamless Bezier Skinning!)
  // --------------------------------------------------------------------------
  const NECK_RINGS = 18;
  const NECK_RADIAL = 26;
  const neckVertCount = NECK_RINGS * (NECK_RADIAL + 1);
  const neckPositions = new Float32Array(neckVertCount * 3);
  const neckUvs = new Float32Array(neckVertCount * 2);
  const neckIndices = [];

  for (let i = 0; i < NECK_RINGS; i++) {
    const v = i / (NECK_RINGS - 1);
    for (let j = 0; j <= NECK_RADIAL; j++) {
      const u = j / NECK_RADIAL;
      const idx = (i * (NECK_RADIAL + 1) + j) * 2;
      neckUvs[idx] = u;
      neckUvs[idx + 1] = v;
    }
  }
  const nStride = NECK_RADIAL + 1;
  for (let i = 0; i < NECK_RINGS - 1; i++) {
    for (let j = 0; j < NECK_RADIAL; j++) {
      const a = i * nStride + j;
      const b = (i + 1) * nStride + j;
      const c = (i + 1) * nStride + (j + 1);
      const d = i * nStride + (j + 1);
      neckIndices.push(a, b, d, b, c, d);
    }
  }

  const neckGeom = new THREE.BufferGeometry();
  neckGeom.setAttribute('position', new THREE.BufferAttribute(neckPositions, 3));
  neckGeom.setAttribute('uv', new THREE.BufferAttribute(neckUvs, 2));
  neckGeom.setIndex(neckIndices);

  const neckMesh = new THREE.Mesh(neckGeom, neckMat);
  neckMesh.castShadow = true;
  neckMesh.receiveShadow = true;
  neckMesh.frustumCulled = false;
  pigeonRoot.add(neckMesh);

  const bezP0 = new THREE.Vector3();
  const bezP1 = new THREE.Vector3();
  const bezP2 = new THREE.Vector3();
  const bezP3 = new THREE.Vector3();
  const neckCurve = new THREE.CubicBezierCurve3(bezP0, bezP1, bezP2, bezP3);
  const tmpPt = new THREE.Vector3();
  const tmpTan = new THREE.Vector3();

  function updateDynamicNeck(collarWorld, skullBaseWorld) {
    bezP0.copy(collarWorld);
    bezP3.copy(skullBaseWorld);

    const dy = Math.max(0.04, bezP3.y - bezP0.y);
    const dx = bezP3.x - bezP0.x;
    // Smooth organic avian S-curve that never flips or bulges past throat/beak!
    bezP1.set(bezP0.x + clamp(dx * 0.25, -0.025, 0.030) + 0.008, bezP0.y + dy * 0.36, 0);
    bezP2.set(bezP3.x - 0.006, bezP0.y + dy * 0.70, 0);

    const span = Math.hypot(dx, dy);
    const compressionBoost = clamp((0.105 - span) * 0.16, -0.006, 0.009);

    for (let i = 0; i < NECK_RINGS; i++) {
      const v = i / (NECK_RINGS - 1);
      neckCurve.getPoint(v, tmpPt);
      neckCurve.getTangent(v, tmpTan).normalize();

      // Smooth anatomical taper from chest collar (0.048) to skull base (0.032)
      const rxBase = lerp(0.050, 0.032, Math.pow(v, 0.72)) + compressionBoost * Math.sin(v * Math.PI);
      const rzBase = lerp(0.048, 0.031, Math.pow(v, 0.75)) + compressionBoost * 0.7 * Math.sin(v * Math.PI);

      // Gentle tilt of horizontal cross-section ring so rings stay perpendicular-ish without ever twisting 180 deg!
      const tiltY = -clamp(tmpTan.x, -0.65, 0.65) * 0.42;

      for (let j = 0; j <= NECK_RADIAL; j++) {
        const theta = (j / NECK_RADIAL) * Math.PI * 2;
        const cosT = Math.cos(theta); // +1 = front throat (+X), -1 = back nape (-X)
        const sinT = Math.sin(theta); // ±1 = left/right sides (±Z)

        // Subtle graceful throat curve on front (+cosT), sleek nape on back
        const throatShape = cosT > 0 ? 1.0 + 0.08 * cosT * (1 - v * 0.65) : 1.0 - 0.04 * (-cosT) * v;
        const rx = rxBase * throatShape;

        const px = tmpPt.x + cosT * rx;
        const py = tmpPt.y + cosT * rx * tiltY;
        const pz = tmpPt.z + sinT * rzBase;

        const pIdx = (i * (NECK_RADIAL + 1) + j) * 3;
        neckPositions[pIdx] = px;
        neckPositions[pIdx + 1] = py;
        neckPositions[pIdx + 2] = pz;
      }
    }

    neckGeom.attributes.position.needsUpdate = true;
    neckGeom.computeVertexNormals();
  }

  // --------------------------------------------------------------------------
  // 4d. Multi-Jointed Pinkish-Coral Legs & 4-Toe Feet with Analytic 2-Bone IK
  // --------------------------------------------------------------------------
  const L1 = 0.074; // Upper feathered/scaled tibiotarsus segment
  const L2 = 0.072; // Lower scaly tarsometatarsus segment
  const ANKLE_PAD_H = 0.008;

  function createSingleLegRig(side) {
    const legRoot = new THREE.Group();
    pigeonRoot.add(legRoot);

    // Joint 1: Hip -> Upper leg (tibiotarsus with feathered drumstick cuff)
    const hipJoint = new THREE.Group();
    legRoot.add(hipJoint);

    const cuffPts = [
      new THREE.Vector2(0, 0.006),
      new THREE.Vector2(0.025, 0.0),
      new THREE.Vector2(0.022, -L1 * 0.45),
      new THREE.Vector2(0.012, -L1 * 0.78),
      new THREE.Vector2(0, -L1 * 0.80),
    ];
    const featheredDrumstick = new THREE.Mesh(new THREE.LatheGeometry(cuffPts, 18), bodyMat);
    featheredDrumstick.castShadow = true;
    hipJoint.add(featheredDrumstick);

    const upperCoralPts = [
      new THREE.Vector2(0, -L1 * 0.65),
      new THREE.Vector2(0.0105, -L1 * 0.72),
      new THREE.Vector2(0.0095, -L1),
      new THREE.Vector2(0, -L1 - 0.004),
    ];
    const upperCoral = new THREE.Mesh(new THREE.LatheGeometry(upperCoralPts, 14), legMat);
    upperCoral.castShadow = true;
    hipJoint.add(upperCoral);

    // Joint 2: Intertarsal ("hock" / backward-bending avian ankle-knee joint) -> Tarsometatarsus
    const hockJoint = new THREE.Group();
    hockJoint.position.set(0, -L1, 0);
    hipJoint.add(hockJoint);

    const hockKnob = new THREE.Mesh(
      new THREE.LatheGeometry(
        [
          new THREE.Vector2(0, -0.010),
          new THREE.Vector2(0.0105, -0.004),
          new THREE.Vector2(0.011, 0.002),
          new THREE.Vector2(0, 0.010),
        ],
        14
      ),
      legMat
    );
    hockJoint.add(hockKnob);

    const tarsusPts = [
      new THREE.Vector2(0, 0),
      new THREE.Vector2(0.0092, -0.004),
      new THREE.Vector2(0.0076, -L2 * 0.55),
      new THREE.Vector2(0.0084, -L2),
      new THREE.Vector2(0, -L2 - 0.004),
    ];
    const tarsusMesh = new THREE.Mesh(new THREE.LatheGeometry(tarsusPts, 16), legMat);
    tarsusMesh.castShadow = true;
    hockJoint.add(tarsusMesh);

    // Joint 3: Foot Pad + 3 Articulated Forward Toes + 1 Rear Hallux
    const footJoint = new THREE.Group();
    footJoint.position.set(0, -L2, 0);
    hockJoint.add(footJoint);

    const footPad = new THREE.Mesh(
      new THREE.LatheGeometry(
        [
          new THREE.Vector2(0, -0.006),
          new THREE.Vector2(0.010, -0.003),
          new THREE.Vector2(0.009, 0.003),
          new THREE.Vector2(0, 0.006),
        ],
        14
      ),
      legMat
    );
    footJoint.add(footPad);

    const toeConfigs = [
      { yaw: 0.0, len: 0.044, r: 0.0046, isRear: false },          // Middle forward toe (digit III)
      { yaw: 0.44, len: 0.034, r: 0.0040, isRear: false },         // Outer/Inner toe
      { yaw: -0.44, len: 0.034, r: 0.0040, isRear: false },        // Opposite forward toe
      { yaw: Math.PI, len: 0.022, r: 0.0038, isRear: true },       // Rear hallux (digit I)
    ];

    const toePivots = [];
    for (const tc of toeConfigs) {
      const tp = new THREE.Group();
      tp.rotation.y = tc.yaw;
      footJoint.add(tp);

      // Sculpted organic phalange toe (Lofted tapered curve) + curved dark keratin claw
      const toeSections = [
        { x: 0.002, y: -0.001, z: 0, ry: tc.r, rz: tc.r, flattenBottom: 0.35 },
        { x: tc.len * 0.45, y: -0.0015, z: 0, ry: tc.r * 0.88, rz: tc.r * 0.88, flattenBottom: 0.35 },
        { x: tc.len * 0.85, y: -0.002, z: 0, ry: tc.r * 0.72, rz: tc.r * 0.72, flattenBottom: 0.30 },
        { x: tc.len, y: -0.0025, z: 0, ry: tc.r * 0.48, rz: tc.r * 0.48 },
      ];
      const toeMesh = new THREE.Mesh(createLoftedGeometry(toeSections, 12, true), legMat);
      toeMesh.castShadow = true;
      tp.add(toeMesh);

      const clawSections = [
        { x: tc.len - 0.001, y: -0.002, z: 0, ry: tc.r * 0.44, rz: tc.r * 0.38 },
        { x: tc.len + 0.006, y: -0.0035, z: 0, ry: tc.r * 0.28, rz: tc.r * 0.24 },
        { x: tc.len + 0.011, y: -0.0065, z: 0, ry: 0.0007, rz: 0.0007 },
      ];
      const clawMesh = new THREE.Mesh(createLoftedGeometry(clawSections, 10, true), clawMat);
      clawMesh.castShadow = true;
      tp.add(clawMesh);

      toePivots.push({ pivot: tp, isRear: tc.isRear });
    }

    return { legRoot, hipJoint, hockJoint, footJoint, toePivots, side };
  }

  const leftLeg = createSingleLegRig(-1);
  const rightLeg = createSingleLegRig(1);

  function solveAvianLegIK(leg, hipWorldX, hipWorldY, footWorldX, footWorldY, liftAmount, surfaceAngle) {
    const zOffset = leg.side * 0.032;
    leg.hipJoint.position.set(hipWorldX, hipWorldY, zOffset);

    const targetAnkleX = footWorldX;
    const targetAnkleY = footWorldY + ANKLE_PAD_H;

    const dx = targetAnkleX - hipWorldX;
    const dy = targetAnkleY - hipWorldY;
    let dist = Math.hypot(dx, dy);
    const maxReach = (L1 + L2) * 0.992;
    const minReach = Math.abs(L1 - L2) + 0.012;
    dist = clamp(dist, minReach, maxReach);

    // Angle from downward vertical (-Y axis): rotZ rotates (0, -L, 0) to (sin(rotZ)*L, -cos(rotZ)*L, 0)!
    const targetAngle = Math.atan2(dx, -dy);

    // Law of cosines for avian intertarsal joint (hock bends BACKWARD, i.e., toward -X!)
    const cosA = clamp((L1 * L1 + dist * dist - L2 * L2) / (2 * L1 * dist), -1, 1);
    const alpha = Math.acos(cosA);

    const cosB = clamp((L1 * L1 + L2 * L2 - dist * dist) / (2 * L1 * L2), -1, 1);
    const beta = Math.acos(cosB);

    // Subtract alpha so upper tibiotarsus angles backward toward hock, then hock bends forward (+X) to foot!
    const theta1 = targetAngle - alpha;
    const theta2 = Math.PI - beta;

    leg.hipJoint.rotation.z = theta1;
    leg.hockJoint.rotation.z = theta2;

    // Keep foot sole parallel to patio/ramp during stance, with natural downward toe curl during airborne swing!
    const swingCurl = clamp(liftAmount / 0.032, 0, 1);
    const worldFootAngle = surfaceAngle - swingCurl * 0.35;
    leg.footJoint.rotation.z = worldFootAngle - (theta1 + theta2);

    for (const tp of leg.toePivots) {
      if (!tp.isRear) {
        tp.pivot.rotation.z = -swingCurl * 0.55;
      } else {
        tp.pivot.rotation.z = -swingCurl * 0.35;
      }
    }
  }

  // Update complete pigeon pose deterministically from kinematic snapshot
  const collarWorld = new THREE.Vector3();
  const skullBaseWorld = new THREE.Vector3();
  const eyeWorld = new THREE.Vector3();
  const chestNodeWorld = new THREE.Vector3();

  function updatePigeon(kin) {
    const t = kin.t;

    // Torso transform
    const stridePitch = Math.sin(kin.stepFrac * Math.PI * 2) * 0.025 * (0.4 + 0.6 * kin.bobWeight);
    const bodyPitch = kin.slopeAngle * 0.85 + stridePitch - 0.04;
    const bodyRoll = Math.sin(kin.u * Math.PI) * 0.028;

    torsoGroup.position.set(kin.bodyX, kin.bodyY, 0);
    torsoGroup.rotation.set(bodyRoll, 0, bodyPitch);

    // Subtle breathing & secondary motion on folded wings and tail fan
    const breathScale = 1 + Math.sin(t * 3.4) * 0.012;
    bodyMesh.scale.set(1, breathScale, breathScale);

    for (const wp of wingPivots) {
      wp.pivot.rotation.y = wp.side * (0.015 + Math.sin(t * 3.4) * 0.012);
      wp.pivot.rotation.z = Math.sin(kin.stepFrac * Math.PI * 2) * 0.018;
    }

    // Counter-balance tail pitch
    const thrustKick = !kin.isHoldPhase ? Math.sin(kin.thrustProgress * Math.PI) * 0.06 * kin.bobWeight : 0;
    tailPivot.rotation.z = -stridePitch * 1.6 - thrustKick + Math.sin(t * 2.6) * 0.015;

    // World-space Head & Eye placement
    const headPitch =
      (!kin.isHoldPhase ? -Math.sin(kin.thrustProgress * Math.PI) * 0.06 * kin.bobWeight : 0) +
      kin.slopeAngle * 0.25;
    headGroup.position.set(kin.headX, kin.headY, 0);
    headGroup.rotation.set(0, 0, headPitch);

    // Seamless dynamic iridescent neck connecting dorsal-anterior chest collar to skull base
    torsoGroup.updateMatrixWorld(true);
    headGroup.updateMatrixWorld(true);
    collarWorld.set(0.062, 0.044, 0).applyMatrix4(torsoGroup.matrixWorld);
    skullBaseWorld.set(-0.006, -0.022, 0).applyMatrix4(headGroup.matrixWorld);

    updateDynamicNeck(collarWorld, skullBaseWorld);

    // Solve 2-Bone IK for both coral legs (zero foot slip!)
    const hipX = kin.bodyX - 0.014;
    const hipY = kin.bodyY - 0.030;
    solveAvianLegIK(
      leftLeg,
      hipX,
      hipY,
      kin.leftX,
      kin.leftY,
      kin.leftLift,
      getSurfaceSlopeAngle(kin.leftX)
    );
    solveAvianLegIK(
      rightLeg,
      hipX,
      hipY,
      kin.rightX,
      kin.rightY,
      kin.rightLift,
      getSurfaceSlopeAngle(kin.rightX)
    );

    pigeonRoot.updateMatrixWorld(true);
    rightEyeAnchor.getWorldPosition(eyeWorld);
    chestNodeWorld.set(0.062, 0.005, 0.072).applyMatrix4(torsoGroup.matrixWorld);

    return {
      eyeWorld: eyeWorld.clone(),
      chestWorld: chestNodeWorld.clone(),
      headWorld: headGroup.position.clone(),
    };
  }

  return { pigeonRoot, headGroup, torsoGroup, updatePigeon };
}

// ============================================================================
// 5. DYNAMIC 9-BEAT CAMERA CHOREOGRAPHY & DEPTH-OF-FIELD RACK FOCUS
// ============================================================================
function evaluateCameraRig(t, kin, anchors) {
  // Smooth continuous camera evaluation across all 9 beats by blending clean shot virtual cameras!
  const eyeX = anchors.eyeWorld.x;
  const eyeY = anchors.eyeWorld.y;
  const bodyX = kin.bodyX;
  const bodyY = kin.bodyY;

  // Organic handheld micro-sway (suppressed when locked onto scientific measurement in Beats 3 & 8!)
  const lockSuppression =
    (1 - smoothstep(4.8, 5.3, t) * (1 - smoothstep(9.0, 9.5, t))) *
    (1 - smoothstep(21.9, 22.4, t) * (1 - smoothstep(25.6, 26.1, t)));
  const swayX = Math.sin(t * 1.15) * 0.005 * lockSuppression;
  const swayY = Math.cos(t * 1.45) * 0.004 * lockSuppression;

  // Shot 1 (Beat 1: 0..3s): Low-angle ground-level tracking shot + smooth inward dolly
  const s1Progress = clamp(t / 3.0, 0, 1);
  const cam1 = {
    pos: new THREE.Vector3(bodyX + 0.05, 0.24 - s1Progress * 0.015, lerp(1.38, 1.16, smoothstep(0, 1, s1Progress))),
    look: new THREE.Vector3(bodyX + 0.06, 0.17, 0.0),
    fov: 35,
    aperture: 0.0014,
    focusPos: anchors.eyeWorld,
  };

  // Shot 2 (Beat 2: 3..5s): Dolly-in medium close-up framing head, neck, and plumb line to floor
  const cam2 = {
    pos: new THREE.Vector3(eyeX - 0.02, 0.245, 0.90),
    look: new THREE.Vector3(eyeX - 0.01, 0.145, 0.0),
    fov: 33,
    aperture: 0.0017,
    focusPos: anchors.eyeWorld,
  };

  // Shot 3 (Beat 3: 5..9s): Locked rock-solid onto world-space Beat 3 Eye Coordinate!
  const b3X = kin.beat3AnchorX + 0.018;
  const cam3 = {
    pos: new THREE.Vector3(b3X - 0.02, 0.245, 0.92),
    look: new THREE.Vector3(b3X - 0.01, 0.145, 0.0),
    fov: 33,
    aperture: 0.0017,
    focusPos: new THREE.Vector3(b3X, eyeY, 0.03),
  };

  // Shot 4 (Beat 4: 9..12s): Crisp whip-pan onto new anchor + subtle zoom pulse showing ghost & stride bracket
  const whip = smootherstep(9.0, 9.68, t);
  const zoomPulse = Math.sin(clamp((t - 9.05) / 0.75, 0, 1) * Math.PI) * 0.06;
  const target4X = lerp(b3X, Math.max(kin.beat4AnchorX + 0.018, eyeX - 0.02), whip);
  const cam4 = {
    pos: new THREE.Vector3(target4X - 0.04, 0.25, 0.98 - zoomPulse),
    look: new THREE.Vector3(target4X - 0.04, 0.14, 0.0),
    fov: 34,
    aperture: 0.0016,
    focusPos: anchors.eyeWorld,
  };

  // Shot 5 (Beat 5: 12..16s): Tight side-profile tracking shot leaving upper-left frame open for RETINA VIEW PiP!
  // Placing pigeon slightly right/lower-center (look.x = eyeX - 0.09, look.y = 0.24) gives generous headroom for upper-left PiP!
  const cam5 = {
    pos: new THREE.Vector3(eyeX - 0.08, 0.29, 1.06),
    look: new THREE.Vector3(eyeX - 0.08, 0.23, 0.0),
    fov: 35,
    aperture: 0.0015,
    focusPos: anchors.eyeWorld,
  };

  // Shot 6 (Beat 6: 16..19s): Diagonal crane-out & pan right revealing treadmill, park bench, and BIO-LAB figure!
  // Keeps pigeon in lower-left/center rule-of-thirds while bench + observer sit cleanly in upper-right!
  const s6 = smoothstep(16.0, 18.8, t);
  const cam6 = {
    pos: new THREE.Vector3(lerp(1.45, 2.02, s6), lerp(0.46, 0.58, s6), lerp(1.65, 2.38, s6)),
    look: new THREE.Vector3(lerp(1.55, 2.06, s6), lerp(0.28, 0.37, s6), -0.32),
    fov: 38,
    aperture: 0.00075, // Slightly deeper DOF so observer on bench is softly sharp while background house blurs!
    focusPos: new THREE.Vector3(bodyX, bodyY + 0.08, -0.22),
  };

  // Shot 7 (Beat 7: 19..22s): Gentle arc-in toward treadmill side profile showing steady head & scrolling belt slats
  const s7 = smoothstep(19.0, 22.0, t);
  const arcAngle = lerp(0.18, -0.06, s7);
  const dist7 = lerp(1.58, 1.18, s7);
  const cam7 = {
    pos: new THREE.Vector3(1.95 + Math.sin(arcAngle) * dist7, lerp(0.42, 0.33, s7), Math.cos(arcAngle) * dist7),
    look: new THREE.Vector3(1.96, 0.23, -0.04),
    fov: 35,
    aperture: 0.0013,
    focusPos: anchors.eyeWorld,
  };

  // Shot 8 (Beat 8: 22..26s): Steady medium close-up with subtle drift for "0 mm SHIFT" Stationary Retina Proof
  const drift8 = (t - 22.0) * 0.012;
  const cam8 = {
    pos: new THREE.Vector3(1.96 + drift8, 0.325, 0.96),
    look: new THREE.Vector3(1.96 + drift8 * 0.5, 0.235, 0.0),
    fov: 33,
    aperture: 0.0016,
    focusPos: anchors.eyeWorld,
  };

  // Shot 9 (Beat 9: 26..32.5s): Balanced wide-medium composition holding steady as pigeon steps off ramp,
  // resumes classic pause-and-lunge head-bobbing across patio tiles, and exits frame right while observer nods!
  const s9 = smoothstep(26.0, 28.4, t);
  const cam9 = {
    pos: new THREE.Vector3(lerp(2.12, 2.38, s9), lerp(0.45, 0.53, s9), lerp(1.85, 2.32, s9)),
    look: new THREE.Vector3(lerp(2.18, 2.46, s9), lerp(0.30, 0.34, s9), -0.28),
    fov: 38,
    aperture: 0.0008,
    focusPos: new THREE.Vector3(clamp(bodyX, 1.95, 2.85), 0.28, -0.20),
  };

  function blendCams(a, b, w) {
    if (w <= 0) return a;
    if (w >= 1) return b;
    return {
      pos: a.pos.clone().lerp(b.pos, w),
      look: a.look.clone().lerp(b.look, w),
      fov: lerp(a.fov, b.fov, w),
      aperture: lerp(a.aperture, b.aperture, w),
      focusPos: a.focusPos.clone().lerp(b.focusPos, w),
    };
  }

  let active = cam1;
  active = blendCams(active, cam2, smootherstep(2.75, 3.45, t));
  active = blendCams(active, cam3, smootherstep(4.75, 5.25, t));
  active = blendCams(active, cam4, smootherstep(8.96, 9.12, t));
  active = blendCams(active, cam5, smootherstep(11.65, 12.35, t));
  active = blendCams(active, cam6, smootherstep(15.85, 16.85, t));
  active = blendCams(active, cam7, smootherstep(18.75, 19.65, t));
  active = blendCams(active, cam8, smootherstep(21.75, 22.45, t));
  active = blendCams(active, cam9, smootherstep(25.85, 26.85, t));

  camera.position.set(active.pos.x + swayX, active.pos.y + swayY, active.pos.z);
  camera.lookAt(active.look.x + swayX * 0.4, active.look.y + swayY * 0.4, active.look.z);
  if (Math.abs(camera.fov - active.fov) > 1e-4) {
    camera.fov = active.fov;
    camera.updateProjectionMatrix();
  }
  camera.updateMatrixWorld(true);

  // Exact view-space depth focus for BokehPass so hero subject has 0.0px blur!
  const camForward = new THREE.Vector3();
  camera.getWorldDirection(camForward);
  const exactViewDepth = active.focusPos.clone().sub(camera.position).dot(camForward);
  bokehPass.uniforms['focus'].value = Math.max(0.4, exactViewDepth);
  bokehPass.uniforms['aperture'].value = active.aperture;
  bokehPass.uniforms['nearClip'].value = camera.near;
  bokehPass.uniforms['farClip'].value = camera.far;

  // Keep directional shadow map centered tightly on active scene area
  const shadowFocusX = clamp(bodyX, -1.5, 3.4);
  sunLight.position.set(shadowFocusX + 2.8, 6.2, 3.4);
  sunLight.target.position.set(shadowFocusX, 0.2, -0.3);
  sunLight.target.updateMatrixWorld(true);
}

// ============================================================================
// 6. 2D SCIENTIFIC HUD OVERLAYS, RETINA PIP LENS & SYNCHRONIZED CAPTIONS
// ============================================================================
function projectTo2D(worldVec) {
  const v = worldVec.clone().project(camera);
  return {
    x: (v.x * 0.5 + 0.5) * WIDTH,
    y: (-v.y * 0.5 + 0.5) * HEIGHT,
    visible: v.z < 1.0,
  };
}

function renderStabilizedRetinaView(anchors) {
  // Position stabilized first-person retinaCamera at the pigeon's eye, looking steadily at the gold reference patio tile (1.00, 0, 0)
  // Angle slightly downward/oblique so the open sandstone tile grid and locked gold reference tile fill the lens cleanly!
  const eye = anchors.eyeWorld;
  retinaCamera.position.set(Math.min(eye.x + 0.045, 0.72), eye.y + 0.055, 0.16);
  retinaCamera.lookAt(1.00, 0.0, 0.0);
  retinaCamera.updateMatrixWorld(true);

  const prevFog = scene.fog;
  renderer.setRenderTarget(retinaRenderTarget);
  renderer.clear();
  renderer.render(scene, retinaCamera);
  renderer.readRenderTargetPixels(retinaRenderTarget, 0, 0, RETINA_RES, RETINA_RES, retinaPixelBuf);
  renderer.setRenderTarget(null);
  scene.fog = prevFog;

  // Flip Y from WebGL bottom-up coordinates into 2D Canvas ImageData
  const dst = retinaImgData.data;
  for (let y = 0; y < RETINA_RES; y++) {
    const srcRow = (RETINA_RES - 1 - y) * RETINA_RES * 4;
    const dstRow = y * RETINA_RES * 4;
    for (let x = 0; x < RETINA_RES * 4; x += 4) {
      dst[dstRow + x] = retinaPixelBuf[srcRow + x];
      dst[dstRow + x + 1] = retinaPixelBuf[srcRow + x + 1];
      dst[dstRow + x + 2] = retinaPixelBuf[srcRow + x + 2];
      dst[dstRow + x + 3] = 255;
    }
  }
  retinaOffscreenCtx.putImageData(retinaImgData, 0, 0);
}

function drawTargetReticle(ctx, x, y, alpha, scale = 1.0, pulseTime = 0, label = '') {
  if (alpha <= 0.005) return;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  ctx.globalAlpha = alpha;

  // Outer golden segmented ring
  const rot = pulseTime * 0.45;
  ctx.save();
  ctx.rotate(rot);
  ctx.strokeStyle = '#ffd166';
  ctx.lineWidth = 3.2;
  for (let k = 0; k < 4; k++) {
    const a0 = k * (Math.PI / 2) + 0.22;
    const a1 = (k + 1) * (Math.PI / 2) - 0.22;
    ctx.beginPath();
    ctx.arc(0, 0, 34, a0, a1);
    ctx.stroke();
  }
  ctx.restore();

  // Crisp inner white locking ring + corner ticks
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.arc(0, 0, 20, 0, Math.PI * 2);
  ctx.stroke();

  for (let k = 0; k < 4; k++) {
    const a = k * (Math.PI / 2);
    ctx.beginPath();
    ctx.moveTo(Math.cos(a) * 24, Math.sin(a) * 24);
    ctx.lineTo(Math.cos(a) * 42, Math.sin(a) * 42);
    ctx.stroke();
  }

  // Center gold lock dot
  ctx.fillStyle = '#ffd166';
  ctx.beginPath();
  ctx.arc(0, 0, 4.5, 0, Math.PI * 2);
  ctx.fill();

  if (label) {
    ctx.font = '700 20px "Inter", "Segoe UI", sans-serif';
    const tw = ctx.measureText(label).width;
    ctx.fillStyle = 'rgba(12, 18, 28, 0.82)';
    ctx.beginPath();
    ctx.roundRect(44, -44, tw + 24, 34, 8);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 209, 102, 0.75)';
    ctx.lineWidth = 1.6;
    ctx.stroke();

    ctx.fillStyle = '#ffd166';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, 56, -27);
  }

  ctx.restore();
}

function drawGroundProjectedRing(ctx, worldX, worldY, worldZ, alpha, t) {
  if (alpha <= 0.005) return;
  ctx.save();
  ctx.globalAlpha = alpha;

  for (const r of [0.032, 0.068, 0.105]) {
    ctx.beginPath();
    const segs = 36;
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const p = projectTo2D(new THREE.Vector3(worldX + Math.cos(a) * r, worldY + 0.003, worldZ + Math.sin(a) * r));
      if (i === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    }
    ctx.strokeStyle = r < 0.04 ? '#ffffff' : '#ffd166';
    ctx.lineWidth = r < 0.07 ? 3.0 : 2.0;
    ctx.globalAlpha = alpha * (r > 0.09 ? 0.5 + 0.25 * Math.sin(t * 4) : 0.92);
    ctx.stroke();
  }
  ctx.restore();
}

function drawHUD(ctx, t, kin, anchors) {
  ctx.clearRect(0, 0, WIDTH, HEIGHT);

  const eye2D = projectTo2D(anchors.eyeWorld);
  const floorUnderEyeY = getSurfaceHeight(anchors.eyeWorld.x);
  const floorEye2D = projectTo2D(new THREE.Vector3(anchors.eyeWorld.x, floorUnderEyeY + 0.003, anchors.eyeWorld.z));

  // --------------------------------------------------------------------------
  // BEAT 2, 3, 4: Eye Lock Reticle + Golden Plumb Line + Ground Target Ring (3.1s .. 12.2s)
  // --------------------------------------------------------------------------
  const hudPhase1Alpha = smoothstep(3.08, 3.42, t) * (1 - smoothstep(11.85, 12.25, t));
  if (hudPhase1Alpha > 0.005) {
    const snapScale = lerp(1.55, 1.0, easeOutBack(clamp((t - 3.08) / 0.38, 0, 1)));
    const dropProgress = easeOutCubic(clamp((t - 3.30) / 0.48, 0, 1));

    // Vertical dashed golden plumb line
    ctx.save();
    ctx.globalAlpha = hudPhase1Alpha;
    const endY = lerp(eye2D.y + 36, floorEye2D.y, dropProgress);
    const endX = lerp(eye2D.x, floorEye2D.x, dropProgress);

    ctx.strokeStyle = 'rgba(255, 209, 102, 0.35)';
    ctx.lineWidth = 8;
    ctx.beginPath();
    ctx.moveTo(eye2D.x, eye2D.y + 36);
    ctx.lineTo(endX, endY);
    ctx.stroke();

    ctx.strokeStyle = '#ffd166';
    ctx.lineWidth = 3.2;
    ctx.setLineDash([12, 9]);
    ctx.lineDashOffset = -t * 28;
    ctx.beginPath();
    ctx.moveTo(eye2D.x, eye2D.y + 36);
    ctx.lineTo(endX, endY);
    ctx.stroke();
    ctx.restore();

    drawGroundProjectedRing(
      ctx,
      anchors.eyeWorld.x,
      floorUnderEyeY,
      anchors.eyeWorld.z,
      hudPhase1Alpha * smoothstep(0.65, 1.0, dropProgress),
      t
    );

    const eyeLabel =
      t < 5.0
        ? 'GAZE LOCK'
        : t < 9.0
        ? 'HEAD FROZEN (HOLD)'
        : 'NEW ANCHOR LOCK';
    drawTargetReticle(ctx, eye2D.x, eye2D.y, hudPhase1Alpha, snapScale, t, eyeLabel);
  }

  // --------------------------------------------------------------------------
  // BEAT 3 (5.0s .. 9.0s): Chest White Node + Glowing Horizontal Golden Vector Arrow
  // --------------------------------------------------------------------------
  const beat3Alpha = smoothstep(5.05, 5.40, t) * (1 - smoothstep(8.82, 9.06, t));
  if (beat3Alpha > 0.005) {
    const chest2D = projectTo2D(anchors.chestWorld);
    const vecGrow = smoothstep(5.2, 8.6, t);
    const arrowTip2D = projectTo2D(
      new THREE.Vector3(anchors.chestWorld.x + 0.08 + vecGrow * 0.14, anchors.chestWorld.y, anchors.chestWorld.z)
    );

    ctx.save();
    ctx.globalAlpha = beat3Alpha;

    // Glowing horizontal golden displacement vector arrow
    ctx.shadowColor = '#ffd166';
    ctx.shadowBlur = 16;
    ctx.strokeStyle = '#ffd166';
    ctx.lineWidth = 6.5;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(chest2D.x, chest2D.y);
    ctx.lineTo(arrowTip2D.x, chest2D.y);
    ctx.stroke();

    // Arrowhead
    const ah = 18;
    ctx.fillStyle = '#ffd166';
    ctx.beginPath();
    ctx.moveTo(arrowTip2D.x + 6, chest2D.y);
    ctx.lineTo(arrowTip2D.x - ah, chest2D.y - ah * 0.72);
    ctx.lineTo(arrowTip2D.x - ah * 0.65, chest2D.y);
    ctx.lineTo(arrowTip2D.x - ah, chest2D.y + ah * 0.72);
    ctx.closePath();
    ctx.fill();

    // Crisp white node attached to chest
    ctx.shadowBlur = 10;
    ctx.shadowColor = '#ffffff';
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(chest2D.x, chest2D.y, 10.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#111827';
    ctx.lineWidth = 2.5;
    ctx.stroke();

    // Live displacement badge below vector
    const dispMm = Math.round(vecGrow * 175);
    const badgeTxt = `BODY GLIDE  +${dispMm} mm`;
    ctx.shadowBlur = 0;
    ctx.font = '700 20px "Inter", "Segoe UI", sans-serif';
    const bw = ctx.measureText(badgeTxt).width + 26;
    const bx = (chest2D.x + arrowTip2D.x) * 0.5 - bw * 0.5;
    const by = chest2D.y + 24;
    ctx.fillStyle = 'rgba(12, 18, 28, 0.84)';
    ctx.beginPath();
    ctx.roundRect(bx, by, bw, 34, 8);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 209, 102, 0.75)';
    ctx.lineWidth = 1.6;
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(badgeTxt, bx + bw * 0.5, by + 17);
    ctx.restore();
  }

  // --------------------------------------------------------------------------
  // BEAT 4 (9.0s .. 12.0s): Ghosted Head Outline + Triple Chevrons (>>>) + Floor Stride Bracket
  // --------------------------------------------------------------------------
  const beat4Alpha = smoothstep(9.02, 9.25, t) * (1 - smoothstep(11.65, 12.05, t));
  if (beat4Alpha > 0.005) {
    const prevEyeWorld = new THREE.Vector3(kin.beat3AnchorX + 0.018, 0.285, 0.03);
    const newEyeWorld = new THREE.Vector3(kin.beat4AnchorX + 0.018, 0.285, 0.03);
    const prev2D = projectTo2D(prevEyeWorld);
    const curr2D = eye2D;

    // Measure projected pixel radius of cranial silhouette
    const skullTop2D = projectTo2D(new THREE.Vector3(prevEyeWorld.x, prevEyeWorld.y + 0.036, 0.03));
    const headRadPx = Math.max(38, Math.abs(prev2D.y - skullTop2D.y) * 1.15);

    ctx.save();
    ctx.globalAlpha = beat4Alpha;

    // Ghosted dashed pigeon head + beak silhouette at previous world anchor!
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.78)';
    ctx.fillStyle = 'rgba(255, 209, 102, 0.10)';
    ctx.lineWidth = 2.8;
    ctx.setLineDash([9, 7]);
    ctx.beginPath();
    ctx.ellipse(prev2D.x - headRadPx * 0.28, prev2D.y + headRadPx * 0.08, headRadPx * 1.05, headRadPx * 0.92, -0.1, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Ghosted beak triangle
    ctx.beginPath();
    ctx.moveTo(prev2D.x + headRadPx * 0.72, prev2D.y - headRadPx * 0.06);
    ctx.lineTo(prev2D.x + headRadPx * 1.52, prev2D.y + headRadPx * 0.16);
    ctx.lineTo(prev2D.x + headRadPx * 0.68, prev2D.y + headRadPx * 0.28);
    ctx.stroke();
    ctx.setLineDash([]);

    // Small ghost eye anchor marker
    ctx.strokeStyle = '#ffd166';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.arc(prev2D.x, prev2D.y, 8, 0, Math.PI * 2);
    ctx.stroke();

    // Triple Animated Chevron Arrows (>>>) pulsing from previous anchor to new head position!
    const spanX = curr2D.x - prev2D.x;
    if (spanX > 45) {
      for (let c = 0; c < 3; c++) {
        const frac = 0.30 + c * 0.20;
        const cx = prev2D.x + spanX * frac;
        const cy = lerp(prev2D.y, curr2D.y, frac);
        const wave = 0.45 + 0.55 * Math.max(0, Math.sin((t - 9.0) * 7.5 - c * 0.85));
        ctx.globalAlpha = beat4Alpha * wave;
        ctx.strokeStyle = '#ffd166';
        ctx.lineWidth = 5.5;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(cx - 14, cy - 18);
        ctx.lineTo(cx + 6, cy);
        ctx.lineTo(cx - 14, cy + 18);
        ctx.stroke();
      }
    }

    // Horizontal Floor Measurement Bracket marking exact stride distance between anchors!
    ctx.globalAlpha = beat4Alpha * smoothstep(9.28, 9.65, t);
    const flA = projectTo2D(new THREE.Vector3(kin.beat3AnchorX + 0.018, 0.004, 0.08));
    const flB = projectTo2D(new THREE.Vector3(kin.beat4AnchorX + 0.018, 0.004, 0.08));

    ctx.strokeStyle = '#ffd166';
    ctx.lineWidth = 3.5;
    ctx.beginPath();
    ctx.moveTo(flA.x, flA.y - 16);
    ctx.lineTo(flA.x, flA.y + 6);
    ctx.lineTo(flB.x, flB.y + 6);
    ctx.lineTo(flB.x, flB.y - 16);
    ctx.stroke();

    const strideLabel = 'THRUST STRIDE • 175 mm';
    ctx.font = '700 20px "Inter", "Segoe UI", sans-serif';
    const sw = ctx.measureText(strideLabel).width + 26;
    const midX = (flA.x + flB.x) * 0.5;
    const midY = Math.min(flA.y, flB.y) - 36;
    ctx.fillStyle = 'rgba(12, 18, 28, 0.88)';
    ctx.beginPath();
    ctx.roundRect(midX - sw * 0.5, midY - 17, sw, 34, 8);
    ctx.fill();
    ctx.strokeStyle = '#ffd166';
    ctx.lineWidth = 1.8;
    ctx.stroke();

    ctx.fillStyle = '#ffd166';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(strideLabel, midX, midY);
    ctx.restore();
  }

  // --------------------------------------------------------------------------
  // BEAT 5 (12.0s .. 16.0s): Circular "RETINA VIEW" PiP HUD Lens + Leader Line
  // --------------------------------------------------------------------------
  const beat5Alpha = smoothstep(12.05, 12.45, t) * (1 - smoothstep(15.75, 16.18, t));
  if (beat5Alpha > 0.005) {
    renderStabilizedRetinaView(anchors);

    const popScale = easeOutBack(clamp((t - 12.05) / 0.45, 0, 1)) * (t > 15.75 ? 1 - smoothstep(15.75, 16.18, t) * 0.25 : 1);
    const lensX = 285;
    const lensY = 435;
    const lensR = 195 * popScale;

    ctx.save();
    ctx.globalAlpha = beat5Alpha;

    // Dashed leader line connecting lens rim to pigeon's eye reticle
    const dirAngle = Math.atan2(eye2D.y - lensY, eye2D.x - lensX);
    const rimStartX = lensX + Math.cos(dirAngle) * (lensR + 10);
    const rimStartY = lensY + Math.sin(dirAngle) * (lensR + 10);

    ctx.strokeStyle = '#ffd166';
    ctx.lineWidth = 3.0;
    ctx.setLineDash([10, 8]);
    ctx.lineDashOffset = -t * 32;
    ctx.beginPath();
    ctx.moveTo(rimStartX, rimStartY);
    ctx.lineTo(eye2D.x, eye2D.y);
    ctx.stroke();
    ctx.setLineDash([]);

    // Small eye anchor ring
    drawTargetReticle(ctx, eye2D.x, eye2D.y, beat5Alpha, 0.72, t, '');

    // Circular PiP Lens Window
    if (lensR > 12) {
      ctx.save();
      ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
      ctx.shadowBlur = 28;
      ctx.beginPath();
      ctx.arc(lensX, lensY, lensR, 0, Math.PI * 2);
      ctx.fillStyle = '#0b1018';
      ctx.fill();
      ctx.restore();

      ctx.save();
      ctx.beginPath();
      ctx.arc(lensX, lensY, lensR, 0, Math.PI * 2);
      ctx.clip();

      ctx.drawImage(retinaOffscreenCanvas, lensX - lensR, lensY - lensR, lensR * 2, lensR * 2);

      // Optical stabilizer crosshair & crisp corner brackets inside Retina View
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(lensX - lensR * 0.75, lensY);
      ctx.lineTo(lensX - 28, lensY);
      ctx.moveTo(lensX + 28, lensY);
      ctx.lineTo(lensX + lensR * 0.75, lensY);
      ctx.moveTo(lensX, lensY - lensR * 0.75);
      ctx.lineTo(lensX, lensY - 28);
      ctx.moveTo(lensX, lensY + 28);
      ctx.lineTo(lensX, lensY + lensR * 0.75);
      ctx.stroke();

      // Subtle inner vignette & glass reflection
      const vig = ctx.createRadialGradient(lensX, lensY, lensR * 0.62, lensX, lensY, lensR);
      vig.addColorStop(0, 'rgba(0,0,0,0)');
      vig.addColorStop(1, 'rgba(8,14,24,0.52)');
      ctx.fillStyle = vig;
      ctx.fillRect(lensX - lensR, lensY - lensR, lensR * 2, lensR * 2);
      ctx.restore();

      // Double gold & white optical bezel around PiP lens
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 4.5;
      ctx.beginPath();
      ctx.arc(lensX, lensY, lensR, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = '#ffd166';
      ctx.lineWidth = 3.0;
      ctx.beginPath();
      ctx.arc(lensX, lensY, lensR + 9, -0.35 * Math.PI, 0.85 * Math.PI);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(lensX, lensY, lensR + 9, 1.05 * Math.PI, 1.45 * Math.PI);
      ctx.stroke();

      // "RETINA VIEW" top header pill & "LOCKED • NO BLUR" bottom badge
      ctx.fillStyle = 'rgba(12, 18, 28, 0.90)';
      ctx.beginPath();
      ctx.roundRect(lensX - 108, lensY - lensR - 24, 216, 40, 20);
      ctx.fill();
      ctx.strokeStyle = '#ffd166';
      ctx.lineWidth = 2.2;
      ctx.stroke();

      ctx.fillStyle = '#ffd166';
      ctx.font = '800 21px "Inter", "Segoe UI", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('RETINA VIEW', lensX, lensY - lensR - 3);

      ctx.fillStyle = 'rgba(12, 18, 28, 0.88)';
      ctx.beginPath();
      ctx.roundRect(lensX - 122, lensY + lensR - 18, 244, 36, 18);
      ctx.fill();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.65)';
      ctx.lineWidth = 1.6;
      ctx.stroke();

      ctx.fillStyle = '#ffffff';
      ctx.font = '700 18px "Inter", "Segoe UI", sans-serif';
      ctx.fillText('IMAGE LOCKED • 0 BLUR', lensX, lensY + lensR);
    }

    ctx.restore();
  }

  // --------------------------------------------------------------------------
  // BEAT 8 (22.0s .. 26.0s): Stationary Retina Proof (Reticle + Plumb + Horizon + "0 mm SHIFT")
  // --------------------------------------------------------------------------
  const beat8Alpha = smoothstep(22.05, 22.45, t) * (1 - smoothstep(25.75, 26.25, t));
  if (beat8Alpha > 0.005) {
    ctx.save();
    ctx.globalAlpha = beat8Alpha;

    // Horizontal level horizon guide across eye
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.68)';
    ctx.lineWidth = 2.4;
    ctx.setLineDash([16, 8]);
    ctx.beginPath();
    ctx.moveTo(eye2D.x - 310, eye2D.y);
    ctx.lineTo(eye2D.x - 48, eye2D.y);
    ctx.moveTo(eye2D.x + 48, eye2D.y);
    ctx.lineTo(eye2D.x + 310, eye2D.y);
    ctx.stroke();

    // Level tick brackets at ends
    ctx.setLineDash([]);
    ctx.strokeStyle = '#ffd166';
    ctx.lineWidth = 3;
    for (const dir of [-1, 1]) {
      ctx.beginPath();
      ctx.moveTo(eye2D.x + dir * 310, eye2D.y - 14);
      ctx.lineTo(eye2D.x + dir * 310, eye2D.y + 14);
      ctx.stroke();
    }

    // Vertical golden plumb line to treadmill deck
    ctx.strokeStyle = '#ffd166';
    ctx.lineWidth = 3.2;
    ctx.setLineDash([12, 9]);
    ctx.beginPath();
    ctx.moveTo(eye2D.x, eye2D.y + 38);
    ctx.lineTo(floorEye2D.x, floorEye2D.y);
    ctx.stroke();
    ctx.setLineDash([]);

    drawGroundProjectedRing(ctx, anchors.eyeWorld.x, floorUnderEyeY, anchors.eyeWorld.z, beat8Alpha, t);
    drawTargetReticle(ctx, eye2D.x, eye2D.y, beat8Alpha, 1.0, t, '');

    // Prominent "0 mm SHIFT" Telemetry Readout Badge above eye
    const bx = eye2D.x - 148;
    const by = eye2D.y - 156;
    const bw = 296;
    const bh = 88;
    ctx.fillStyle = 'rgba(11, 17, 27, 0.88)';
    ctx.beginPath();
    ctx.roundRect(bx, by, bw, bh, 16);
    ctx.fill();
    ctx.strokeStyle = '#ffd166';
    ctx.lineWidth = 2.6;
    ctx.stroke();

    // Green steady indicator LED dot
    ctx.fillStyle = '#34d399';
    ctx.beginPath();
    ctx.arc(bx + 28, by + 30, 7, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#ffd166';
    ctx.font = '800 30px "Inter", "Segoe UI", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText('0 mm SHIFT', bx + 48, by + 31);

    // Flat stabilized oscilloscope line inside badge
    ctx.strokeStyle = 'rgba(52, 211, 153, 0.85)';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    for (let px = 0; px <= bw - 48; px += 6) {
      const py = by + 64 + Math.sin(px * 0.15 + t * 5) * 0.6;
      if (px === 0) ctx.moveTo(bx + 24 + px, py);
      else ctx.lineTo(bx + 24 + px, py);
    }
    ctx.stroke();

    ctx.restore();
  }

  // --------------------------------------------------------------------------
  // SYNCHRONIZED ON-SCREEN CAPTIONS (ROUNDED DARK PILL + BOLD WHITE + GOLD UNDERLINE)
  // --------------------------------------------------------------------------
  drawSynchronizedCaptions(ctx, t);

  // --------------------------------------------------------------------------
  // BEAT 9 END: Smooth 0.5-Second Fade to Black at 32.0s .. 32.5s
  // --------------------------------------------------------------------------
  if (t >= 32.0) {
    const fadeAlpha = smoothstep(32.0, 32.5, t);
    ctx.save();
    ctx.fillStyle = `rgba(0, 0, 0, ${fadeAlpha.toFixed(4)})`;
    ctx.fillRect(0, 0, WIDTH, HEIGHT);
    ctx.restore();
  }
}

function drawSynchronizedCaptions(ctx, t) {
  let activeCue = null;
  for (const cue of CAPTION_CUES) {
    if (t >= cue.start && t <= cue.end) {
      activeCue = cue;
      break;
    }
  }
  if (!activeCue) return;

  const enterAlpha = smoothstep(activeCue.start, activeCue.start + 0.16, t);
  const exitAlpha = 1 - smoothstep(activeCue.end - 0.18, activeCue.end, t);
  const alpha = enterAlpha * exitAlpha;
  if (alpha <= 0.01) return;

  const slideY = (1 - easeOutCubic(clamp((t - activeCue.start) / 0.22, 0, 1))) * 14;

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.font = '800 40px "Inter", "Segoe UI", "Helvetica Neue", Arial, sans-serif';

  // Word-wrap into balanced lines (max width 860px inside 1080px frame)
  const words = activeCue.text.split(' ');
  const maxLineW = 850;
  const lines = [];
  let currentLine = [];
  let currentW = 0;
  const spaceW = ctx.measureText(' ').width;

  const highlightSet = new Set(activeCue.highlights);

  for (const rawWord of words) {
    const isHL = highlightSet.has(rawWord);
    const w = ctx.measureText(rawWord).width;
    if (currentLine.length > 0 && currentW + spaceW + w > maxLineW) {
      lines.push({ tokens: currentLine, width: currentW });
      currentLine = [{ text: rawWord, width: w, highlight: isHL }];
      currentW = w;
    } else {
      if (currentLine.length > 0) currentW += spaceW;
      currentLine.push({ text: rawWord, width: w, highlight: isHL });
      currentW += w;
    }
  }
  if (currentLine.length > 0) {
    lines.push({ tokens: currentLine, width: currentW });
  }

  const lineHeight = 56;
  const padX = 42;
  const padY = 26;
  const maxRenderedW = Math.max(...lines.map((l) => l.width));
  const boxW = Math.min(960, maxRenderedW + padX * 2);
  const boxH = lines.length * lineHeight + padY * 2;
  const boxX = (WIDTH - boxW) * 0.5;
  const boxY = HEIGHT - 330 - boxH * 0.5 + slideY;

  // Rounded dark translucent pill box
  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.48)';
  ctx.shadowBlur = 24;
  ctx.shadowOffsetY = 8;
  ctx.fillStyle = 'rgba(13, 18, 28, 0.82)';
  ctx.beginPath();
  ctx.roundRect(boxX, boxY, boxW, boxH, 28);
  ctx.fill();
  ctx.restore();

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.roundRect(boxX, boxY, boxW, boxH, 28);
  ctx.stroke();

  // Render bold white text with gold (#ffd166) underlined emphasis words
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    let cursorX = (WIDTH - line.width) * 0.5;
    const baselineY = boxY + padY + (li + 0.76) * lineHeight;

    for (let ti = 0; ti < line.tokens.length; ti++) {
      const tok = line.tokens[ti];
      ctx.fillStyle = tok.highlight ? '#ffd166' : '#ffffff';
      ctx.fillText(tok.text, cursorX, baselineY);

      if (tok.highlight) {
        // Gold underline beneath emphasized word (excluding trailing punctuation width)
        const cleanText = tok.text.replace(/[.,!?;:]+$/, '');
        const cleanW = ctx.measureText(cleanText).width;
        ctx.fillStyle = '#ffd166';
        ctx.beginPath();
        ctx.roundRect(cursorX, baselineY + 7, cleanW, 5, 2.5);
        ctx.fill();
      }

      cursorX += tok.width + spaceW;
    }
  }

  ctx.restore();
}

// ============================================================================
// 7. SCENE INITIALIZATION & DETERMINISTIC window.renderFrame(timeInSeconds)
// ============================================================================
buildDeterministicKinematics();
const envRefs = buildEnvironment();
const treadmillRig = buildMiniTreadmill();
const observerRig = buildBioLabObserver();
const pigeonRig = buildHeroPigeon();

window.renderFrame = function renderFrame(timeInSeconds) {
  const t = clamp(Number(timeInSeconds) || 0, 0, TOTAL_DURATION);

  const kin = sampleKinematics(t);

  // 1. Update treadmill scrolling slats & rollers
  treadmillRig.updateBelt(kin.beltScroll, kin.beltSpeed);

  // 2. Update hero pigeon anatomy, dynamic iridescent neck, and 2-bone IK legs
  const anchors = pigeonRig.updatePigeon(kin);

  // 3. Update seated "BIO-LAB" vinyl collectible observer head tracking, blinking & Beat 9 nod
  observerRig.updateObserver(t, kin.bodyX, kin.bodyY);

  // 4. Update sunlit drifting dust motes
  updateDustMotes(envRefs.dustData, t);

  // 5. Evaluate 9-beat camera choreography & dynamic BokehPass rack-focus
  evaluateCameraRig(t, kin, anchors);

  // 6. Render 3D scene through EffectComposer (RenderPass + BokehPass + UnrealBloomPass + OutputPass)
  composer.render(1 / 60);

  // 7. Render 2D scientific HUD, Retina PiP callout, synchronized captions & fade-to-black
  drawHUD(hudCtx, t, kin, anchors);
};

// Expose kinematic footstep timestamps so render.js can synchronize foley footsteps with 100% precision
window.getAudioSyncEvents = function getAudioSyncEvents() {
  return {
    duration: TOTAL_DURATION,
    footsteps: footstepEvents,
    captions: CAPTION_CUES,
  };
};

// Render initial frame t = 0 immediately and signal readiness to Puppeteer
window.renderFrame(0);
window.__SCENE_READY__ = true;

// Optional interactive live-preview mode when opened directly in a desktop browser (disabled in ?capture=1)
const params = new URLSearchParams(window.location.search);
if (!params.has('capture')) {
  let startWall = performance.now();
  function previewLoop(now) {
    const elapsed = ((now - startWall) / 1000) % (TOTAL_DURATION + 1.0);
    window.renderFrame(Math.min(elapsed, TOTAL_DURATION));
    requestAnimationFrame(previewLoop);
  }
  requestAnimationFrame(previewLoop);
}
