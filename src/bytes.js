// Borsh-style byte reader and writer: the layouts Anchor programs (Squads v4 among them) use for
// accounts and instruction data. Little-endian integers, u32-prefixed vectors and strings,
// one-byte option and enum tags.

import { b58decode, b58encode } from "./b58.js";

const utf8 = new TextDecoder();
const utf8enc = new TextEncoder();

export class Reader {
  constructor(bytes, offset = 0) {
    this.bytes = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
    this.view = new DataView(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength);
    this.o = offset;
  }
  need(n) {
    if (this.o + n > this.bytes.length) throw new RangeError(`Read past end (${this.o}+${n} > ${this.bytes.length})`);
  }
  get remaining() {
    return this.bytes.length - this.o;
  }
  u8() {
    this.need(1);
    return this.bytes[this.o++];
  }
  bool() {
    return this.u8() !== 0;
  }
  u16() {
    this.need(2);
    const v = this.view.getUint16(this.o, true);
    this.o += 2;
    return v;
  }
  u32() {
    this.need(4);
    const v = this.view.getUint32(this.o, true);
    this.o += 4;
    return v;
  }
  u64() {
    this.need(8);
    const v = this.view.getBigUint64(this.o, true);
    this.o += 8;
    return v;
  }
  i64() {
    this.need(8);
    const v = this.view.getBigInt64(this.o, true);
    this.o += 8;
    return v;
  }
  raw(n) {
    this.need(n);
    const out = this.bytes.slice(this.o, this.o + n);
    this.o += n;
    return out;
  }
  pubkey() {
    return b58encode(this.raw(32));
  }
  /** u32 length prefix (Borsh Vec). */
  vec(item) {
    const n = this.u32();
    if (n > 100000) throw new RangeError(`Implausible vector length ${n}`);
    const out = [];
    for (let i = 0; i < n; i++) out.push(item(this));
    return out;
  }
  /** u8 length prefix (Squads SmallVec<u8, T>). */
  smallVec(item, lenBytes = 1) {
    const n = lenBytes === 1 ? this.u8() : this.u16();
    const out = [];
    for (let i = 0; i < n; i++) out.push(item(this));
    return out;
  }
  bytesVec() {
    return this.raw(this.u32());
  }
  string() {
    return utf8.decode(this.bytesVec());
  }
  option(item) {
    return this.u8() ? item(this) : null;
  }
  /** Solana compact-u16 length. */
  shortvec() {
    let len = 0;
    for (let size = 0; ; size++) {
      const b = this.u8();
      len |= (b & 0x7f) << (size * 7);
      if ((b & 0x80) === 0) return len;
    }
  }
}

export class Writer {
  constructor() {
    this.parts = [];
  }
  u8(v) {
    this.parts.push(Uint8Array.of(v & 0xff));
    return this;
  }
  bool(v) {
    return this.u8(v ? 1 : 0);
  }
  u16(v) {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, v, true);
    this.parts.push(b);
    return this;
  }
  u32(v) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v, true);
    this.parts.push(b);
    return this;
  }
  u64(v) {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, BigInt(v), true);
    this.parts.push(b);
    return this;
  }
  i64(v) {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigInt64(0, BigInt(v), true);
    this.parts.push(b);
    return this;
  }
  raw(bytes) {
    this.parts.push(bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes));
    return this;
  }
  pubkey(addr) {
    const b = typeof addr === "string" ? b58decode(addr) : addr;
    if (b.length !== 32) throw new Error(`Not a 32-byte address: ${addr}`);
    return this.raw(b);
  }
  bytesVec(bytes) {
    this.u32(bytes.length);
    return this.raw(bytes);
  }
  string(s) {
    return this.bytesVec(utf8enc.encode(s));
  }
  option(v, item) {
    if (v === null || v === undefined) return this.u8(0);
    this.u8(1);
    item(this, v);
    return this;
  }
  vec(items, item) {
    this.u32(items.length);
    for (const it of items) item(this, it);
    return this;
  }
  shortvec(n) {
    let rest = n;
    for (;;) {
      let elem = rest & 0x7f;
      rest >>= 7;
      if (rest === 0) return this.u8(elem);
      this.u8(elem | 0x80);
    }
  }
  bytes() {
    return concat(this.parts);
  }
}

export function concat(parts) {
  const len = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function toBase64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromBase64(str) {
  return Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
}

export function hex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function utf8Encode(s) {
  return utf8enc.encode(s);
}

export function utf8Decode(b) {
  return utf8.decode(b);
}
