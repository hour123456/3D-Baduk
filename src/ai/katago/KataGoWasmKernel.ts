import { registerKataGoReleaseHook, type KataGoConvLayer, type KataGoFoldedBNLayer, type KataGoLoadedModel } from './KataGoModelStore';

const WASM_PAGE_BYTES = 65536;
export const WASM_TILE_SCRATCH_BYTES = 256; // 0..255 reserved for 6x6 Winograd scratch
export const WASM_WS_BYTES = 4 * 1024 * 1024;
const INITIAL_WASM_PAGES = 384; // 24 MB lazy virtual arena

const I32 = 0x7f, F32 = 0x7d, V128 = 0x7b, VOID = 0x40;
const BLOCK = 0x02, LOOP = 0x03, IF = 0x04, ELSE = 0x05, END = 0x0b, BR = 0x0c, BR_IF = 0x0d, CALL = 0x10;
const GET = 0x20, SET = 0x21, TEE = 0x22, FLOAD = 0x2a, FSTORE = 0x38, I32C = 0x41, F32C = 0x43;
const LT_S = 0x48, GE_S = 0x4e, EQZ = 0x45, ADD = 0x6a, SUB = 0x6b, MUL = 0x6c, SHL = 0x74;
const FADD = 0x92, FSUB = 0x93, FMUL = 0x94, FMAX = 0x97;

const uleb = (a: number[], v: number) => { let x = v >>> 0; while (x >= 128) { a.push((x & 127) | 128); x >>>= 7; } a.push(x); };
const sleb = (a: number[], v: number) => { let x = v, m = true; while (m) { let b = x & 127; x >>= 7; if ((x === 0 && (b & 64) === 0) || (x === -1 && (b & 64) !== 0)) m = false; else b |= 128; a.push(b); } };
const str = (a: number[], s: string) => { uleb(a, s.length); for (let i = 0; i < s.length; i++) a.push(s.charCodeAt(i)); };
const f32b = (v: number) => { const b = new ArrayBuffer(4); new DataView(b).setFloat32(0, v, true); return Array.from(new Uint8Array(b)); };
class FnBuilder {
  public readonly b: number[] = []; private readonly locs: Array<[number, number]> = [];
  addLocals(c: number, t: number): void { if (c > 0) this.locs.push([c, t]); }
  op(...ops: number[]): void { this.b.push(...ops); }
  get(i: number): void { this.b.push(GET); uleb(this.b, i); } set(i: number): void { this.b.push(SET); uleb(this.b, i); } tee(i: number): void { this.b.push(TEE); uleb(this.b, i); }
  i32(v: number): void { this.b.push(I32C); sleb(this.b, v); } f32(v: number): void { this.b.push(F32C, ...f32b(v)); }
  fload(o = 0): void { this.b.push(FLOAD); uleb(this.b, 2); uleb(this.b, o); } fstore(o = 0): void { this.b.push(FSTORE); uleb(this.b, 2); uleb(this.b, o); }
  simd(c: number): void { this.b.push(0xfd); uleb(this.b, c); }
  vload(o = 0): void { this.simd(0x00); uleb(this.b, 2); uleb(this.b, o); } vsplatload(o = 0): void { this.simd(0x09); uleb(this.b, 2); uleb(this.b, o); }
  vstore(o = 0): void { this.simd(0x0b); uleb(this.b, 2); uleb(this.b, o); } vzero(): void { this.f32(0); this.simd(0x13); }
  br(d: number): void { this.b.push(BR); uleb(this.b, d); } brIf(d: number): void { this.b.push(BR_IF); uleb(this.b, d); } call(fn: number): void { this.b.push(CALL); uleb(this.b, fn); }
  finish(): number[] {
    const out: number[] = []; uleb(out, this.locs.length); for (const [c, t] of this.locs) { uleb(out, c); out.push(t); }
    out.push(...this.b, END); const w: number[] = []; uleb(w, out.length); w.push(...out); return w;
  }
}

function emit4x8(f: FnBuilder, wB: number, kL: number, bP: number, nB: number, aB: number, vB0: number, vB1: number, vW: number, uOff: number): void {
  f.get(bP); f.vload(0); f.set(vB0); f.get(bP); f.vload(16); f.set(vB1);
  for (let r = 0; r < 4; r++) {
    f.get(wB + r); f.get(kL); f.op(ADD); f.vsplatload(uOff); f.set(vW);
    f.get(aB + r * 2); f.get(vW); f.get(vB0); f.simd(0xe6); f.simd(0xe4); f.set(aB + r * 2);
    f.get(aB + r * 2 + 1); f.get(vW); f.get(vB1); f.simd(0xe6); f.simd(0xe4); f.set(aB + r * 2 + 1);
  }
  f.get(bP); f.get(nB); f.op(ADD); f.set(bP);
}

