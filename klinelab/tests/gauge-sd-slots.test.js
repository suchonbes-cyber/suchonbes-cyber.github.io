import test from "node:test";
import assert from "node:assert/strict";
import {
  crc32,
  cmdList,
  cmdStore,
  cmdDelete,
  cmdBegin,
  gaugeListSlots,
  gaugeStoreSlot,
  gaugeDeleteSlot,
  SLOT_OP,
  OP,
  UP,
  SLOT_UP,
} from "../assets/js/gauge-flash.js";
import { fixImageChecksum, imageChecksumOk, k73Prepare, sum8 } from "../assets/js/k73.js";
import { gaugeGates, guardChannel, opAllowed, GAUGE_PUBLIC_OPS } from "../assets/js/gauge-gates.js";
import { createSlotsController, renderSlotsHtml } from "../assets/js/gauge-slots-ui.js";

function k73Image({ fill = 0x11, byte0 = 0x20 } = {}) {
  const bin = new Uint8Array(0x10000);
  bin.fill(fill);
  bin[0] = byte0;
  return bin;
}

function u32le(n) {
  return [n & 255, n >>> 8 & 255, n >>> 16 & 255, n >>> 24 & 255];
}

function packet(type, payload) {
  const body = payload instanceof Uint8Array ? payload : Uint8Array.from(payload);
  const out = new Uint8Array(5 + body.length);
  out[0] = type.charCodeAt(0);
  out.set(u32le(Date.now() & 0xffffffff), 1);
  out.set(body, 5);
  return out;
}

class FakeSlotGauge {
  constructor() {
    this.listeners = new Set();
    this.writes = [];
    this.slots = [1, 2, 3, 4].map((slot) => ({
      slot,
      present: slot === 1,
      valid: slot === 1,
      reason: slot === 1 ? 0 : 1,
      size: slot === 1 ? 0x10000 : 0,
      crc: slot === 1 ? 0xa1b2c3d4 : 0,
      blocks: slot === 1 ? 12 : 0,
      received: slot === 1 ? 1000 : 0,
      name: slot === 1 ? "stock" : "",
    }));
    this.rx = new Uint8Array(0x10000);
    this.rxOff = 0;
  }
  addEventListener(type, fn) {
    if (type === "characteristicvaluechanged") this.listeners.add(fn);
  }
  removeEventListener(type, fn) {
    if (type === "characteristicvaluechanged") this.listeners.delete(fn);
  }
  emit(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const ev = { target: { value: view } };
    for (const fn of [...this.listeners]) fn(ev);
  }
  async startNotifications() { return this; }
  async writeValueWithResponse(data) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data.buffer || data);
    this.writes.push(bytes);
    queueMicrotask(() => this.handle(bytes));
  }
  handle(data) {
    const op = data[0];
    if (op === OP.BEGIN) {
      this.rxOff = 0;
      this.emit(packet("U", Uint8Array.of(UP.READY, 0, 0, 0, 0, 0, 0, 0, 0)));
      return;
    }
    if (op === OP.DATA) {
      const off = data[1] | data[2] << 8 | data[3] << 16 | data[4] << 24;
      this.rx.set(data.subarray(5), off);
      this.rxOff = off + (data.length - 5);
      return;
    }
    if (op === OP.VERIFY) {
      const crc = crc32(this.rx);
      const blocks = k73Prepare(this.rx).blocks;
      const payload = new Uint8Array(9);
      payload[0] = UP.VERIFIED;
      payload.set(u32le(crc), 1);
      payload.set(u32le(blocks), 5);
      this.emit(packet("U", payload));
      return;
    }
    if (op === SLOT_OP.STORE) {
      const slot = data[1];
      const crc = crc32(this.rx);
      const name = new TextDecoder().decode(data.subarray(6));
      this.slots[slot - 1] = {
        slot, present: true, valid: true, reason: 0,
        size: 0x10000, crc, blocks: 1, received: 2000, name,
      };
      const payload = new Uint8Array(9);
      payload[0] = SLOT_UP.STORED;
      payload.set(u32le(slot), 1);
      payload.set(u32le(crc), 5);
      this.emit(packet("U", payload));
      return;
    }
    if (op === SLOT_OP.DELETE) {
      const slot = data[1];
      this.slots[slot - 1] = {
        slot, present: false, valid: false, reason: 1,
        size: 0, crc: 0, blocks: 0, received: 0, name: "",
      };
      const payload = new Uint8Array(9);
      payload[0] = SLOT_UP.DELETED;
      payload.set(u32le(slot), 1);
      this.emit(packet("U", payload));
      return;
    }
    if (op === SLOT_OP.LIST) {
      for (const row of this.slots) {
        const nameBytes = new TextEncoder().encode(row.name);
        const y = new Uint8Array(0x13 + nameBytes.length);
        y[0] = row.slot;
        y[1] = row.present ? 1 : 0;
        y[2] = row.valid ? 1 : 0;
        y[3] = row.reason;
        y.set(u32le(row.size), 4);
        y.set(u32le(row.crc), 8);
        y[12] = row.blocks & 255;
        y[13] = row.blocks >> 8;
        y.set(u32le(row.received), 14);
        y[18] = nameBytes.length;
        y.set(nameBytes, 19);
        this.emit(packet("Y", y));
      }
    }
  }
}

