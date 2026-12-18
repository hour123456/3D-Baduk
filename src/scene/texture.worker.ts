import type { TextureWorkerKind, TextureWorkerRequest, TextureWorkerResponse } from './types';

type WorkerGenKind = TextureWorkerKind | 'slate_stone' | 'clamshell_stone';

interface ExtendedRequest extends Omit<TextureWorkerRequest, 'kind'> { kind: WorkerGenKind; }
interface ExtendedResponse extends Omit<TextureWorkerResponse, 'kind'> { kind: WorkerGenKind; }

function hash2D(ix: number, iy: number, seed: number): number {
  let n = (ix * 374761393 + iy * 668265263 + seed * 1442695041) | 0;
  n = (n ^ (n >>> 13)) * 1274126177;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function smoothNoise2D(x: number, y: number, seed: number): number {
  const ix = Math.floor(x), iy = Math.floor(y);
  const fx = x - ix, fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
  const a = hash2D(ix, iy, seed), b = hash2D(ix + 1, iy, seed);
  const c = hash2D(ix, iy + 1, seed), d = hash2D(ix + 1, iy + 1, seed);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

function fbm2D(x: number, y: number, seed: number, octaves = 4): number {
  let val = 0, amp = 0.5, freq = 1;
  for (let i = 0; i < octaves; i++) {
    val += amp * smoothNoise2D(x * freq, y * freq, seed + i * 31);
    freq *= 2.03;
    amp *= 0.5;
  }
  return val;
}

const cb = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : v | 0);

function genKayaTop(w: number, h: number, seed: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let py = 0; py < h; py++) {
    const ny = py / h, nySin = Math.sin(ny * Math.PI * 1.4) * 0.65;
    for (let px = 0; px < w; px++) {
      const nx = px / w, idx = (py * w + px) * 4;
      const warp = fbm2D(nx * 5.5, ny * 2.2, seed + 101, 4) * 0.35;
      const sharpRing = Math.pow(0.5 + 0.5 * Math.sin(((nx + 0.12) * 38 + warp * 5.2 + nySin) * Math.PI * 2), 2.6);
      const fiber = smoothNoise2D(nx * 240, ny * 28, seed + 777) - 0.5;
      const tone = fbm2D(nx * 12, ny * 12, seed + 303, 3) - 0.5;
      out[idx] = cb(210 - sharpRing * 32 + fiber * 11 + tone * 13);
      out[idx + 1] = cb(156 - sharpRing * 30 + fiber * 9 + tone * 10);
      out[idx + 2] = cb(82 - sharpRing * 22 + fiber * 7 + tone * 7);
      out[idx + 3] = 255;
    }
  }
  return out;
}

function genKayaSide(w: number, h: number, seed: number, endGrain: boolean): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  const shade = endGrain ? 0.91 : 0.96;
  for (let py = 0; py < h; py++) {
    const ny = py / h;
    for (let px = 0; px < w; px++) {
      const nx = px / w, idx = (py * w + px) * 4;
      const ring = endGrain
        ? Math.pow(0.5 + 0.5 * Math.sin((Math.hypot((nx - 0.5) * 2.2, (ny - 1.55) * 1.15) + fbm2D(nx * 6, ny * 6, seed + 404, 3) * 0.06) * 95), 2.3)
        : Math.pow(0.5 + 0.5 * Math.sin((ny * 18 + fbm2D(nx * 4, ny * 5, seed + 505, 3) * 0.9) * Math.PI * 2), 2.4);
      const grain = smoothNoise2D(nx * 140, ny * 90, seed + 606) - 0.5;
      out[idx] = cb((214 - ring * 38 + grain * 12) * shade);
      out[idx + 1] = cb((154 - ring * 34 + grain * 10) * shade);
      out[idx + 2] = cb((78 - ring * 24 + grain * 8) * shade);
      out[idx + 3] = 255;
    }
  }
  return out;
}

function genJujube(w: number, h: number, seed: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let py = 0; py < h; py++) {
    const ny = py / h;
    for (let px = 0; px < w; px++) {
      const nx = px / w, idx = (py * w + px) * 4;
      const wave = fbm2D(nx * 3.5, ny * 7.5, seed + 818, 4) * 0.3;
      const band = Math.pow(0.5 + 0.5 * Math.sin((ny * 22 + wave * 6 + Math.sin(nx * Math.PI * 2) * 0.5) * Math.PI), 2.2);
      const fine = smoothNoise2D(nx * 180, ny * 60, seed + 919) - 0.5;
      out[idx] = cb(108 - band * 44 + fine * 10);
      out[idx + 1] = cb(44 - band * 21 + fine * 6);
      out[idx + 2] = cb(24 - band * 13 + fine * 5);
      out[idx + 3] = 255;
    }
  }
  return out;
}

