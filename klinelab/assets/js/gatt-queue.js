/**
 * Android Chrome Web Bluetooth allows only one GATT operation at a time
 * across the whole GATT server. Every write/read/notify call is serialized
 * through this FIFO queue, with a short retry if the browser still reports
 * "GATT operation already in progress."
 */

const GATT_BUSY_RE = /GATT operation already in progress/i;
const GATT_METHODS = [
  "writeValue",
  "writeValueWithResponse",
  "writeValueWithoutResponse",
  "readValue",
  "startNotifications",
  "stopNotifications"
];
const MAX_RETRIES = 4;
const notifying = new WeakSet();

let gattChain = Promise.resolve();
let retryWaitMs = defaultRetryWaitMs;

function defaultRetryWaitMs(attempt) {
  return Math.min(120, 40 + attempt * 30);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function isGattBusyError(err) {
  return GATT_BUSY_RE.test(String(err?.message || err || ""));
}

async function runWithRetry(fn) {
  let lastErr;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isGattBusyError(err) || attempt === MAX_RETRIES) {
        throw err;
      }
      await sleep(retryWaitMs(attempt));
    }
  }
  throw lastErr;
}

export function enqueueGatt(fn) {
  const run = gattChain.then(() => runWithRetry(fn), () => runWithRetry(fn));
  gattChain = run.then(() => {}, () => {});
  return run;
}

export function setGattRetryWaitForTests(fn) {
  retryWaitMs = typeof fn === "function" ? fn : defaultRetryWaitMs;
}

export function resetGattQueueForTests() {
  gattChain = Promise.resolve();
  retryWaitMs = defaultRetryWaitMs;
}

function wrapGattMethod(proto, name, orig) {
  proto[name] = function (...args) {
    const self = this;
    return enqueueGatt(async () => {
      if (name === "startNotifications" && notifying.has(self)) {
        return self;
      }
      const result = await orig.apply(self, args);
      if (name === "startNotifications") {
        notifying.add(self);
      } else if (name === "stopNotifications") {
        notifying.delete(self);
      }
      return result;
    });
  };
}

export function installGattQueue(proto = globalThis.BluetoothRemoteGATTCharacteristic?.prototype) {
  if (!proto || proto.__klGattQueued) {
    return false;
  }
  Object.defineProperty(proto, "__klGattQueued", {
    value: true,
    configurable: true
  });
  for (const name of GATT_METHODS) {
    const orig = proto[name];
    if (typeof orig !== "function") {
      continue;
    }
    wrapGattMethod(proto, name, orig);
  }
  return true;
}

installGattQueue();
