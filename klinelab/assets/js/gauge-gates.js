/*! © 2026 เบส Garage — สงวนลิขสิทธิ์ ห้ามคัดลอก ดัดแปลง หรือนำไปใช้โดยไม่ได้รับอนุญาต */
import { SLOT_OP, READ_OP, OP } from './gauge-flash.js';

/** SD slot list/store/delete and the ROM upload used by STORE stay available on the public site. */
export const GAUGE_PUBLIC_OPS = Object.freeze([
  SLOT_OP.LIST,
  SLOT_OP.STORE,
  SLOT_OP.DELETE,
  READ_OP.RLIST,
  READ_OP.GET,
  READ_OP.RDEL,
  OP.BEGIN,
  OP.DATA,
  OP.VERIFY,
  OP.ABORT,
]);

export const LOCAL_ONLY_MSG = 'แฟลช ECU ผ่านเกจเปิดเฉพาะในเครื่อง (localhost) — เว็บจริงล็อกไว้';

export function gaugeGates(flashAllowed) {
  const flash = !!flashAllowed;
  return Object.freeze({
    readList: true,
    readDownload: true,
    readDelete: true,
    slotList: true,
    slotDownload: true,
    slotStore: true,
    slotDelete: true,
    ecuFlash: flash,
  });
}

export const opAllowed = (op, flashAllowed) => !!flashAllowed || GAUGE_PUBLIC_OPS.includes(op);

export function guardChannel(ch, flashAllowed) {
  if (!ch) return null;
  const check = (payload) => {
    const bytes = payload instanceof Uint8Array
      ? payload
      : new Uint8Array(payload.buffer ? payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength) : payload);
    if (!opAllowed(bytes[0], flashAllowed)) {
      const err = new Error(LOCAL_ONLY_MSG);
      err.code = 'locked';
      throw err;
    }
  };
  const wrapped = {
    get value() { return ch.value; },
    addEventListener: (...args) => ch.addEventListener?.(...args),
    removeEventListener: (...args) => ch.removeEventListener?.(...args),
    startNotifications: () => ch.startNotifications?.(),
    stopNotifications: () => ch.stopNotifications?.(),
    writeValue: async (payload) => { check(payload); return ch.writeValue(payload); },
  };
  if (typeof ch.writeValueWithResponse === 'function') {
    wrapped.writeValueWithResponse = async (payload) => { check(payload); return ch.writeValueWithResponse(payload); };
  }
  if (typeof ch.writeValueWithoutResponse === 'function') {
    wrapped.writeValueWithoutResponse = async (payload) => { check(payload); return ch.writeValueWithoutResponse(payload); };
  }
  return wrapped;
}
