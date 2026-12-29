/* เบส Garage · KLINELAB — ออโต้ปรับน้ำมัน Closed-Loop (O2 Trim) + แฟลชปลอดภัย
 * อ้างอิงแกนตารางน้ำมันหลัก K73-T32 จริง (29 RPM × 25 TPS ที่ 0x0010 / 0x004A)
 * โหมด 1: น้ำมันหลัก 0x007C + ชดเชย 0x0626 | โหมด 2: น้ำมันหลัก 0x2680 + ชดเชย 0x5700
 * เขียนค่า 16-bit LE ชุดเดียวกันลงทั้งคู่ของโหมดที่เลือก | เช็คซัม: byte 0x0000 (sum8 == 0x00)
 * กฎความปลอดภัย:
 *  - เก็บเฉพาะ Closed-Loop: EOT >= 65°C, TPS 1..45%, RPM 1200..7500, |dTPS| <= 3%, O2 trim 0.75..1.25
 *  - ปรับเฉพาะช่องที่มีตัวอย่าง >= 15, ถ่วงน้ำหนัก 60% (0.60), ล็อกเพดานสูงสุด ±10.0% ต่อรอบ
 *  - ห้ามแก้ช่อง WOT / Open-Loop (TPS > 45%) เด็ดขาด
 *  - ปุ่มแฟลชเปิดเฉพาะเมื่อ RPM === 0 และ VBAT >= 12.2V และลิงก์ K-Line/เกจเชื่อมต่ออยู่
 */

export const O2_AT_ROWS = 29;
export const O2_AT_COLS = 25;
export const O2_AT_ROM_SIZE = 65536;
export const O2_AT_ADDR_MODE1 = 0x007c;
export const O2_AT_ADDR_COMP1 = 0x0626;
export const O2_AT_ADDR_MODE2 = 0x2680;
export const O2_AT_ADDR_COMP2 = 0x5700;

export const O2_AT_LIMITS = Object.freeze({
  minEotC: 65,
  minTpsPct: 1,
  maxTpsPct: 45,
  minRpm: 1200,
  maxRpm: 7500,
  maxDtpsPct: 3,
  minTrimRatio: 0.75,
  maxTrimRatio: 1.25,
  minSamples: 15,
  damping: 0.60,
  maxClampPct: 10.0,
  minFlashVbat: 12.2,
});

export const O2_AT_RPM_BP = Object.freeze([
  800, 1100, 1200, 1300, 1400, 1500, 1600, 1800, 2000, 2250,
  2500, 2750, 3000, 3250, 3500, 3750, 4000, 4250, 4500, 5000,
  5500, 6000, 6500, 7000, 7500, 8000, 8500, 9000, 9300,
]);

export const O2_AT_TPS_BP = Object.freeze([
  0.0, 0.4, 0.8, 1.2, 1.8, 2.4, 3.2, 4.4, 5.7, 7.4,
  9.2, 11.0, 13.0, 15.0, 18.0, 22.0, 26.0, 30.0, 34.9, 40.0,
  45.0, 50.0, 54.9, 65.0, 72.5,
]);

export function nearestIndex(axis, val) {
  let best = 0;
  let bestDiff = Math.abs(val - axis[0]);
  for (let i = 1; i < axis.length; i++) {
    const d = Math.abs(val - axis[i]);
    if (d < bestDiff) { bestDiff = d; best = i; }
  }
  return best;
}

export function isWotCol(col) {
  return col < 0 || col >= O2_AT_COLS || O2_AT_TPS_BP[col] > O2_AT_LIMITS.maxTpsPct;
}

export function canFlashO2Rom({ rpm, vbat, klineAlive }) {
  if (!Number.isFinite(rpm) || rpm !== 0) {
    return { ok: false, reason: 'ต้องดับเครื่องก่อน (RPM ต้องเป็น 0)' };
  }
  if (!Number.isFinite(vbat) || vbat < O2_AT_LIMITS.minFlashVbat) {
    return { ok: false, reason: 'แรงดันแบตต่ำกว่า 12.2V' };
  }
  if (!klineAlive) {
    return { ok: false, reason: 'ยังไม่ได้เชื่อมต่อ K-Line / เกจ (หรือยังไม่ได้เปิดกุญแจ ON)' };
  }
  return { ok: true, reason: 'พร้อมแฟลชปลอดภัย' };
}