function emitKLoop4x8(f: FnBuilder, wB: number, kL: number, kEnd: number, bP: number, nB: number, aB: number, vB0: number, vB1: number, vW: number): void {
  f.op(BLOCK, VOID, LOOP, VOID); f.get(kL); f.i32(12); f.op(ADD); f.get(kEnd); f.op(GE_S); f.brIf(1);
  for (let u = 0; u < 4; u++) emit4x8(f, wB, kL, bP, nB, aB, vB0, vB1, vW, u * 4);
  f.get(kL); f.i32(16); f.op(ADD); f.set(kL); f.br(0); f.op(END, END);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(kL); f.get(kEnd); f.op(GE_S); f.brIf(1);
  emit4x8(f, wB, kL, bP, nB, aB, vB0, vB1, vW, 0);
  f.get(kL); f.i32(4); f.op(ADD); f.set(kL); f.br(0); f.op(END, END);
}

function buildGemmFn(): number[] {
  const f = new FnBuilder(); f.addLocals(16, I32); f.addLocals(11, V128); f.addLocals(4, F32);
  f.get(4); f.i32(2); f.op(SHL); f.set(10); f.get(5); f.i32(2); f.op(SHL); f.set(11); f.i32(0); f.set(7);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(7); f.i32(3); f.op(ADD); f.get(3); f.op(GE_S); f.brIf(1);
  f.get(0); f.get(7); f.get(10); f.op(MUL, ADD); f.tee(12); f.get(10); f.op(ADD); f.tee(13); f.get(10); f.op(ADD); f.tee(14); f.get(10); f.op(ADD); f.set(15);
  f.get(2); f.get(7); f.get(11); f.op(MUL, ADD); f.tee(16); f.get(11); f.op(ADD); f.tee(17); f.get(11); f.op(ADD); f.tee(18); f.get(11); f.op(ADD); f.set(19);
  f.i32(0); f.set(8);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(8); f.i32(7); f.op(ADD); f.get(5); f.op(GE_S); f.brIf(1);
  f.get(6); f.op(IF, VOID); f.get(8); f.i32(2); f.op(SHL); f.set(20);
  for (let r = 0; r < 4; r++) { f.get(16 + r); f.get(20); f.op(ADD); f.tee(21); f.vload(0); f.set(23 + r * 2); f.get(21); f.vload(16); f.set(24 + r * 2); }
  f.op(ELSE); for (let i = 23; i <= 30; i++) { f.vzero(); f.set(i); } f.op(END);
  f.i32(0); f.set(9); f.get(1); f.get(8); f.i32(2); f.op(SHL, ADD); f.set(20);
  emitKLoop4x8(f, 12, 9, 10, 20, 11, 23, 31, 32, 33);
  f.get(8); f.i32(2); f.op(SHL); f.set(20);
  for (let r = 0; r < 4; r++) { f.get(16 + r); f.get(20); f.op(ADD); f.tee(21); f.get(23 + r * 2); f.vstore(0); f.get(21); f.get(24 + r * 2); f.vstore(16); }
  f.get(8); f.i32(8); f.op(ADD); f.set(8); f.br(0); f.op(END, END);
  f.get(8); f.i32(3); f.op(ADD); f.get(5); f.op(LT_S); f.op(IF, VOID);
  f.get(6); f.op(IF, VOID); f.get(8); f.i32(2); f.op(SHL); f.set(20);
  for (let r = 0; r < 4; r++) { f.get(16 + r); f.get(20); f.op(ADD); f.vload(0); f.set(23 + r * 2); }
  f.op(ELSE); for (let r = 0; r < 4; r++) { f.vzero(); f.set(23 + r * 2); } f.op(END);
  f.i32(0); f.set(9); f.get(1); f.get(8); f.i32(2); f.op(SHL, ADD); f.set(20);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(9); f.get(10); f.op(GE_S); f.brIf(1); f.get(20); f.vload(0); f.set(31);
  for (let r = 0; r < 4; r++) { f.get(12 + r); f.get(9); f.op(ADD); f.vsplatload(0); f.get(31); f.simd(0xe6); f.get(23 + r * 2); f.simd(0xe4); f.set(23 + r * 2); }
  f.get(20); f.get(11); f.op(ADD); f.set(20); f.get(9); f.i32(4); f.op(ADD); f.set(9); f.br(0); f.op(END, END);
  f.get(8); f.i32(2); f.op(SHL); f.set(20);
  for (let r = 0; r < 4; r++) { f.get(16 + r); f.get(20); f.op(ADD); f.get(23 + r * 2); f.vstore(0); }
  f.get(8); f.i32(4); f.op(ADD); f.set(8); f.op(END);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(8); f.get(5); f.op(GE_S); f.brIf(1);
  f.get(6); f.op(IF, VOID); f.get(8); f.i32(2); f.op(SHL); f.set(20);
  for (let r = 0; r < 4; r++) { f.get(16 + r); f.get(20); f.op(ADD); f.fload(0); f.set(34 + r); }
  f.op(ELSE); for (let r = 0; r < 4; r++) { f.f32(0); f.set(34 + r); } f.op(END);
  f.i32(0); f.set(9); f.get(1); f.get(8); f.i32(2); f.op(SHL, ADD); f.set(20);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(9); f.get(10); f.op(GE_S); f.brIf(1);
  for (let r = 0; r < 4; r++) { f.get(34 + r); f.get(12 + r); f.get(9); f.op(ADD); f.fload(0); f.get(20); f.fload(0); f.op(FMUL, FADD); f.set(34 + r); }
  f.get(20); f.get(11); f.op(ADD); f.set(20); f.get(9); f.i32(4); f.op(ADD); f.set(9); f.br(0); f.op(END, END);
  f.get(8); f.i32(2); f.op(SHL); f.set(20);
  for (let r = 0; r < 4; r++) { f.get(16 + r); f.get(20); f.op(ADD); f.get(34 + r); f.fstore(0); }
  f.get(8); f.i32(1); f.op(ADD); f.set(8); f.br(0); f.op(END, END);
  f.get(7); f.i32(4); f.op(ADD); f.set(7); f.br(0); f.op(END, END);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(7); f.get(3); f.op(GE_S); f.brIf(1);
  f.get(0); f.get(7); f.get(10); f.op(MUL, ADD); f.set(12); f.get(2); f.get(7); f.get(11); f.op(MUL, ADD); f.set(16); f.i32(0); f.set(8);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(8); f.get(5); f.op(GE_S); f.brIf(1);
  f.get(6); f.op(IF, VOID); f.get(16); f.get(8); f.i32(2); f.op(SHL, ADD); f.fload(0); f.set(34); f.op(ELSE); f.f32(0); f.set(34); f.op(END);
  f.i32(0); f.set(9); f.get(1); f.get(8); f.i32(2); f.op(SHL, ADD); f.set(20);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(9); f.get(10); f.op(GE_S); f.brIf(1);
  f.get(34); f.get(12); f.get(9); f.op(ADD); f.fload(0); f.get(20); f.fload(0); f.op(FMUL, FADD); f.set(34);
  f.get(20); f.get(11); f.op(ADD); f.set(20); f.get(9); f.i32(4); f.op(ADD); f.set(9); f.br(0); f.op(END, END);
  f.get(16); f.get(8); f.i32(2); f.op(SHL, ADD); f.get(34); f.fstore(0); f.get(8); f.i32(1); f.op(ADD); f.set(8); f.br(0); f.op(END, END);
  f.get(7); f.i32(1); f.op(ADD); f.set(7); f.br(0); f.op(END, END);
  return f.finish();
}