test("public site allows SD store/delete opcodes and still locks ECU flash START", () => {
  const gates = gaugeGates(false);
  assert.equal(gates.slotStore, true);
  assert.equal(gates.slotDelete, true);
  assert.equal(gates.ecuFlash, false);
  assert.equal(opAllowed(SLOT_OP.STORE, false), true);
  assert.equal(opAllowed(SLOT_OP.DELETE, false), true);
  assert.equal(opAllowed(OP.BEGIN, false), true);
  assert.equal(opAllowed(OP.DATA, false), true);
  assert.equal(opAllowed(OP.VERIFY, false), true);
  assert.equal(opAllowed(OP.START, false), false);
  assert.equal(opAllowed(OP.START, true), true);
  assert.ok(GAUGE_PUBLIC_OPS.includes(SLOT_OP.LIST));
});

test("guardChannel lets SD store writes through on the public site and blocks flash START", async () => {
  const writes = [];
  const raw = {
    writeValue: async (payload) => { writes.push(payload[0]); },
    writeValueWithResponse: async (payload) => { writes.push(payload[0]); },
  };
  const ch = guardChannel(raw, false);
  await ch.writeValueWithResponse(cmdBegin(0x10000, 1));
  await ch.writeValueWithResponse(cmdStore(2, 123, "tune"));
  await ch.writeValueWithResponse(cmdDelete(2));
  await ch.writeValueWithResponse(cmdList());
  assert.deepEqual(writes, [OP.BEGIN, SLOT_OP.STORE, SLOT_OP.DELETE, SLOT_OP.LIST]);
  await assert.rejects(() => ch.writeValueWithResponse(Uint8Array.of(OP.START, 0, 0, 0, 0)), /แฟลช ECU/);
});

test("K73-T32 checksum auto-fix makes sum8 == 0x00 at byte 0x0000", () => {
  const bad = k73Image({ fill: 0x22, byte0: 0x01 });
  assert.equal(imageChecksumOk(bad), false);
  assert.notEqual(sum8(bad), 0);
  const fixed = fixImageChecksum(bad);
  assert.equal(fixed.image.length, 0x10000);
  assert.equal(sum8(fixed.image), 0);
  assert.equal(imageChecksumOk(fixed.image), true);
  assert.equal(fixed.changed, true);
});

test("BLE LIST/STORE/DELETE framing talks to Smart Gauge slot records", async () => {
  const gauge = new FakeSlotGauge();
  const listed = await gaugeListSlots(gauge, { timeoutMs: 500 });
  assert.equal(listed.length, 4);
  assert.equal(listed[0].name, "stock");
  assert.equal(listed[0].size, 0x10000);
  assert.equal(listed[1].present, false);

  const image = fixImageChecksum(k73Image()).image;
  const stored = await gaugeStoreSlot(gauge, image, 2, "race", { unix: 50, storeTimeoutMs: 800 });
  assert.equal(stored.slot, 2);
  assert.equal(stored.crc, crc32(image));
  assert.ok(gauge.writes.some((w) => w[0] === OP.BEGIN));
  assert.equal(gauge.writes.at(-1)[0], SLOT_OP.STORE);

  const afterStore = await gaugeListSlots(gauge, { timeoutMs: 500 });
  assert.equal(afterStore[1].present, true);
  assert.equal(afterStore[1].name, "race");

  await gaugeDeleteSlot(gauge, 2, { timeoutMs: 500 });
  const afterDelete = await gaugeListSlots(gauge, { timeoutMs: 500 });
  assert.equal(afterDelete[1].present, false);
});

test("slot UI renders add/delete actions even before the first refresh", () => {
  const html = renderSlotsHtml(
    [1, 2, 3, 4].map((slot) => ({ slot, present: false, reason: "empty" })),
    { canStore: false, canWrite: true },
  );
  assert.match(html, /เพิ่มไฟล์ลงช่อง 1/);
  assert.match(html, /ลบไฟล์/);
  assert.equal((html.match(/data-gs="store"/g) || []).length, 4);
  assert.equal((html.match(/data-gs="delete"/g) || []).length, 4);
});

test("slot UI renders add/delete/refresh actions with size, CRC32, and valid status", () => {
  const html = renderSlotsHtml([
    { slot: 1, present: true, valid: true, reason: "ok", size: 65536, crc: 0xabc, blocks: 8, received: 10, name: "stock" },
    { slot: 2, present: false, reason: "empty" },
  ], { canStore: true, canWrite: true });
  assert.match(html, /เพิ่มไฟล์ลงช่อง 1/);
  assert.match(html, /เพิ่มไฟล์ลงช่อง 4/);
  assert.match(html, /ลบไฟล์/);
  assert.match(html, /65536 ไบต์/);
  assert.match(html, /CRC 00000ABC/);
  assert.match(html, /ตรวจผ่าน/);
  assert.match(html, /data-gs="store"/);
  assert.match(html, /data-gs="delete"/);
});

test("controller rejects non-64KB files and reports checksum auto-fix", async () => {
  const toasts = [];
  const controller = createSlotsController({
    allowed: () => true,
    connected: () => true,
    ch: () => ({}),
    confirm: () => true,
    getFile: () => ({ name: "bad.bin", bin: new Uint8Array(100) }),
    onChange: () => {},
  });
  const bad = controller.fileInfo();
  assert.equal(bad.ok, false);
  assert.match(bad.text, /65536/);

  const image = k73Image({ fill: 0x33, byte0: 0x05 });
  const controller2 = createSlotsController({
    allowed: () => true,
    connected: () => true,
    ch: () => ({}),
    confirm: () => false,
    getFile: () => ({ name: "tune.bin", bin: image }),
    onChange: () => {},
    api: {
      list: async () => [],
      store: async () => { throw new Error("should not store"); },
      del: async () => {},
    },
  });
  const info = controller2.fileInfo();
  assert.equal(info.ok, true);
  assert.match(info.text, /0x0000/);
  const stored = await controller2.store(1);
  assert.equal(stored, false);
  assert.equal(toasts.length, 0);
});