export class O2AutoTuneEngine {
  constructor() {
    this.enabled = false;
    this.sumErrX100 = new Int32Array(O2_AT_ROWS * O2_AT_COLS);
    this.count = new Uint16Array(O2_AT_ROWS * O2_AT_COLS);
    this.hasPrevTps = false;
    this.prevTps = 0;
    this.totalAccepted = 0;
    this.totalRejected = 0;
  }

  setEnabled(on) {
    this.enabled = !!on;
    if (!this.enabled) this.hasPrevTps = false;
  }

  clear() {
    this.sumErrX100.fill(0);
    this.count.fill(0);
    this.hasPrevTps = false;
    this.prevTps = 0;
    this.totalAccepted = 0;
    this.totalRejected = 0;
  }

  feedSample({ rpm, tps, eot, o2TrimRatio }) {
    if (!this.enabled) return { accepted: false, reason: 'disabled' };

    const hadPrev = this.hasPrevTps;
    const prevTps = this.prevTps;
    this.prevTps = tps;
    this.hasPrevTps = Number.isFinite(tps);

    if (!Number.isFinite(eot) || eot < O2_AT_LIMITS.minEotC) {
      this.totalRejected++;
      return { accepted: false, reason: 'cold_eot' };
    }
    if (!Number.isFinite(tps) || tps < O2_AT_LIMITS.minTpsPct) {
      this.totalRejected++;
      return { accepted: false, reason: 'tps_low' };
    }
    if (tps > O2_AT_LIMITS.maxTpsPct) {
      this.totalRejected++;
      return { accepted: false, reason: 'tps_wot' };
    }
    if (!Number.isFinite(rpm) || rpm < O2_AT_LIMITS.minRpm || rpm > O2_AT_LIMITS.maxRpm) {
      this.totalRejected++;
      return { accepted: false, reason: 'rpm_range' };
    }
    if (hadPrev && Math.abs(tps - prevTps) > O2_AT_LIMITS.maxDtpsPct) {
      this.totalRejected++;
      return { accepted: false, reason: 'tps_transient' };
    }
    if (!Number.isFinite(o2TrimRatio) || o2TrimRatio < O2_AT_LIMITS.minTrimRatio || o2TrimRatio > O2_AT_LIMITS.maxTrimRatio) {
      this.totalRejected++;
      return { accepted: false, reason: 'trim_range' };
    }

    const r = nearestIndex(O2_AT_RPM_BP, rpm);
    const c = nearestIndex(O2_AT_TPS_BP, tps);
    if (isWotCol(c)) {
      this.totalRejected++;
      return { accepted: false, reason: 'tps_wot' };
    }

    const idx = r * O2_AT_COLS + c;
    const errX100 = Math.round((o2TrimRatio - 1.0) * 10000);
    if (this.count[idx] < 65535) {
      this.sumErrX100[idx] += errX100;
      this.count[idx] += 1;
    }
    this.totalAccepted++;
    return { accepted: true, row: r, col: c };
  }

  getPreviewCells() {
    const cells = [];
    for (let r = 0; r < O2_AT_ROWS; r++) {
      for (let c = 0; c < O2_AT_COLS; c++) {
        if (isWotCol(c)) continue;
        const idx = r * O2_AT_COLS + c;
        const n = this.count[idx];
        if (n < O2_AT_LIMITS.minSamples) continue;
        const avgPct = (this.sumErrX100[idx] / n) / 100;
        let applyPct = avgPct * O2_AT_LIMITS.damping;
        if (applyPct > O2_AT_LIMITS.maxClampPct) applyPct = O2_AT_LIMITS.maxClampPct;
        if (applyPct < -O2_AT_LIMITS.maxClampPct) applyPct = -O2_AT_LIMITS.maxClampPct;
        cells.push({
          row: r,
          col: c,
          rpm: O2_AT_RPM_BP[r],
          tps: O2_AT_TPS_BP[c],
          count: n,
          avgPct,
          applyPct,
        });
      }
    }
    return cells;
  }