function emitBt6(f: FnBuilder, z: number[], outLoc: (i: number) => void): void {
  const g = (k: number) => f.get(z[k]);
  f.f32(4); g(0); f.op(FMUL); f.f32(5); g(2); f.op(FMUL, FSUB); g(4); f.op(FADD); outLoc(0);
  f.f32(-4); g(1); f.op(FMUL); f.f32(4); g(2); f.op(FMUL, FSUB); g(3); f.op(FADD); g(4); f.op(FADD); outLoc(1);
  f.f32(4); g(1); f.op(FMUL); f.f32(4); g(2); f.op(FMUL, FSUB); g(3); f.op(FSUB); g(4); f.op(FADD); outLoc(2);
  f.f32(-2); g(1); f.op(FMUL); g(2); f.op(FSUB); f.f32(2); g(3); f.op(FMUL, FADD); g(4); f.op(FADD); outLoc(3);
  f.f32(2); g(1); f.op(FMUL); g(2); f.op(FSUB); f.f32(2); g(3); f.op(FMUL, FSUB); g(4); f.op(FADD); outLoc(4);
  f.f32(4); g(1); f.op(FMUL); f.f32(5); g(3); f.op(FMUL, FSUB); g(5); f.op(FADD); outLoc(5);
}

function buildWinInFn(): number[] {
  const f = new FnBuilder(); f.addLocals(16, I32); f.addLocals(12, F32);
  const Z = [23, 24, 25, 26, 27, 28], T = [29, 30, 31, 32, 33, 34];
  f.get(3); f.get(3); f.op(MUL); f.set(7); f.get(4); f.get(5); f.op(MUL); f.set(8);
  f.get(2); f.get(6); f.op(MUL); f.i32(2); f.op(SHL); f.set(9); f.i32(0); f.set(10);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(10); f.get(2); f.op(GE_S); f.brIf(1);
  f.get(0); f.get(10); f.get(7); f.op(MUL); f.i32(2); f.op(SHL, ADD); f.set(11);
  f.get(10); f.get(6); f.op(MUL); f.set(12); f.i32(0); f.set(13);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(13); f.get(5); f.op(GE_S); f.brIf(1);
  f.get(13); f.i32(2); f.op(SHL); f.i32(1); f.op(SUB); f.set(14); f.i32(0); f.set(15);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(15); f.get(4); f.op(GE_S); f.brIf(1);
  f.get(15); f.i32(2); f.op(SHL); f.i32(1); f.op(SUB); f.set(16);
  f.get(1); f.get(12); f.get(13); f.get(4); f.op(MUL, ADD); f.get(15); f.op(ADD); f.i32(2); f.op(SHL, ADD); f.set(17); f.i32(0); f.set(18);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(18); f.i32(6); f.op(GE_S); f.brIf(1);
  f.get(14); f.get(18); f.op(ADD); f.set(19); f.get(18); f.i32(24); f.op(MUL); f.set(20);
  f.get(19); f.i32(0); f.op(LT_S); f.get(19); f.get(3); f.op(GE_S); f.op(0x72, IF, VOID);
  for (let i = 0; i < 6; i++) { f.get(20); f.f32(0); f.fstore(i * 4); }
  f.op(ELSE); f.get(11); f.get(19); f.get(3); f.op(MUL); f.i32(2); f.op(SHL, ADD); f.set(21);
  for (let i = 0; i < 6; i++) { f.get(16); f.i32(i); f.op(ADD); f.tee(22); f.i32(0); f.op(LT_S); f.get(22); f.get(3); f.op(GE_S); f.op(0x72, IF, F32); f.f32(0); f.op(ELSE); f.get(21); f.get(22); f.i32(2); f.op(SHL, ADD); f.fload(0); f.op(END); f.set(Z[i]); }
  emitBt6(f, Z, (i) => f.set(T[i])); for (let i = 0; i < 6; i++) { f.get(20); f.get(T[i]); f.fstore(i * 4); }
  f.op(END); f.get(18); f.i32(1); f.op(ADD); f.set(18); f.br(0); f.op(END, END); f.i32(0); f.set(18);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(18); f.i32(6); f.op(GE_S); f.brIf(1); f.get(18); f.i32(2); f.op(SHL); f.set(20);
  for (let i = 0; i < 6; i++) { f.get(20); f.fload(i * 24); f.set(Z[i]); }
  emitBt6(f, Z, (i) => f.set(T[i])); f.get(17); f.get(18); f.get(9); f.op(MUL, ADD); f.set(21); f.get(9); f.i32(6); f.op(MUL); f.set(22);
  for (let i = 0; i < 6; i++) { f.get(21); f.get(T[i]); f.fstore(0); if (i < 5) { f.get(21); f.get(22); f.op(ADD); f.set(21); } }
  f.get(18); f.i32(1); f.op(ADD); f.set(18); f.br(0); f.op(END, END);
  f.get(15); f.i32(1); f.op(ADD); f.set(15); f.br(0); f.op(END, END); f.get(13); f.i32(1); f.op(ADD); f.set(13); f.br(0); f.op(END, END); f.i32(0); f.set(18);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(18); f.i32(36); f.op(GE_S); f.brIf(1);
  f.get(1); f.get(18); f.get(9); f.op(MUL, ADD); f.get(12); f.i32(2); f.op(SHL, ADD); f.set(21); f.get(8); f.set(19);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(19); f.get(6); f.op(GE_S); f.brIf(1); f.get(21); f.get(19); f.i32(2); f.op(SHL, ADD); f.f32(0); f.fstore(0); f.get(19); f.i32(1); f.op(ADD); f.set(19); f.br(0); f.op(END, END);
  f.get(18); f.i32(1); f.op(ADD); f.set(18); f.br(0); f.op(END, END); f.get(10); f.i32(1); f.op(ADD); f.set(10); f.br(0); f.op(END, END);
  return f.finish();
}

