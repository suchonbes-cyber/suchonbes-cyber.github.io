import test from "node:test";
import assert from "node:assert/strict";
import {
  enqueueGatt,
  installGattQueue,
  isGattBusyError,
  resetGattQueueForTests,
  setGattRetryWaitForTests
} from "../assets/js/gatt-queue.js";
import { crc32, gaugeDownload, gaugeDownloadRead, READ_KIND } from "../assets/js/gauge-flash.js";

function busyError() {
  return new DOMException("GATT operation already in progress.", "NetworkError");
}

class FakeGattServer {
  constructor() {
    this.inFlight = 0;
    this.maxInFlight = 0;
    this.ops = 0;
    this.busyThrows = 0;
  }
  async run(fn) {
    if (this.inFlight > 0) {
      this.busyThrows++;
      throw busyError();
    }
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    this.ops++;
    try {
      await new Promise(resolve => setTimeout(resolve, 8));
      return await fn();
    } finally {
      this.inFlight--;
    }
  }
}

class FakeCharacteristic {
  constructor(server, handlers = {}) {
    this.server = server;
    this.handlers = handlers;
    this.listeners = new Set();
    this.value = null;
    this.notifyStarts = 0;
  }
  addEventListener(type, fn) {
    if (type === "characteristicvaluechanged") {
      this.listeners.add(fn);
    }
  }
  removeEventListener(type, fn) {
    if (type === "characteristicvaluechanged") {
      this.listeners.delete(fn);
    }
  }
  emit(bytes) {
    const view = bytes instanceof DataView ? bytes : new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.value = view;
    const ev = { target: this };
    for (const fn of [...this.listeners]) {
      fn(ev);
    }
  }
  writeValue(data) {
    return this.server.run(async () => {
      await this.handlers.onWrite?.(data, this);
    });
  }
  writeValueWithResponse(data) {
    return this.server.run(async () => {
      await this.handlers.onWrite?.(data, this);
    });
  }
  writeValueWithoutResponse(data) {
    return this.server.run(async () => {
      await this.handlers.onWrite?.(data, this);
    });
  }
  readValue() {
    return this.server.run(async () => this.value);
  }
  startNotifications() {
    this.notifyStarts++;
    return this.server.run(async () => this);
  }
  stopNotifications() {
    return this.server.run(async () => this);
  }
}

class UnqueuedCharacteristic {
  constructor(server, handlers = {}) {
    this.server = server;
    this.handlers = handlers;
  }
  writeValue(data) {
    return this.server.run(async () => {
      await this.handlers.onWrite?.(data, this);
    });
  }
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

function makeReadFile(name, size) {
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    data[i] = (i * 17 + 3) & 255;
  }
  return { name, data, crc: crc32(data) };
}

function attachSmartGauge(ch, file) {
  const chunk = 20;
  ch.handlers.onWrite = async (raw, characteristic) => {
    const data = raw instanceof Uint8Array ? raw : new Uint8Array(raw.buffer || raw);
    const op = data[0];
    queueMicrotask(() => {
      if (op === 30) {
        const status = new Uint8Array(19);
        status[0] = 3;
        status[1] = 7;
        characteristic.emit(packet("D", status));
        return;
      }
      if (op === 25) {
        const nameBytes = new TextEncoder().encode(file.name);
        const x = new Uint8Array(18 + nameBytes.length);
        x[0] = 0;
        x[1] = 1;
        x.set(u32le(file.data.length), 2);
        x.set(u32le(file.crc), 6);
        x[17] = nameBytes.length;
        x.set(nameBytes, 18);
        characteristic.emit(packet("X", x));
        characteristic.emit(packet("X", Uint8Array.of(255, 1)));
        return;
      }
      if (op === 26) {
        const kind = data[1];
        const off = data[2] | data[3] << 8 | data[4] << 16 | data[5] << 24;
        const window = data[8] || 4;
        const payload = kind === READ_KIND.JSON ? new TextEncoder().encode('{"ok":true}') : file.data;
        for (let i = 0; i < window; i++) {
          const start = off + i * chunk;
          if (start >= payload.length) {
            break;
          }
          const slice = payload.subarray(start, Math.min(payload.length, start + chunk));
          const g = new Uint8Array(9 + slice.length);
          g[0] = kind;
          g.set(u32le(start), 1);
          g.set(u32le(payload.length), 5);
          g.set(slice, 9);
          characteristic.emit(packet("G", g));
        }
      }
    });
  };
}

test.beforeEach(() => {
  resetGattQueueForTests();
  setGattRetryWaitForTests(() => 1);
  installGattQueue(FakeCharacteristic.prototype);
});

test("enqueueGatt serializes overlapping writes and retries GATT busy errors", async () => {
  const server = new FakeGattServer();
  const ch = new FakeCharacteristic(server);
  const order = [];
  let busyOnce = true;
  let concurrent = 0;
  let maxConcurrent = 0;

  const write = label => enqueueGatt(async () => {
    concurrent++;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    try {
      if (busyOnce) {
        busyOnce = false;
        throw busyError();
      }
      order.push(label);
      return label;
    } finally {
      concurrent--;
    }
  });

  const results = await Promise.all([write(1), write(2), write(3), write(4)]);
  assert.deepEqual(results, [1, 2, 3, 4]);
  assert.deepEqual(order, [1, 2, 3, 4]);
  assert.equal(maxConcurrent, 1);

  const queuedWrites = await Promise.all([
    ch.writeValue(Uint8Array.of(11)),
    ch.writeValueWithResponse(Uint8Array.of(12)),
    ch.writeValueWithoutResponse(Uint8Array.of(13)),
    ch.readValue()
  ]);
  assert.equal(queuedWrites.length, 4);
  assert.equal(server.maxInFlight, 1);
  assert.equal(server.busyThrows, 0);
});

test("GATT queue retries a racing browser busy error up to 4 times", async () => {
  let attempts = 0;
  const value = await enqueueGatt(async () => {
    attempts++;
    if (attempts < 5) {
      throw busyError();
    }
    return "ok";
  });
  assert.equal(value, "ok");
  assert.equal(attempts, 5);
  assert.equal(isGattBusyError(busyError()), true);
});

test("file pull succeeds while a status poll write is in flight", async () => {
  const server = new FakeGattServer();
  const file = makeReadFile("read_0002", 96);
  const ch = new FakeCharacteristic(server);
  attachSmartGauge(ch, file);

  const poll = ch.writeValueWithResponse(Uint8Array.of(30));
  const pulled = await gaugeDownloadRead(ch, {
    name: file.name,
    size: file.data.length,
    crc: file.crc
  });
  await poll;

  assert.equal(pulled.bin.length, file.data.length);
  assert.equal(pulled.crc, file.crc);
  assert.deepEqual([...pulled.bin], [...file.data]);
  assert.equal(server.maxInFlight, 1);
  assert.equal(server.busyThrows, 0);

  const again = await gaugeDownload(ch, READ_KIND.BIN, file.name, {
    size: file.data.length,
    crc: file.crc
  });
  assert.equal(again.crc, file.crc);
  assert.ok(ch.notifyStarts >= 1);
});

test("without the queue, overlapping GATT writes throw already-in-progress", async () => {
  const server = new FakeGattServer();
  const ch = new UnqueuedCharacteristic(server);
  const first = ch.writeValue(Uint8Array.of(1));
  await assert.rejects(() => ch.writeValue(Uint8Array.of(2)), /GATT operation already in progress/i);
  await first;
  assert.equal(server.busyThrows, 1);
});
