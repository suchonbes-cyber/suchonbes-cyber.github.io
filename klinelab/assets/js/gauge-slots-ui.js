/*! © 2026 เบส Garage — สงวนลิขสิทธิ์ ห้ามคัดลอก ดัดแปลง หรือนำไปใช้โดยไม่ได้รับอนุญาต */
import {
  gaugeListSlots,
  gaugeStoreSlot,
  gaugeDeleteSlot,
  slotNameBytes,
  SLOT_COUNT,
  SLOT_NAME_MAX,
} from './gauge-flash.js';
import { isK73Half } from './k73extend.js';
import { imageChecksumOk, sum8 } from './k73.js';

export const LOCKED_MSG = 'จัดการไฟล์ในการ์ด SD ของเกจยังไม่พร้อม';

const REASONS = {
  ok: 'ตรวจผ่าน',
  empty: 'ว่าง',
  size: 'ขนาดไม่ใช่ 64 KB',
  sum8: 'ผลรวม 8 บิตไม่เป็น 00',
  noblocks: 'ไม่มีข้อมูล (FF ทั้งไฟล์)',
  blockframe: 'บล็อกเขียนไม่ผ่าน',
  io: 'อ่าน/เขียน SD ไม่ได้',
  nosd: 'ไม่มีการ์ด SD',
  badslot: 'ช่องไม่ถูกต้อง',
  crc: 'CRC ไม่ตรง',
};

export const reasonTh = (q) => REASONS[q] || String(q ?? '');