function buildWinBatchedGemmFn(): number[] {
  const f = new FnBuilder(); f.addLocals(18, I32); f.addLocals(11, V128);
  f.get(4); f.i32(2); f.op(SHL); f.set(6); f.get(5); f.i32(2); f.op(SHL); f.set(7);
  f.get(3); f.get(6); f.op(MUL); f.set(8); f.get(4); f.get(7); f.op(MUL); f.set(9); f.get(3); f.get(7); f.op(MUL); f.set(10); f.i32(0); f.set(11);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(11); f.i32(36); f.op(GE_S); f.brIf(1); f.i32(0); f.set(12);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(12); f.get(3); f.op(GE_S); f.brIf(1);
  f.get(0); f.get(12); f.get(6); f.op(MUL, ADD); f.tee(14); f.get(6); f.op(ADD); f.tee(15); f.get(6); f.op(ADD); f.tee(16); f.get(6); f.op(ADD); f.set(17);
  f.get(2); f.get(12); f.get(7); f.op(MUL, ADD); f.tee(18); f.get(7); f.op(ADD); f.tee(19); f.get(7); f.op(ADD); f.tee(20); f.get(7); f.op(ADD); f.set(21);
  f.i32(0); f.set(13);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(13); f.get(5); f.op(GE_S); f.brIf(1);
  for (let i = 24; i <= 31; i++) { f.vzero(); f.set(i); }
  f.get(1); f.get(13); f.i32(2); f.op(SHL, ADD); f.set(22); f.i32(0); f.set(23);
  emitKLoop4x8(f, 14, 23, 6, 22, 7, 24, 32, 33, 34);
  f.get(13); f.i32(2); f.op(SHL); f.set(22);
  for (let r = 0; r < 4; r++) { f.get(18 + r); f.get(22); f.op(ADD); f.tee(23); f.get(24 + r * 2); f.vstore(0); f.get(23); f.get(25 + r * 2); f.vstore(16); }
  f.get(13); f.i32(8); f.op(ADD); f.set(13); f.br(0); f.op(END, END);
  f.get(12); f.i32(4); f.op(ADD); f.set(12); f.br(0); f.op(END, END);
  f.get(0); f.get(8); f.op(ADD); f.set(0); f.get(1); f.get(9); f.op(ADD); f.set(1); f.get(2); f.get(10); f.op(ADD); f.set(2);
  f.get(11); f.i32(1); f.op(ADD); f.set(11); f.br(0); f.op(END, END);
  return f.finish();
}