function genTatami(w: number, h: number, seed: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  const sy = 1024 / h, sx = 1024 / w;
  for (let py = 0; py < h; py++) {
    const ny = py / h, rib = 0.5 + 0.5 * Math.sin(py * sy * 1.45);
    for (let px = 0; px < w; px++) {
      const nx = px / w, idx = (py * w + px) * 4;
      if (nx < 0.045 || nx > 0.955) {
        const p = (((px * sx) >> 3) ^ ((py * sy) >> 3)) & 1;
        out[idx] = p ? 44 : 28; out[idx + 1] = p ? 38 : 25; out[idx + 2] = p ? 32 : 22; out[idx + 3] = 255;
        continue;
      }
      const cross = 0.5 + 0.5 * Math.sin(px * sx * 0.22);
      const tone = fbm2D(nx * 14, ny * 6, seed + 515, 3) - 0.5;
      out[idx] = cb(136 - rib * 16 + tone * 16 - cross * 5);
      out[idx + 1] = cb(128 - rib * 15 + tone * 15 - cross * 5);
      out[idx + 2] = cb(92 - rib * 12 + tone * 11 - cross * 4);
      out[idx + 3] = 255;
    }
  }
  return out;
}

function genMaru(w: number, h: number, seed: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let py = 0; py < h; py++) {
    const ny = py / h, pIdx = Math.floor(ny * 8);
    const seam = Math.abs(ny * 8 - Math.round(ny * 8)) < 0.012 ? 0.55 : 1.0;
    const tint = (hash2D(pIdx, 1, seed + 99) - 0.5) * 10;
    for (let px = 0; px < w; px++) {
      const nx = px / w, idx = (py * w + px) * 4;
      const grain = fbm2D(nx * 6 + pIdx * 3.7, ny * 34, seed + 717, 4);
      out[idx] = cb((54 + grain * 22 + tint) * seam);
      out[idx + 1] = cb((36 + grain * 15 + tint * 0.7) * seam);
      out[idx + 2] = cb((24 + grain * 10 + tint * 0.5) * seam);
      out[idx + 3] = 255;
    }
  }
  return out;
}

function genSilk(w: number, h: number, white: boolean): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  const br = white ? 38 : 43, bg = white ? 50 : 32, bb = white ? 48 : 36;
  const ar = white ? 196 : 218, ag = white ? 214 : 174, ab = white ? 178 : 98;
  const step = Math.max(8, Math.round(w / 8)), half = step * 0.5, ringR = step * 0.375;
  for (let py = 0; py < h; py++) {
    const ly = py % step;
    for (let px = 0; px < w; px++) {
      const lx = px % step, idx = (py * w + px) * 4;
      const hit = Math.abs(Math.hypot(lx - half, ly - half) - ringR) < 1.1 || Math.abs(lx - half) < 0.8 || Math.abs(ly - half) < 0.8;
      const m = hit ? 0.18 : 0.0, weave = ((px + py) & 1) === 0 ? 1.03 : 0.97;
      out[idx] = cb((br * (1 - m) + ar * m) * weave);
      out[idx + 1] = cb((bg * (1 - m) + ag * m) * weave);
      out[idx + 2] = cb((bb * (1 - m) + ab * m) * weave);
      out[idx + 3] = 255;
    }
  }
  return out;
}