  getSummary() {
    let activeCells = 0;
    let eligibleCells = 0;
    for (let r = 0; r < O2_AT_ROWS; r++) {
      for (let c = 0; c < O2_AT_COLS; c++) {
        if (isWotCol(c)) continue;
        const n = this.count[r * O2_AT_COLS + c];
        if (n > 0) activeCells++;
        if (n >= O2_AT_LIMITS.minSamples) eligibleCells++;
      }
    }
    return {
      enabled: this.enabled,
      totalAccepted: this.totalAccepted,
      totalRejected: this.totalRejected,
      activeCells,
      eligibleCells,
    };
  }
}

function readLe16(rom, off) {
  return rom[off] | (rom[off + 1] << 8);
}

function writeLe16(rom, off, val) {
  rom[off] = val & 0xff;
  rom[off + 1] = (val >> 8) & 0xff;
}

export function applyToRom(srcRom, engine, opts = {}) {
  return applyO2TrimToRom(srcRom, engine, opts);
}

export function applyO2TrimToRom(srcRom, engine, { targetMode2 = false } = {}) {
  if (!(srcRom instanceof Uint8Array) || srcRom.length !== O2_AT_ROM_SIZE) {
    throw new Error('ต้องโหลดไฟล์ ROM K73-T32 ขนาด 64KB (65,536 ไบต์) ก่อน');
  }
  const rom = srcRom.slice();
  const base = targetMode2 ? O2_AT_ADDR_MODE2 : O2_AT_ADDR_MODE1;
  const pairBase = targetMode2 ? O2_AT_ADDR_COMP2 : O2_AT_ADDR_COMP1;
  const cells = engine.getPreviewCells();
  let modified = 0;
  let maxPosPct = 0;
  let maxNegPct = 0;

  for (const cell of cells) {
    if (isWotCol(cell.col)) continue;
    const idx = (cell.row * O2_AT_COLS + cell.col) * 2;
    const mainOff = base + idx;
    const pairOff = pairBase + idx;
    const oldVal = readLe16(rom, mainOff);
    if (oldVal === 0) continue;
    const mult = 1 + cell.applyPct / 100;
    const newVal = Math.max(1, Math.min(65535, Math.round(oldVal * mult)));
    const pairOld = readLe16(rom, pairOff);
    if (newVal !== oldVal || pairOld !== newVal) {
      writeLe16(rom, mainOff, newVal);
      writeLe16(rom, pairOff, newVal);
      modified++;
    }
    if (cell.applyPct > maxPosPct) maxPosPct = cell.applyPct;
    if (cell.applyPct < maxNegPct) maxNegPct = cell.applyPct;
  }

  let sumRest = 0;
  for (let i = 1; i < O2_AT_ROM_SIZE; i++) sumRest += rom[i];
  rom[0] = (0x100 - (sumRest & 0xff)) & 0xff;

  let sumAll = 0;
  for (let i = 0; i < O2_AT_ROM_SIZE; i++) sumAll += rom[i];
  const sum8 = sumAll & 0xff;
  if (sum8 !== 0) throw new Error('ตรวจสอบเช็คซัม 8-bit ไม่ผ่าน (sum8 != 0x00)');

  return {
    rom,
    targetOffset: base,
    pairOffset: pairBase,
    cellsEligible: cells.length,
    cellsModified: modified,
    wotCellsSkipped: O2_AT_ROWS * 4,
    maxPosPct,
    maxNegPct,
    checksumByte: rom[0],
    sum8,
  };
}