function emitAt6(f: FnBuilder, z: number[], outLoc: (i: number) => void): void {
  const g = (k: number) => f.get(z[k]);
  g(0); g(1); f.op(FADD); g(2); f.op(FADD); g(3); f.op(FADD); g(4); f.op(FADD); outLoc(0);
  g(1); g(2); f.op(FSUB); f.f32(2); g(3); g(4); f.op(FSUB, FMUL, FADD); outLoc(1);
  g(1); g(2); f.op(FADD); f.f32(4); g(3); g(4); f.op(FADD, FMUL, FADD); outLoc(2);
  g(1); g(2); f.op(FSUB); f.f32(8); g(3); g(4); f.op(FSUB, FMUL, FADD); g(5); f.op(FADD); outLoc(3);
}

function buildWinOutFn(): number[] {
  const f = new FnBuilder(); f.addLocals(14, I32); f.addLocals(10, F32);
  const Z = [22, 23, 24, 25, 26, 27], O = [28, 29, 30, 31];
  f.get(3); f.get(3); f.op(MUL); f.set(8); f.get(2); f.get(6); f.op(MUL); f.i32(2); f.op(SHL); f.set(9); f.i32(0); f.set(10);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(10); f.get(2); f.op(GE_S); f.brIf(1);
  f.get(1); f.get(10); f.get(8); f.op(MUL); f.i32(2); f.op(SHL, ADD); f.set(11); f.get(10); f.get(6); f.op(MUL); f.set(12); f.i32(0); f.set(13);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(13); f.get(5); f.op(GE_S); f.brIf(1); f.get(13); f.i32(2); f.op(SHL); f.set(14); f.i32(0); f.set(15);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(15); f.get(4); f.op(GE_S); f.brIf(1); f.get(15); f.i32(2); f.op(SHL); f.set(16);
  f.get(0); f.get(12); f.get(13); f.get(4); f.op(MUL, ADD); f.get(15); f.op(ADD); f.i32(2); f.op(SHL, ADD); f.set(17); f.i32(0); f.set(18);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(18); f.i32(6); f.op(GE_S); f.brIf(1); f.get(17); f.get(18); f.i32(6); f.op(MUL); f.get(9); f.op(MUL, ADD); f.set(19);
  for (let i = 0; i < 6; i++) { f.get(19); f.fload(0); f.set(Z[i]); if (i < 5) { f.get(19); f.get(9); f.op(ADD); f.set(19); } }
  emitAt6(f, Z, (i) => f.set(O[i])); f.get(18); f.i32(16); f.op(MUL); f.set(20);
  for (let i = 0; i < 4; i++) { f.get(20); f.get(O[i]); f.fstore(i * 4); }
  f.get(18); f.i32(1); f.op(ADD); f.set(18); f.br(0); f.op(END, END); f.i32(0); f.set(18);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(18); f.i32(4); f.op(GE_S); f.brIf(1); f.get(16); f.get(18); f.op(ADD); f.tee(19); f.get(3); f.op(GE_S); f.brIf(1);
  f.get(18); f.i32(2); f.op(SHL); f.set(20); for (let i = 0; i < 6; i++) { f.get(20); f.fload(i * 16); f.set(Z[i]); }
  emitAt6(f, Z, (i) => f.set(O[i]));
  for (let dy = 0; dy < 4; dy++) {
    f.get(14); f.i32(dy); f.op(ADD); f.tee(21); f.get(3); f.op(LT_S); f.op(IF, VOID); f.get(11); f.get(21); f.get(3); f.op(MUL); f.get(19); f.op(ADD); f.i32(2); f.op(SHL, ADD); f.set(20);
    f.get(7); f.op(IF, VOID); f.get(20); f.get(20); f.fload(0); f.get(O[dy]); f.op(FADD); f.fstore(0); f.op(ELSE); f.get(20); f.get(O[dy]); f.fstore(0); f.op(END); f.op(END);
  }
  f.get(18); f.i32(1); f.op(ADD); f.set(18); f.br(0); f.op(END, END); f.get(15); f.i32(1); f.op(ADD); f.set(15); f.br(0); f.op(END, END);
  f.get(13); f.i32(1); f.op(ADD); f.set(13); f.br(0); f.op(END, END); f.get(10); f.i32(1); f.op(ADD); f.set(10); f.br(0); f.op(END, END);
  return f.finish();
}