function genMotherOfPearl(w: number, h: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  const fl: ReadonlyArray<[number, number, number, number]> = [
    [0.297, 0.27, 0.047, 0], [0.531, 0.469, 0.055, 0.44], [0.676, 0.34, 0.043, -0.31],
    [0.824, 0.238, 0.035, 0.7], [0.813, 0.496, 0.039, 0.21], [0.23, 0.693, 0.037, -0.52],
  ];
  for (let py = 0; py < h; py++) {
    const ny = py / h;
    for (let px = 0; px < w; px++) {
      const nx = px / w, idx = (py * w + px) * 4;
      const rad = Math.hypot(nx - 0.5, ny - 0.5) * 1.42;
      let r = 24 - rad * 15, g = 16 - rad * 10, b = 13 - rad * 8;
      const edge = Math.min(nx, 1 - nx, ny, 1 - ny);
      if (Math.abs(edge - 0.035) < 0.004 || Math.abs(edge - 0.055) < 0.002) {
        r = 224; g = 182; b = 102;
      } else {
        if (nx > 0.12 && nx < 0.88 && Math.abs(ny - (0.82 - (nx - 0.12) * 0.78 + Math.sin(nx * 5.2) * 0.035)) < 0.005) {
          r = 200; g = 155; b = 82;
        }
        for (let fi = 0; fi < fl.length; fi++) {
          const [cx, cy, rf, hs] = fl[fi];
          const dx = nx - cx, dy = ny - cy, dist = Math.hypot(dx, dy);
          if (dist > rf * 1.15) continue;
          if (dist < rf * 0.2) { r = 245; g = 210; b = 122; break; }
          if (dist < rf * (0.42 + 0.58 * Math.pow(0.5 + 0.5 * Math.cos(Math.atan2(dy, dx) * 5), 0.7))) {
            const ph = (nx + ny) * 3.0 + hs;
            r = 185 + Math.sin(ph) * 58; g = 198 + Math.sin(ph + 2.09) * 52; b = 208 + Math.sin(ph + 4.18) * 46;
            break;
          }
        }
      }
      out[idx] = cb(r); out[idx + 1] = cb(g); out[idx + 2] = cb(b); out[idx + 3] = 255;
    }
  }
  return out;
}

function genSlate(w: number, h: number, seed: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let py = 0; py < h; py++) {
    const ny = py / h;
    for (let px = 0; px < w; px++) {
      const nx = px / w, idx = (py * w + px) * 4;
      const base = 19 + (fbm2D(nx * 28, ny * 28, seed + 313, 3) - 0.5) * 7 + (smoothNoise2D(nx * 110, ny * 110, seed + 414) - 0.5) * 4.5;
      out[idx] = cb(base); out[idx + 1] = cb(base + 1.5); out[idx + 2] = cb(base + 4); out[idx + 3] = 255;
    }
  }
  return out;
}

function genShell(w: number, h: number, seed: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let py = 0; py < h; py++) {
    const ny = py / h;
    for (let px = 0; px < w; px++) {
      const nx = px / w, idx = (py * w + px) * 4;
      const curve = ny + 0.14 * (nx - 0.5) * (nx - 0.5) + fbm2D(nx * 4.5, ny * 4.5, seed + 212, 3) * 0.016;
      const s1 = 0.5 + 0.5 * Math.sin(curve * 175), s2 = 0.5 + 0.5 * Math.sin(curve * 78 + 1.1);
      const band = s1 * 0.5 + s2 * 0.35 + (0.5 + 0.5 * Math.sin(curve * 310 + nx * 6)) * 0.15;
      out[idx] = cb(249 - band * 9); out[idx + 1] = cb(245 - band * 10 + (1 - s1) * 1.5); out[idx + 2] = cb(237 - band * 12 + s2 * 2); out[idx + 3] = 255;
    }
  }
  return out;
}

function generate(req: ExtendedRequest): Uint8ClampedArray {
  const { kind, width: w, height: h, seed, variant = 0 } = req;
  switch (kind) {
    case 'goban_top_wood': return genKayaTop(w, h, seed);
    case 'goban_side_wood': return genKayaSide(w, h, seed, false);
    case 'goban_end_wood': return genKayaSide(w, h, seed, true);
    case 'jujube_wood': return genJujube(w, h, seed);
    case 'tatami': return genTatami(w, h, seed);
    case 'maru_floor': return genMaru(w, h, seed);
    case 'silk_brocade': return genSilk(w, h, variant === 1);
    case 'mother_of_pearl': return genMotherOfPearl(w, h);
    case 'slate_stone': return genSlate(w, h, seed);
    case 'clamshell_stone': return genShell(w, h, seed);
    default: return genKayaSide(w, h, seed, false);
  }
}

const workerScope = self as unknown as DedicatedWorkerGlobalScope;
workerScope.onmessage = (event: MessageEvent<ExtendedRequest>): void => {
  const req = event.data;
  const pixels = generate(req);
  const response: ExtendedResponse = { id: req.id, kind: req.kind, width: req.width, height: req.height, pixels };
  workerScope.postMessage(response, [pixels.buffer]);
};