export function initO2AutoTuneUi(ctx) {
  const { $, state, toast } = ctx;
  const card = $('#o2atCard');
  if (!card) return null;

  const engine = new O2AutoTuneEngine();
  let lastLive = { rpm: null, tps: null, eot: null, vbat: null, trimRatio: null, at: 0 };
  let patchedRom = null;
  let patchedMeta = null;

  const elToggle = $('#o2atToggle');
  const elClear = $('#o2atClear');
  const elTarget = $('#o2atTarget');
  const elApply = $('#o2atApply');
  const elDl = $('#o2atDownload');
  const elFlash = $('#o2atFlash');
  const elStat = $('#o2atStat');
  const elLive = $('#o2atLive');
  const elBody = $('#o2atPreviewBody');
  const elMsg = $('#o2atMsg');

  function liveConnected() {
    const fresh = lastLive.at > 0 && (Date.now() - lastLive.at) < 4000;
    return fresh && !!(state.bleActive || state.liveOn || state.connected);
  }

  function updateFlashButton() {
    if (!elFlash) return;
    const chk = canFlashO2Rom({
      rpm: lastLive.rpm,
      vbat: lastLive.vbat,
      klineAlive: liveConnected(),
    });
    const hasRom = patchedRom instanceof Uint8Array && patchedRom.length === O2_AT_ROM_SIZE;
    elFlash.disabled = !(hasRom && chk.ok);
    elFlash.title = hasRom ? chk.reason : 'กด "ปรับตาราง + เช็กเช็คซัม" ก่อน';
  }

  function render() {
    const s = engine.getSummary();
    if (elToggle) {
      elToggle.textContent = s.enabled ? '⏹ หยุดเก็บค่า O2 Trim' : '▶ เริ่มเก็บค่า O2 Trim';
      elToggle.classList.toggle('btn-primary', !s.enabled);
    }
    if (elStat) {
      elStat.textContent =
        `เก็บได้ ${s.totalAccepted} ตัวอย่าง (ตัดออก ${s.totalRejected}) · ใช้งาน ${s.activeCells} ช่อง · พร้อมปรับ ${s.eligibleCells} ช่อง (≥15 ตัวอย่าง, WOT >45% ล็อกไว้)`;
    }
    if (elLive) {
      const trimStr = Number.isFinite(lastLive.trimRatio)
        ? `${((lastLive.trimRatio - 1) * 100 >= 0 ? '+' : '')}${((lastLive.trimRatio - 1) * 100).toFixed(1)}%`
        : '—';
      elLive.textContent =
        `RPM: ${lastLive.rpm ?? '—'} · TPS: ${Number.isFinite(lastLive.tps) ? lastLive.tps.toFixed(1) + '%' : '—'} · EOT: ${Number.isFinite(lastLive.eot) ? Math.round(lastLive.eot) + '°C' : '—'} · STFT: ${trimStr} · VBAT: ${Number.isFinite(lastLive.vbat) ? lastLive.vbat.toFixed(1) + 'V' : '—'}`;
    }
    if (elBody) {
      const cells = engine.getPreviewCells();
      if (!cells.length) {
        elBody.innerHTML = '<tr><td colspan="5" style="text-align:center;opacity:.75">ยังไม่มีช่องที่ครบ 15 ตัวอย่างในช่วง Closed-Loop (EOT ≥65°C, TPS 1–45%, RPM 1200–7500)</td></tr>';
      } else {
        elBody.innerHTML = cells.slice(0, 40).map((c) => {
          const signAvg = c.avgPct >= 0 ? '+' : '';
          const signApp = c.applyPct >= 0 ? '+' : '';
          return `<tr><td>${c.rpm}</td><td>${c.tps.toFixed(1)}%</td><td>${c.count}</td><td>${signAvg}${c.avgPct.toFixed(1)}%</td><td><b>${signApp}${c.applyPct.toFixed(1)}%</b></td></tr>`;
        }).join('');
      }
    }
    if (elApply) {
      elApply.disabled = !(state.bin instanceof Uint8Array && state.bin.length === O2_AT_ROM_SIZE && s.eligibleCells > 0);
    }
    if (elDl) elDl.disabled = !(patchedRom instanceof Uint8Array);
    updateFlashButton();
  }

  elToggle?.addEventListener('click', () => {
    engine.setEnabled(!engine.enabled);
    render();
  });

  elClear?.addEventListener('click', () => {
    engine.clear();
    patchedRom = null;
    patchedMeta = null;
    if (elMsg) elMsg.textContent = 'ล้างค่าที่เก็บไว้แล้ว';
    render();
  });

  elApply?.addEventListener('click', () => {
    try {
      const targetMode2 = elTarget?.value === 'm2';
      const res = applyO2TrimToRom(state.bin, engine, { targetMode2 });
      patchedRom = res.rom;
      patchedMeta = res;
      state.bin = res.rom.slice();
      ctx.onRomPatched?.(res);
      if (elMsg) {
        elMsg.textContent =
          `ปรับตารางคู่ ${targetMode2 ? 'Mode 2 (0x2680 + 0x5700)' : 'Mode 1 (0x007C + 0x0626)'} แล้ว ${res.cellsModified}/${res.cellsEligible} ช่อง (WOT >45% ล็อกไว้ ${res.wotCellsSkipped} ช่อง) · byte 0x0000 = 0x${res.checksumByte.toString(16).toUpperCase().padStart(2, '0')} · sum8 = 0x00 ✓`;
      }
      toast('ปรับตารางน้ำมัน Closed-Loop และคำนวณเช็คซัม 0x00 เรียบร้อย', 'ok');
      render();
    } catch (err) {
      if (elMsg) elMsg.textContent = 'ผิดพลาด: ' + (err?.message || err);
      toast(err?.message || String(err), 'err');
    }
  });

  elDl?.addEventListener('click', () => {
    if (!patchedRom) return;
    const baseName = (state.binName || 'K73-T32').replace(/\.bin$/i, '');
    const tag = elTarget?.value === 'm2' ? '_M2_o2trim.bin' : '_M1_o2trim.bin';
    ctx.downloadBin(patchedRom, baseName + tag);
  });

  elFlash?.addEventListener('click', async () => {
    if (!patchedRom) return;
    const chk = canFlashO2Rom({
      rpm: lastLive.rpm,
      vbat: lastLive.vbat,
      klineAlive: liveConnected(),
    });
    if (!chk.ok) {
      toast('ห้ามแฟลช: ' + chk.reason, 'err');
      updateFlashButton();
      return;
    }
    if (!confirm(`ยืนยันแฟลชไฟล์ที่ปรับน้ำมันแล้วลงกล่อง ECU?\n(RPM=0, แบต ${lastLive.vbat.toFixed(1)}V, sum8=0x00)`)) return;
    try {
      await ctx.flashPatchedRom(patchedRom, patchedMeta);
    } catch (err) {
      toast('แฟลชไม่สำเร็จ: ' + (err?.message || err), 'err');
    }
  });

  render();

  return {
    engine,
    onLive(d, fuel) {
      if (!d) return;
      const trimRatio = (fuel && fuel.o2TrimValid && Number.isFinite(fuel.o2TrimRatio))
        ? fuel.o2TrimRatio
        : (Number.isFinite(d.stft) ? d.stft : null);
      lastLive = {
        rpm: Number.isFinite(d.rpm) ? d.rpm : null,
        tps: Number.isFinite(d.tps) ? d.tps : null,
        eot: Number.isFinite(d.ect) ? d.ect : null,
        vbat: Number.isFinite(d.bat) ? d.bat : null,
        trimRatio,
        at: Date.now(),
      };
      if (engine.enabled && Number.isFinite(trimRatio)) {
        engine.feedSample({
          rpm: lastLive.rpm,
          tps: lastLive.tps,
          eot: lastLive.eot,
          o2TrimRatio: trimRatio,
        });
      }
      render();
    },
    render,
  };
}