function buildWinograd3x3Fn(): number[] {
  const f = new FnBuilder();
  f.get(12); f.op(EQZ, IF, VOID); f.get(1); f.get(2); f.get(5); f.get(7); f.get(8); f.get(9); f.get(10); f.call(1); f.op(END);
  f.get(0); f.get(2); f.get(3); f.get(6); f.get(5); f.get(10); f.call(2);
  f.get(3); f.get(4); f.get(6); f.get(7); f.get(8); f.get(9); f.get(10); f.get(11); f.call(3);
  return f.finish();
}

function buildFusedBnReluFn(): number[] {
  const f = new FnBuilder(); f.addLocals(4, I32); f.addLocals(2, F32); f.addLocals(3, V128);
  f.vzero(); f.set(15); f.i32(0); f.set(7);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(7); f.get(5); f.op(GE_S); f.brIf(1);
  f.get(2); f.get(7); f.i32(2); f.op(SHL, ADD); f.fload(0); f.set(11);
  f.get(3); f.get(7); f.i32(2); f.op(SHL, ADD); f.fload(0); f.set(12);
  f.get(4); f.i32(0); f.op(GE_S); f.op(IF, VOID); f.get(4); f.get(7); f.i32(2); f.op(SHL, ADD); f.fload(0); f.get(11); f.op(FMUL); f.get(12); f.op(FADD); f.set(12); f.op(END);
  f.get(11); f.simd(0x13); f.set(13); f.get(12); f.simd(0x13); f.set(14);
  f.get(0); f.get(7); f.get(6); f.op(MUL); f.i32(2); f.op(SHL, ADD); f.set(9);
  f.get(1); f.get(7); f.get(6); f.op(MUL); f.i32(2); f.op(SHL, ADD); f.set(10); f.i32(0); f.set(8);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(8); f.i32(3); f.op(ADD); f.get(6); f.op(GE_S); f.brIf(1);
  f.get(10); f.get(9); f.vload(0); f.get(13); f.simd(0xe6); f.get(14); f.simd(0xe4); f.get(15); f.simd(0xe9); f.vstore(0);
  f.get(9); f.i32(16); f.op(ADD); f.set(9); f.get(10); f.i32(16); f.op(ADD); f.set(10); f.get(8); f.i32(4); f.op(ADD); f.set(8); f.br(0); f.op(END, END);
  f.op(BLOCK, VOID, LOOP, VOID); f.get(8); f.get(6); f.op(GE_S); f.brIf(1);
  f.get(10); f.get(9); f.fload(0); f.get(11); f.op(FMUL); f.get(12); f.op(FADD); f.f32(0); f.op(FMAX); f.fstore(0);
  f.get(9); f.i32(4); f.op(ADD); f.set(9); f.get(10); f.i32(4); f.op(ADD); f.set(10); f.get(8); f.i32(1); f.op(ADD); f.set(8); f.br(0); f.op(END, END);
  f.get(7); f.i32(1); f.op(ADD); f.set(7); f.br(0); f.op(END, END);
  return f.finish();
}