const esc = (q) => String(q ?? '').replace(/[&<>"']/g, (ch) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}[ch]));

const hex32 = (q) => (q >>> 0).toString(16).toUpperCase().padStart(8, '0');

export function fmtThai(q) {
  if (!q) return '—';
  const d = new Date(1000 * (q + 0x6270));
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export const fitName = (q) => new TextDecoder().decode(slotNameBytes(q));

export function defaultName(q) {
  return fitName(String(q || 'klinelab').replace(/\.(bin|rom)$/i, ''));
}

export const nameTooLong = (q) => new TextEncoder().encode(String(q || '')).length > SLOT_NAME_MAX;

function checksumNote(bin) {
  if (!bin || bin.length !== 0x10000) return '';
  if (imageChecksumOk(bin)) return ' · checksum sum8 = 00';
  return ` · sum8 = ${sum8(bin).toString(16).toUpperCase().padStart(2, '0')} — จะแก้ไบต์ 0x0000 ให้อัตโนมัติก่อนส่ง`;
}

export function createSlotsController(q) {
  const api = {
    list: gaugeListSlots,
    store: gaugeStoreSlot,
    del: gaugeDeleteSlot,
    ...(q.api || {}),
  };
  const model = {
    slots: null,
    busy: false,
    stage: '—',
    pct: 0,
    last: '—',
    tone: '',
    name: '',
    nameTouched: false,
    error: '',
  };
  const notify = () => q.onChange?.(model);
  const manageAllowed = () => (typeof q.allowed === 'function' ? !!q.allowed() : true);
  const writeStatus = () => (manageAllowed() ? status() : LOCKED_MSG);
  const status = () => {
    if (!(q.connected() && q.ch())) return 'ยังไม่ได้เชื่อมเกจ BLE (กด "เชื่อมเกจ BLE")';
    if (model.busy) return 'กำลังทำงานอยู่';
    if (q.busyElsewhere?.()) return 'เกจกำลังแฟลช/อัปเดตอยู่ — รอให้เสร็จก่อน';
    return null;
  };

  const run = async (stage, work) => {
    model.busy = true;
    model.stage = stage;
    model.pct = 0;
    model.error = '';
    notify();
    try {
      return await work();
    } catch (err) {
      model.error = err.message;
      model.last = 'ไม่สำเร็จ: ' + err.message;
      model.tone = 'err';
      model.stage = 'ยังไม่ได้เขียนอะไรลง ECU';
      throw err;
    } finally {
      model.busy = false;
      notify();
    }
  };

  const controller = {
    model,
    status,
    writeStatus,
    fileInfo() {
      const file = q.getFile();
      if (file && file.bin) {
        if (file.bin.length === 0x8000 && isK73Half(file.bin) && typeof q.extend32 === 'function') {
          return {
            ok: true,
            needsExtend: true,
            text: file.name + ' · 32 KB (K73-T32 ครึ่งล่าง — จะต่อเป็น 64 KB ด้วยไฟล์ ORI อัตโนมัติก่อนส่งลงช่อง)'
              + (file.cells ? ' · รวม ' + file.cells + ' ช่องที่แก้' : ''),
            file,
          };
        }
        if (file.bin.length !== 0x10000) {
          return {
            ok: false,
            text: file.name + ' · ' + file.bin.length + ' ไบต์ — ต้องเป็น 65536 ไบต์ (64 KB) พอดี',
          };
        }
        return {
          ok: true,
          text: file.name + ' · 64 KB'
            + (file.cells ? ' · รวม ' + file.cells + ' ช่องที่แก้' : '')
            + checksumNote(file.bin)
            + (file.fixedChecksum ? ' · แก้ checksum ' + file.fixedChecksum : ''),
          file,
        };
      }
      return { ok: false, text: 'ยังไม่มีไฟล์ (เปิดไฟล์ในหน้าตาราง หรือกด "เลือกไฟล์ .bin 64 KB")' };
    },
    setName(value) {
      model.name = String(value ?? '');
      model.nameTouched = true;
      notify();
    },
    nameFor(file) {
      return model.nameTouched && model.name.trim() ? fitName(model.name.trim()) : defaultName(file?.name);
    },
    async refresh() {
      const blocked = status();
      if (blocked) {
        model.last = blocked;
        model.tone = 'err';
        notify();
        return null;
      }
      return run('อ่านรายการช่อง…', async () => {
        model.slots = await api.list(q.ch());
        model.stage = 'อ่านรายการแล้ว';
        model.last = 'รีเฟรชรายการช่องแล้ว';
        model.tone = '';
        return model.slots;
      });
    },
    async store(slot) {
      const blocked = writeStatus();
      if (blocked) {
        model.last = blocked;
        model.tone = 'err';
        notify();
        return false;
      }
      const info = controller.fileInfo();
      if (!info.ok) {
        model.last = info.text;
        model.tone = 'err';
        notify();
        return false;
      }
      let file = info.file;
      let text = info.text;
      if (info.needsExtend) {
        try {
          file = await q.extend32(info.file);
          if (!file?.bin || file.bin.length !== 0x10000) throw new Error('ต่อไฟล์ 32 KB → 64 KB ไม่สำเร็จ');
          text = file.name + ' · 64 KB'
            + (file.cells ? ' · รวม ' + file.cells + ' ช่องที่แก้' : '')
            + checksumNote(file.bin)
            + (file.fixedChecksum ? ' · ' + file.fixedChecksum : '');
        } catch (err) {
          model.error = err.message;
          model.last = err.message;
          model.tone = 'err';
          notify();
          return false;
        }
      }
      const name = controller.nameFor(file);
      const current = model.slots?.find((row) => row.slot === slot);
      const confirmText = 'เพิ่มไฟล์ลงช่อง ' + slot + ' ของเกจ?\nชื่อ: ' + name + '\nไฟล์: ' + text
        + (current?.present ? '\n⚠️ ช่องนี้มีไฟล์ "' + current.name + '" อยู่ — จะถูกแทนที่' : '')
        + '\nเก็บลงการ์ด SD เท่านั้น ยังไม่เขียนลง ECU';
      if (!q.confirm(confirmText)) return false;
      return run('ส่งไฟล์ไปที่เกจ…', async () => {
        const result = await api.store(q.ch(), file.bin, slot, name, {
          unix: Math.floor((q.now?.() ?? Date.now()) / 1000),
          onUpload: (done, total) => {
            model.pct = Math.round((done / total) * 100);
            model.stage = 'ส่งไฟล์ไปที่เกจ ' + model.pct + '%';
            notify();
          },
        });
        model.pct = 100;
        model.stage = 'เกจเก็บไฟล์ลง SD แล้ว';
        model.last = 'เก็บในช่อง ' + slot + ' แล้ว · CRC32 ' + hex32(result.crc) + ' · ' + result.blocks
          + ' บล็อก — แฟลชจากหน้าจอเกจ (ECU FILES) บนกล่องสำรองเท่านั้น';
        model.tone = 'ok';
        try { model.slots = await api.list(q.ch()); } catch { /* keep previous list */ }
        return true;
      });
    },
    async remove(slot) {
      const blocked = writeStatus();
      if (blocked) {
        model.last = blocked;
        model.tone = 'err';
        notify();
        return false;
      }
      const current = model.slots?.find((row) => row.slot === slot);
      const confirmText = 'ลบไฟล์ในช่อง ' + slot
        + (current?.present ? ' ("' + current.name + '")' : '')
        + ' ออกจากการ์ด SD ของเกจ?\nECU ไม่ถูกแตะ';
      if (!q.confirm(confirmText)) return false;
      return run('ลบช่อง ' + slot + '…', async () => {
        await api.del(q.ch(), slot);
        model.stage = 'ลบแล้ว';
        model.last = 'ลบช่อง ' + slot + ' แล้ว';
        model.tone = 'ok';
        try { model.slots = await api.list(q.ch()); } catch { /* keep previous list */ }
        return true;
      });
    },
  };
  return controller;
}

export function renderSlotsHtml(slots, { disabled = false, canStore = false, canWrite = true } = {}) {
  if (!slots) return '<div class="gs-empty">กด "รีเฟรชรายการช่อง" เพื่อดูไฟล์ในเกจ</div>';
  const rows = [];
  for (let slot = 1; slot <= SLOT_COUNT; slot++) {
    const row = slots.find((item) => item.slot === slot) || { slot, present: false, reason: 'empty' };
    const noSd = row.reason === 'nosd';
    const badge = row.present
      ? (row.valid
        ? '<span class="badge badge-ok">ตรวจผ่าน</span>'
        : '<span class="badge badge-err">' + esc(reasonTh(row.reason)) + '</span>')
      : '<span class="badge">' + (noSd ? 'ไม่มีการ์ด SD' : 'ว่าง') + '</span>';
    const sizeText = row.present ? ((row.size || 0) + ' ไบต์ · ') : '';
    const info = row.present
      ? sizeText + 'CRC ' + hex32(row.crc) + ' · ' + row.blocks + ' บล็อก · ' + fmtThai(row.received)
      : (noSd ? 'ใส่การ์ด SD (FAT32) แล้วรีสตาร์ทเกจ' : 'กดเพิ่มไฟล์ลงช่องนี้ได้');
    const download = row.present
      ? '<button class="btn btn-sm" data-gs="download" data-slot="' + slot + '"' + (disabled ? ' disabled' : '') + '>ดาวน์โหลด</button>'
      : '';
    const manage = canWrite
      ? '<button class="btn btn-sm btn-primary" data-gs="store" data-slot="' + slot + '"'
        + (disabled || !canStore || noSd ? ' disabled' : '')
        + '>เพิ่มไฟล์ลงช่อง ' + slot + '</button>'
        + '<button class="btn btn-sm btn-ghost" data-gs="delete" data-slot="' + slot + '"'
        + (disabled || !row.present ? ' disabled' : '')
        + '>ลบไฟล์</button>'
      : '';
    rows.push(
      '<div class="gs-slot" data-slot="' + slot + '"' + (row.present ? ' data-present="1"' : '') + '>'
      + '<div class="gs-num">' + slot + '</div>'
      + '<div class="gs-main"><div class="gs-name">'
      + (row.present ? esc(row.name || ('slot' + slot)) : '— ว่าง —')
      + ' ' + badge + '</div><div class="gs-info mono">' + esc(info) + '</div></div>'
      + '<div class="gs-act">' + download + manage + '</div></div>',
    );
  }
  return rows.join('');
}

export function initGaugeSlotsUi(q) {
  const { $ } = q;
  const card = $('#gsCard');
  if (!card) return null;
  let picked = null;
  let lastHtml = null;
  const controller = createSlotsController({
    ...q,
    getFile: () => ($('#gsSource')?.value === 'pick' ? picked : q.openedFile()),
    onChange: () => paint(),
  });

  function paint() {
    card.hidden = false;
    const canManage = typeof q.allowed === 'function' ? !!q.allowed() : true;
    card.querySelectorAll('[data-local-only]').forEach((el) => { el.hidden = !canManage; });
    card.querySelectorAll('[data-public-only]').forEach((el) => { el.hidden = canManage; });
    const model = controller.model;
    const blocked = controller.status();
    const info = controller.fileInfo();
    $('#gsStatus').textContent = blocked && blocked !== 'กำลังทำงานอยู่'
      ? blocked
      : 'พร้อม · เฟิร์มแวร์เกจ ' + (q.info()?.fw || '?');
    $('#gsFileInfo').textContent = info.text;
    const nameInput = $('#gsName');
    if (nameInput && document.activeElement !== nameInput) {
      nameInput.value = info.ok ? controller.nameFor(info.file) : model.name;
    }
    $('#gsNameWarn').hidden = !(new TextEncoder().encode(String(nameInput?.value || '')).length > SLOT_NAME_MAX);
    $('#gsStage').textContent = model.stage;
    $('#gsPct').textContent = model.pct + '%';
    $('#gsBar').style.width = model.pct + '%';
    const last = $('#gsLast');
    last.textContent = model.last;
    last.dataset.tone = model.tone;
    $('#gsRefresh').disabled = !!blocked;
    const slots = model.slots || [1, 2, 3, 4].map((slot) => ({ slot, present: false, reason: 'empty' }));
    const html = renderSlotsHtml(slots, {
      disabled: !!blocked,
      canStore: info.ok && canManage,
      canWrite: canManage,
    });
    if (html !== lastHtml) {
      lastHtml = html;
      $('#gsSlots').innerHTML = html;
    }
  }

  $('#gsRefresh')?.addEventListener('click', () => controller.refresh().catch((err) => q.toast(err.message, 'err')));
  $('#gsName')?.addEventListener('input', (ev) => controller.setName(ev.target.value));
  $('#gsSource')?.addEventListener('change', () => paint());
  $('#gsPick')?.addEventListener('click', () => $('#gsFile').click());
  $('#gsFile')?.addEventListener('change', (ev) => {
    const file = ev.target.files[0];
    ev.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      picked = { bin: new Uint8Array(reader.result), name: file.name };
      $('#gsSource').value = 'pick';
      controller.model.nameTouched = false;
      paint();
    };
    reader.readAsArrayBuffer(file);
  });
  $('#gsSlots')?.addEventListener('click', (ev) => {
    const btn = ev.target.closest?.('button[data-gs]');
    if (!btn || btn.disabled) return;
    const slot = Number(btn.dataset.slot);
    const canManage = typeof q.allowed === 'function' ? !!q.allowed() : true;
    if (btn.dataset.gs === 'download' || canManage) {
      if (btn.dataset.gs === 'download') {
        q.onDownloadSlot?.(slot, controller.model.slots?.find((row) => row.slot === slot));
      } else {
        (btn.dataset.gs === 'store' ? controller.store(slot) : controller.remove(slot))
          .then((ok) => { if (ok) q.toast(controller.model.last, 'ok'); })
          .catch((err) => q.toast(err.message, 'err'));
      }
    } else {
      q.toast(LOCKED_MSG, 'err');
    }
  });
  const ensureHomeManage = () => {
    const home = document.getElementById('rhSd');
    if (!home || home.querySelector('#gsHomeManage')) return;
    const conn = home.querySelector('.rh-sd-conn') || home;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'gsHomeManage';
    btn.className = 'rh-sd-btn';
    btn.textContent = 'เพิ่ม / ลบไฟล์';
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const slotBtn = home.querySelector('[data-sd="1"]');
      slotBtn?.click();
    });
    conn.appendChild(btn);
  };
  const homeRoot = document.getElementById('race') || document.body;
  new MutationObserver(ensureHomeManage).observe(homeRoot, { childList: true, subtree: true });
  ensureHomeManage();
  setInterval(paint, 1000);
  paint();
  return controller;
}