function buildKataGoWasmModule(): Uint8Array {
  const bytes: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const sec = (id: number, fn: (s: number[]) => void) => { const sub: number[] = []; fn(sub); bytes.push(id); uleb(bytes, sub.length); bytes.push(...sub); };
  const sig = (s: number[], n: number) => { s.push(0x60); uleb(s, n); for (let i = 0; i < n; i++) s.push(I32); uleb(s, 0); };
  sec(1, (s) => { uleb(s, 4); sig(s, 7); sig(s, 6); sig(s, 8); sig(s, 13); });
  sec(2, (s) => { uleb(s, 1); str(s, 'env'); str(s, 'mem'); s.push(0x02, 0x00); uleb(s, 1); });
  sec(3, (s) => { uleb(s, 6); s.push(0, 0, 1, 2, 3, 0); });
  sec(7, (s) => { uleb(s, 3); str(s, 'gemm'); s.push(0, 0); str(s, 'winograd3x3'); s.push(0, 4); str(s, 'fusedBnRelu'); s.push(0, 5); });
  sec(10, (s) => { uleb(s, 6); for (const fn of [buildGemmFn(), buildWinInFn(), buildWinBatchedGemmFn(), buildWinOutFn(), buildWinograd3x3Fn(), buildFusedBnReluFn()]) s.push(...fn); });
  return new Uint8Array(bytes);
}

export interface WasmExports {
  gemm: (w: number, b: number, out: number, oc: number, k: number, n: number, accum: number) => void;
  winograd3x3: (w: number, inp: number, wIn: number, wOut: number, out: number, ic: number, oc: number, sz: number, tx: number, ty: number, nPad: number, accum: number, reuseWinIn: number) => void;
  fusedBnRelu: (inp: number, out: number, scale: number, bias: number, addBias: number, ch: number, area: number) => void;
}
export interface LayerWeightEntry { readonly offset: number; readonly length: number; }

let initialized = false, wasmMem: WebAssembly.Memory | null = null, wasmExports: WasmExports | null = null;
let heapF32: Float32Array | null = null, weightCursorBytes = WASM_WS_BYTES;
const LAYER_ENTRIES = new WeakMap<KataGoConvLayer | KataGoFoldedBNLayer, LayerWeightEntry>();
const BN_BIAS_OFFSETS = new WeakMap<KataGoFoldedBNLayer, number>();
const UPLOADED_MODELS = new WeakSet<KataGoLoadedModel>();

export function ensureWasmInitialized(): boolean {
  if (initialized) return wasmExports !== null;
  initialized = true;
  if (typeof WebAssembly === 'undefined') return false;
  try {
    const modBytes = buildKataGoWasmModule();
    if (!WebAssembly.validate(modBytes as BufferSource)) return false;
    const mem = new WebAssembly.Memory({ initial: INITIAL_WASM_PAGES });
    const inst = new WebAssembly.Instance(new WebAssembly.Module(modBytes as BufferSource), { env: { mem } });
    wasmMem = mem; wasmExports = inst.exports as unknown as WasmExports; heapF32 = new Float32Array(mem.buffer);
    return true;
  } catch { return false; }
}

export function isWasmSimdAvailable(): boolean { return wasmExports !== null; }
export function getWasmExports(): WasmExports | null { return wasmExports; }
export function getArenaF32(): Float32Array | null { return heapF32; }

function allocWeights(len: number): { offset: number; view: Float32Array } {
  const offset = (weightCursorBytes + 15) & ~15, needed = offset + len * 4;
  if (wasmMem && needed > wasmMem.buffer.byteLength) {
    wasmMem.grow(Math.ceil((needed - wasmMem.buffer.byteLength) / WASM_PAGE_BYTES));
    heapF32 = new Float32Array(wasmMem.buffer);
  }
  weightCursorBytes = needed;
  return { offset, view: heapF32!.subarray(offset >>> 2, (offset >>> 2) + len) };
}

export function transformWinograd3x3WeightsInto(conv: KataGoConvLayer, out: Float32Array): void {
  const OC = conv.outChannels, IC = conv.inChannels, W = conv.weights, tmp = new Float32Array(36);
  const xform = (i0: number, st: number) => {
    const z0 = tmp[i0], z1 = tmp[i0 + st], z2 = tmp[i0 + st * 2];
    tmp[i0] = 0.25 * z0; tmp[i0 + st] = (1 / 6) * (-z0 - z1 - z2); tmp[i0 + st * 2] = (1 / 6) * (-z0 + z1 - z2);
    tmp[i0 + st * 3] = (1 / 24) * (z0 + 2 * z1 + 4 * z2); tmp[i0 + st * 4] = (1 / 24) * (z0 - 2 * z1 + 4 * z2); tmp[i0 + st * 5] = z2;
  };
  for (let oc = 0; oc < OC; oc++) for (let ic = 0; ic < IC; ic++) {
    const wb = (oc * IC + ic) * 9; tmp.fill(0);
    for (let y = 0; y < 3; y++) { tmp[y * 6] = W[wb + y * 3]; tmp[y * 6 + 1] = W[wb + y * 3 + 1]; tmp[y * 6 + 2] = W[wb + y * 3 + 2]; xform(y * 6, 1); }
    for (let x = 0; x < 6; x++) xform(x, 6);
    for (let s = 0; s < 36; s++) out[(s * OC + oc) * IC + ic] = tmp[s];
  }
}

function uploadConv(conv: KataGoConvLayer): void {
  if (LAYER_ENTRIES.has(conv) || conv.weights.length === 0) return;
  if (conv.ky === 3 && conv.kx === 3 && conv.dilY === 1 && conv.dilX === 1) {
    const len = 36 * conv.outChannels * conv.inChannels, { offset, view } = allocWeights(len);
    transformWinograd3x3WeightsInto(conv, view); LAYER_ENTRIES.set(conv, { offset, length: len });
  } else { const { offset, view } = allocWeights(conv.weights.length); view.set(conv.weights); LAYER_ENTRIES.set(conv, { offset, length: conv.weights.length }); }
}
function uploadBN(bn: KataGoFoldedBNLayer): void {
  if (LAYER_ENTRIES.has(bn)) return;
  const s = allocWeights(bn.mergedScale.length), b = allocWeights(bn.mergedBias.length);
  s.view.set(bn.mergedScale); b.view.set(bn.mergedBias);
  LAYER_ENTRIES.set(bn, { offset: s.offset, length: bn.mergedScale.length }); BN_BIAS_OFFSETS.set(bn, b.offset);
}

export function ensureModelUploadedToWasm(model: KataGoLoadedModel): boolean {
  if (!ensureWasmInitialized() || !wasmExports) return false;
  if (UPLOADED_MODELS.has(model)) return true;
  uploadConv(model.initialConv);
  for (const blk of model.blocks) {
    uploadBN(blk.preBN); uploadConv(blk.regularConv);
    if (blk.kind === 2) { uploadConv(blk.gpoolConv); uploadBN(blk.gpoolBN); }
    uploadBN(blk.midBN); uploadConv(blk.finalConv);
  }
  uploadBN(model.trunkTipBN);
  uploadConv(model.p1Conv); uploadConv(model.g1Conv); uploadBN(model.g1BN); uploadBN(model.p1BN); uploadConv(model.p2Conv);
  uploadConv(model.v1Conv); uploadBN(model.v1BN); uploadConv(model.vOwnershipConv);
  UPLOADED_MODELS.add(model); return true;
}

export function getConvEntry(conv: KataGoConvLayer): LayerWeightEntry | undefined { return LAYER_ENTRIES.get(conv); }
export function getBnOffsets(bn: KataGoFoldedBNLayer): { scaleOff: number; biasOff: number } | undefined {
  const e = LAYER_ENTRIES.get(bn), b = BN_BIAS_OFFSETS.get(bn);
  return e !== undefined && b !== undefined ? { scaleOff: e.offset, biasOff: b } : undefined;
}
export function getArenaWeightView(e: LayerWeightEntry): Float32Array | null {
  return heapF32 ? heapF32.subarray(e.offset >>> 2, (e.offset >>> 2) + e.length) : null;
}

registerKataGoReleaseHook(ensureModelUploadedToWasm);
