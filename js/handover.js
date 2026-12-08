// Tahap 3 — Smart SBAR & Handover Center.
// Dimuat SEBELUM app.js: hanya deklarasi fungsi/konstanta; semua dependensi (state, getActiveCase, esc, dst.) dipakai saat dipanggil.
// Model operan append-only (aman untuk sinkronisasi per-ID, riwayat tidak pernah ditimpa):
//   kind 'serah'   = penyerahan oleh perawat penanggung jawab (ringkasan klinis dibekukan saat itu)
//   kind 'ack'     = penerimaan ('diterima') atau permintaan klarifikasi ('klarifikasi') oleh perawat penerima
//   kind 'catatan' = catatan klarifikasi tambahan
// Tanggung jawab (patient.nurse) berpindah HANYA saat ack berstatus 'diterima'. Record lama (tanpa kind / 'terima') tetap valid.
const NA_TEXT = 'Belum tersedia';
const HO_CHECKLIST = [
  ['id', 'Identitas pasien (nama/RM/gelang) sesuai'],
  ['summary', 'Ringkasan klinis & kondisi terakhir sudah dibaca'],
  ['meds', 'Obat dan cairan yang telah diberikan sudah diperiksa'],
  ['problems', 'Masalah aktif, kejadian & tindakan yang belum selesai dipahami'],
  ['lines', 'Airway, jalur/akses, dan alat terpasang sudah diperiksa pada pasien']
];
const SBAR_AUTO_HEAD = '[OTOMATIS dari data tercatat';
const SBAR_MANUAL_HEAD = '[CATATAN MANUAL]';

const hoHas = v => { const t = String(v ?? '').trim(); return t !== '' && t !== '-'; };
const hoVal = v => hoHas(v) ? String(v).trim() : NA_TEXT;

// Fakta klinis dari data aktual. Tidak ada nilai karangan; yang kosong ditandai "Belum tersedia".
function buildClinicalFacts(c) {
  const p = c.patient || {}, t = c.technique || {};
  const vit = (c.vitals || []).slice().sort(cmpRec);
  const last = vit[vit.length - 1];
  const fb = calcFluidBalance(c);
  const sgn = n => (n >= 0 ? '+' : '') + n;
  const s = [], b = [], a = [], r = [];

  s.push(`Pasien: ${hoVal(p.name)} (RM ${hoVal(p.rm)}), usia ${hoVal(p.age)}, BB ${hoHas(p.weight) ? p.weight + ' kg' : NA_TEXT}.`);
  s.push(`Tindakan: ${hoVal(p.procedure)}. Teknik anestesi: ${hoVal(t.type)}.`);
  s.push(`Diagnosis: ${hoVal(p.diagnosis)}.`);
  s.push(last ? `Kondisi terakhir tercatat pukul ${last.time}: TD ${last.sbp}/${last.dbp}, HR ${last.hr}, SpO₂ ${last.spo2}%.` : `Kondisi terakhir: ${NA_TEXT} (belum ada tanda vital).`);

  b.push(`ASA: ${hoVal(p.asa)}. Alergi: ${hoVal(p.allergy)}.`);
  b.push(`Airway: ${hoVal(t.airway)}. Ventilasi: ${hoVal(t.vent)}. Akses/jalur: ${hoVal(t.line)}.`);
  b.push(`Dokter anestesi: ${hoVal(p.span)}. Operator: ${hoVal(p.surgeon)}.`);
  b.push(`Riwayat penyakit: ${hoVal(p.history)}.`);

  if (last) {
    a.push(`Tanda vital terakhir (${last.time}): TD ${last.sbp}/${last.dbp} (MAP ${calcMAP(last.sbp, last.dbp)}), HR ${last.hr}, SpO₂ ${last.spo2}%`
      + `${hoHas(last.etco2) ? ', EtCO₂ ' + last.etco2 : ''}${hoHas(last.temp) ? ', suhu ' + last.temp + '°C' : ''}.`);
    const rec = vit.slice(-3);
    if (rec.length > 1) a.push(`Tren ${rec.length} pengukuran terakhir — SBP: ${rec.map(v => v.sbp).join(' → ')}; HR: ${rec.map(v => v.hr).join(' → ')}; SpO₂: ${rec.map(v => v.spo2).join(' → ')}.`);
  } else a.push(`Tanda vital: ${NA_TEXT}.`);
  a.push(`Cairan: masuk ${fb.inVol} mL, perdarahan ${fb.ebl} mL, urine ${fb.urine} mL, balance ${sgn(fb.net)} mL.`);
  const drugs = (c.drugs || []).slice().sort(cmpRec).slice(-5);
  a.push(drugs.length ? `Obat terakhir (maks. 5): ${drugs.map(d => `${d.name} ${d.dose} ${d.unit}${d.time ? ' @' + d.time : ''}`).join('; ')}.` : `Obat: ${NA_TEXT} (belum ada pencatatan).`);
  const evs = (c.events || []).filter(e => !e.kind).slice().sort(cmpRec).slice(-5);
  a.push(evs.length ? `Kejadian tercatat (maks. 5): ${evs.map(e => `[${e.time}] ${e.desc}`).join('; ')}.` : 'Kejadian/komplikasi: tidak ada yang tercatat.');
  const dx = (c.askep || []).map(x => x.dxLabel).filter(Boolean);
  a.push(dx.length ? `Diagnosis keperawatan tercatat: ${dx.join('; ')}.` : `Diagnosis keperawatan: ${NA_TEXT}.`);
  const pc = (c.pacuHistory || [])[0];
  if (pc) a.push(`Skor pemulihan terakhir: ${pc.scaleName} ${pc.score} (${pc.time}).`);

  const ords = (c.events || []).filter(e => e.kind === 'instruksi').slice().sort(cmpRec).slice(-5);
  r.push(ords.length ? `Instruksi dokter terverifikasi (maks. 5): ${ords.map(o => `[${o.time}] ${o.orderedBy}: ${o.text}`).join('; ')}.` : `Instruksi dokter yang telah diverifikasi: ${NA_TEXT} — catat lewat "Instruksi Dokter" atau isi manual.`);
  const adm = (c.events || []).find(e => e.kind === 'pacu_admisi');
  if (adm) a.push(`Tiba di PACU pukul ${adm.time}. Kondisi saat tiba: ${adm.condition}.`);
  r.push(`Rencana pemantauan: ${NA_TEXT} — isi manual sesuai protokol rumah sakit.`);
  const gaps = [];
  if (!vit.length) gaps.push('belum ada tanda vital');
  if (!(c.drugs || []).length) gaps.push('belum ada catatan obat');
  if ((c.askep || []).some(x => !x.evaluasi)) gaps.push('ada asuhan keperawatan belum dievaluasi');
  if (!hoHas(p.allergy)) gaps.push('alergi belum diisi');
  if (!hoHas(t.airway)) gaps.push('airway belum diisi');
  r.push(gaps.length ? `Data belum lengkap: ${gaps.join('; ')}.` : 'Tidak ada data wajib yang terdeteksi kosong.');
  return { s, b, a, r };
}

function composeSbarField(existing, autoText, stamp) {
  const ex = String(existing || '');
  let manual = '';
  const mi = ex.indexOf(SBAR_MANUAL_HEAD);
  if (mi >= 0) manual = ex.slice(mi + SBAR_MANUAL_HEAD.length).trim();
  else if (ex.trim() && !ex.startsWith(SBAR_AUTO_HEAD)) manual = ex.trim();   // teks lama buatan perawat dipertahankan
  return `${SBAR_AUTO_HEAD} • ${stamp}]\n${autoText}` + (manual ? `\n\n${SBAR_MANUAL_HEAD}\n${manual}` : '');
}

function autoFillSBAR() {
  const c = getActiveCase();
  const f = buildClinicalFacts(c);
  const stamp = nowHHMM();
  ['s', 'b', 'a', 'r'].forEach(k => { c.sbar[k] = composeSbarField(c.sbar[k], f[k].join('\n'), stamp); });
  touchMeta(c);
  saveState();
  renderPacuTab();
  showToast('SBAR diperbarui dari data tercatat. Catatan manual dipertahankan.');
}

function buildHandoverSummary(c) {
  const f = buildClinicalFacts(c);
  return ['SITUASI', ...f.s, '', 'LATAR BELAKANG', ...f.b, '', 'PENILAIAN', ...f.a, '', 'REKOMENDASI / TINDAK LANJUT', ...f.r].join('\n');
}

function getHandoverState(c) {
  const hs = (c.handovers || []).slice().sort((x, y) => (x.ts || 0) - (y.ts || 0));
  let out = null;
  hs.forEach(h => { if (h.kind === 'serah') out = h; });
  if (!out) return { status: 'none' };
  const acks = hs.filter(h => h.kind === 'ack' && h.refId === out.id);
  const notes = hs.filter(h => h.kind === 'catatan' && h.refId === out.id);
  if (acks.some(x => x.status === 'diterima')) return { status: 'diterima', out, acks, notes };
  return { status: acks.length ? 'klarifikasi' : 'menunggu', out, acks, notes };
}

function hoLabel(h) {
  if (h.kind === 'serah') return 'Operan diserahkan';
  if (h.kind === 'ack') return h.status === 'diterima' ? 'Operan DITERIMA' : 'Operan menunggu klarifikasi';
  if (h.kind === 'catatan') return 'Catatan klarifikasi';
  return 'Operan ID';
}
function hoToText(h) { return hoHas(h.to) ? `${h.to}${h.toCode ? ' [' + h.toCode + ']' : ''}` : '(menunggu penerima)'; }

function openHandoverModal() {
  if (!hasActiveCase()) return showToast('Pilih kasus dulu', 'warn');
  const c = getActiveCase(), st = getHandoverState(c), me = getActiveNurseInfo();
  const pending = st.status === 'menunggu' || st.status === 'klarifikasi';
  const pre = t => `<pre class="whitespace-pre-wrap text-[11px] leading-snug p-3 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 max-h-56 overflow-y-auto font-sans">${esc(t)}</pre>`;
  const badge = { none: 'Belum ada operan', menunggu: '⏳ Menunggu penerimaan', klarifikasi: '❓ Menunggu klarifikasi', diterima: '✓ Operan terakhir diterima' }[st.status];
  const scan = `
    <div class="p-3 rounded-xl bg-slate-900 text-center border border-slate-700 space-y-2">
      <video id="barcode-video-preview" playsinline muted class="hidden w-full h-32 object-cover rounded-lg bg-black"></video>
      <div id="barcode-cam-status" class="text-[11px] text-slate-300">${pending ? 'Scan/ketik kode ID Anda sebagai perawat penerima:' : 'Opsional: scan/ketik kode ID perawat penerima yang dituju:'}</div>
      <div class="flex gap-2">
        <input type="text" id="ho-scan-code" inputmode="text" autocapitalize="characters" oninput="resolveNurseByBarcode(this.value, false)" placeholder="mis. ANEST-002" ${pending ? 'required' : ''} class="flex-1 min-h-[44px] px-3 rounded-xl bg-white text-slate-900 text-sm font-mono" />
        <button type="button" onclick="startCameraBarcodeScanner('ho-scan-code', (code) => resolveNurseByBarcode(code, true))" class="min-h-[44px] px-3 rounded-xl bg-amber-500 text-white text-xs font-bold">Kamera</button>
      </div>
    </div>
    <div class="p-2.5 rounded-xl bg-amber-50/70 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-xs">
      <span class="text-slate-500 dark:text-slate-400">Identifikasi perawat (barcode hanya identifikasi, bukan bukti operan dipahami):</span>
      <div id="ho-matched-nurse-name" class="font-extrabold text-amber-800 dark:text-amber-200 mt-0.5">Masukkan atau scan kode ID perawat...</div>
    </div>`;
  const hist = [...(st.acks || []), ...(st.notes || [])].sort((x, y) => (x.ts || 0) - (y.ts || 0)).map(h => `
    <div class="text-[11px] p-2 rounded-lg border border-slate-200 dark:border-slate-700"><b>${esc(h.time)} • ${esc(hoLabel(h))}</b> — ${esc(h.createdBy)}${h.note ? `<br>${esc(h.note)}` : ''}</div>`).join('');

  let body = `<div class="p-2.5 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-xs flex justify-between gap-2">
      <div><span class="text-[10px] uppercase font-bold text-slate-400 block">Penanggung jawab saat ini</span><strong>${esc(me.name)}</strong> <span class="font-mono">${esc(me.code)}</span></div>
      <div class="font-bold text-right">${badge}</div></div>`;
  if (pending) {
    const o = st.out;
    body += `<h4 class="text-xs font-bold uppercase">Ringkasan saat diserahkan (${esc(o.time)}, oleh ${esc(o.from)})</h4>${pre(o.summary || o.note || NA_TEXT)}
      ${o.note ? `<div class="text-xs"><b>Catatan penyerah:</b> ${esc(o.note)}</div>` : ''}
      ${hist ? `<h4 class="text-xs font-bold uppercase">Riwayat klarifikasi</h4>${hist}` : ''}
      <details class="text-xs"><summary class="font-bold min-h-[44px] flex items-center">Data terkini kasus (live)</summary>${pre(buildHandoverSummary(c))}</details>
      ${scan}
      <div class="space-y-1">${HO_CHECKLIST.map(([k, t]) => `<label class="flex items-start gap-2 text-xs min-h-[44px] items-center"><input type="checkbox" id="ho-chk-${k}" class="w-5 h-5 shrink-0" /> <span>${esc(t)}</span></label>`).join('')}</div>
      <input type="text" id="ho-note" placeholder="Catatan / pertanyaan klarifikasi" class="w-full min-h-[44px] px-3 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-sm" />
      <div class="grid grid-cols-1 gap-2">
        <button type="button" onclick="acceptHandover('diterima')" class="min-h-[44px] rounded-xl bg-emerald-600 text-white text-xs font-extrabold">Konfirmasi Penerimaan &amp; Ambil Alih Tanggung Jawab</button>
        <button type="button" onclick="acceptHandover('klarifikasi')" class="min-h-[44px] rounded-xl bg-amber-500 text-white text-xs font-extrabold">Minta Klarifikasi (tanggung jawab belum berpindah)</button>
        <button type="button" onclick="acceptHandover('catatan')" class="min-h-[44px] rounded-xl bg-slate-200 dark:bg-slate-800 text-xs font-bold">Tambah Catatan Saja</button>
      </div>`;
  } else {
    body += `<h4 class="text-xs font-bold uppercase">Ringkasan yang akan dibekukan saat operan</h4>${pre(buildHandoverSummary(c))}
      <form onsubmit="submitHandover(event)" class="space-y-3">${scan}
        <input type="text" id="ho-note" placeholder="Catatan penyerah (masalah aktif, tindakan belum selesai, instruksi terverifikasi)" class="w-full min-h-[44px] px-3 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-sm" />
        <button type="submit" class="w-full min-h-[44px] rounded-xl bg-amber-600 text-white text-xs font-extrabold">Serahkan Operan (tanggung jawab tetap pada Anda sampai diterima)</button>
      </form>`;
  }
  openModal('Handover Center', `<div class="space-y-3">${body}</div>`);
}

function pickHandoverCode(code) { const i = document.getElementById('ho-scan-code'); if (i) { i.value = code; resolveNurseByBarcode(code, false); } }

function resolveNurseByBarcode(rawCode, autoConfirm = false) {
  const code = String(rawCode || '').trim().toUpperCase();
  const boxName = document.getElementById('ho-matched-nurse-name');
  if (!boxName) return null;
  const found = state.masterStaff.find(s => s.role === 'nurse' && s.code.toUpperCase() === code);
  if (found) {
    boxName.textContent = `✓ ${found.name} [${found.code}]`;
    boxName.className = 'font-extrabold text-emerald-700 dark:text-emerald-300 mt-0.5';
    if (autoConfirm) showToast(`Barcode ${found.code} terbaca (${found.name})`);
    return found;
  }
  boxName.textContent = code ? `⚠ Kode ID "${code}" tidak terdaftar di Master Staf` : 'Masukkan atau scan kode ID perawat...';
  boxName.className = 'font-bold text-rose-600 dark:text-rose-400 mt-0.5';
  return null;
}

// Penyerahan (perawat pertama). Tidak mengalihkan tanggung jawab.
function submitHandover(e) {
  e.preventDefault();
  const c = getActiveCase();
  if (['menunggu', 'klarifikasi'].includes(getHandoverState(c).status)) return showToast('Masih ada operan yang menunggu penerimaan', 'warn');
  const sender = getActiveNurseInfo();
  const code = document.getElementById('ho-scan-code').value.trim();
  const target = code ? resolveNurseByBarcode(code, false) : null;
  if (code && !target) return showToast('Kode ID penerima tidak terdaftar', 'error');
  if (target && target.code === sender.code) return showToast('Penerima tidak boleh sama dengan penyerah', 'error');
  c.handovers = c.handovers || [];
  c.handovers.push({
    id: makeId('ho'), ts: Date.now(), updatedAt: Date.now(), time: nowHHMM(), inputAt: nowHHMMSS(), kind: 'serah',
    from: sender.name, fromCode: sender.code, to: target ? target.name : '', toCode: target ? target.code : '',
    note: document.getElementById('ho-note').value.trim(), summary: buildHandoverSummary(c),
    createdBy: getLoggedInNurseInfo().name
  });
  touchMeta(c);
  saveState(); closeModal(); refreshAllViews();
  showToast('Operan diserahkan. Menunggu penerimaan oleh perawat penerima.');
}

// Penerimaan / klarifikasi / catatan (perawat penerima). Hanya 'diterima' yang memindahkan tanggung jawab.
function acceptHandover(mode) {
  const c = getActiveCase(), st = getHandoverState(c);
  if (!['menunggu', 'klarifikasi'].includes(st.status)) return showToast('Tidak ada operan yang menunggu', 'warn');
  const recv = resolveNurseByBarcode(document.getElementById('ho-scan-code').value, false);
  if (!recv) return showToast('Scan/ketik kode ID perawat yang valid dulu', 'error');
  const note = document.getElementById('ho-note').value.trim();
  const o = st.out;
  if (mode !== 'catatan' && recv.code === o.fromCode) return showToast('Penerima tidak boleh sama dengan penyerah', 'error');
  if (mode !== 'diterima' && !note) return showToast('Isi catatan / pertanyaan klarifikasi', 'error');
  const checklist = {};
  HO_CHECKLIST.forEach(([k]) => { const el = document.getElementById('ho-chk-' + k); checklist[k] = !!(el && el.checked); });
  if (mode === 'diterima' && !Object.values(checklist).every(Boolean)) return showToast('Lengkapi seluruh checklist penerimaan, atau pilih Minta Klarifikasi', 'error');
  const base = { id: makeId('ho'), ts: Date.now(), updatedAt: Date.now(), time: nowHHMM(), inputAt: nowHHMMSS(), refId: o.id,
    from: o.from, fromCode: o.fromCode, to: recv.name, toCode: recv.code, note, createdBy: recv.name };
  c.handovers = c.handovers || [];
  if (mode === 'catatan') c.handovers.push({ ...base, kind: 'catatan' });
  else {
    c.handovers.push({ ...base, kind: 'ack', status: mode, checklist,
      differentFromIntended: !!(o.toCode && o.toCode !== recv.code) });
    if (mode === 'diterima') { c.patient.nurse = recv.name; c.patient.nurseCode = recv.code; }
  }
  touchMeta(c);
  saveState(); closeModal(); refreshAllViews();
  showToast(mode === 'diterima' ? `Operan diterima. Tanggung jawab: ${recv.name}` : (mode === 'klarifikasi' ? 'Permintaan klarifikasi dicatat. Tanggung jawab belum berpindah.' : 'Catatan ditambahkan'));
}

// ===== Event klinis terstruktur (disimpan di c.events dengan field kind; ikut sinkron, audit, timeline) =====
const SIGNIN_LABELS = { identitas: 'Identitas & Informed Consent', puasa: 'Puasa & Gigi Palsu Aman', mesinObat: 'Mesin Anestesi & Obat Siap', suctionAirway: 'Suction & Airway Teruji' };

function eventBadge(e) {
  const m = {
    instruksi: ['Instruksi', 'bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300', 'Instruksi dokter terverifikasi'],
    signin: ['Sign-In', 'bg-teal-100 text-teal-800 dark:bg-teal-950 dark:text-teal-300', 'WHO Sign-In'],
    teknik: ['Teknik', 'bg-slate-200 text-slate-800 dark:bg-slate-800 dark:text-slate-200', 'Teknik anestesi'],
    pacu_admisi: ['PACU Admisi', 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300', 'Penerimaan PACU']
  };
  return m[e.kind] || ['Kejadian', 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300', 'Timeline Klinis'];
}

// time = waktu kejadian (HH:MM); ts/inputAt = waktu pencatatan
function pushClinicalEvent(c, kind, desc, extra = {}, time) {
  const audit = makeAuditMeta();
  const rec = { id: makeId('e'), ts: Date.now(), updatedAt: Date.now(), time: time || nowHHMM(), desc, kind, ...extra, createdBy: audit.createdBy, inputAt: audit.inputAt };
  c.events.push(rec);
  return rec;
}

function logSignInEvent(c, key, checked) {
  pushClinicalEvent(c, 'signin', `WHO Sign-In — ${SIGNIN_LABELS[key] || key}: ${checked ? 'Sesuai' : 'Dibatalkan / belum diperiksa'}`, { item: key, checked: !!checked });
}

function openOrderModal() {
  if (!requireActiveCase()) return;
  const docs = state.masterStaff.filter(s => s.role === 'span');
  const inp = 'w-full min-h-[44px] px-3 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-sm';
  openModal('Instruksi Dokter (terverifikasi)', `<form onsubmit="submitOrder(event)" class="space-y-3">
    <p class="text-[11px] text-slate-500">Hanya instruksi yang benar-benar diberikan dokter dan telah dibacakan ulang (read-back) yang dicatat di sini. Sistem tidak membuat instruksi otomatis.</p>
    <select id="ord-by" required class="${inp}"><option value="">Pilih dokter pemberi instruksi</option>${docs.map(d => `<option value="${esc(d.name)}">${esc(d.name)}</option>`).join('')}</select>
    <input type="time" id="ord-time" value="${esc(nowHHMM())}" class="${inp}" />
    <textarea id="ord-text" rows="3" required placeholder="Isi instruksi (apa adanya)" class="${inp}"></textarea>
    <label class="flex items-center gap-2 text-xs min-h-[44px]"><input type="checkbox" id="ord-verified" class="w-5 h-5" /> Sudah dibacakan ulang dan diverifikasi dengan dokter</label>
    <button type="submit" class="w-full min-h-[44px] rounded-xl bg-blue-600 text-white text-xs font-extrabold">Catat Instruksi</button></form>`);
}
function submitOrder(e) {
  e.preventDefault();
  const c = getActiveCase();
  const by = document.getElementById('ord-by').value, text = document.getElementById('ord-text').value.trim(), time = document.getElementById('ord-time').value || nowHHMM();
  if (!by || !text) return showToast('Dokter pemberi dan isi instruksi wajib diisi', 'error');
  if (!document.getElementById('ord-verified').checked) return showToast('Instruksi harus diverifikasi (read-back) sebelum dicatat', 'error');
  const me = getLoggedInNurseInfo();
  pushClinicalEvent(c, 'instruksi', `Instruksi ${by}: ${text}`, { orderedBy: by, text, verified: true, verifiedBy: me.name }, time);
  saveState(); closeModal(); refreshAllViews(); showToast('Instruksi terverifikasi dicatat');
}

const PACU_ADM_CHECKS = [
  ['id', 'Identitas pasien (gelang/RM) sesuai dengan data kasus'],
  ['intraop', 'Data Intra-Op (ringkasan di atas) sudah diperiksa dan sesuai'],
  ['airway', 'Airway dan oksigenasi saat tiba sudah dinilai'],
  ['lines', 'Jalur/akses dan alat terpasang sudah diperiksa']
];
function openPacuAdmissionModal() {
  if (!requireActiveCase()) return;
  const c = getActiveCase(), st = getHandoverState(c);
  const exist = (c.events || []).find(e => e.kind === 'pacu_admisi');
  if (exist) return showToast(`Pasien sudah tercatat tiba di PACU pukul ${exist.time}`, 'warn');
  const inp = 'w-full min-h-[44px] px-3 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-sm';
  const warn = st.status === 'diterima' ? '' : `<div class="p-2 rounded-lg bg-amber-50 border border-amber-300 text-xs font-bold">⚠ Status operan: ${esc({ none: 'belum ada operan', menunggu: 'menunggu penerimaan', klarifikasi: 'menunggu klarifikasi' }[st.status] || st.status)}. Penerimaan tetap bisa dicatat dan status ini ikut tersimpan.</div>`;
  openModal('Penerimaan Pasien di PACU', `<form onsubmit="submitPacuAdmission(event)" class="space-y-3">
    <p class="text-[11px] text-slate-500">Data Intra-Op terisi otomatis dari kasus — tidak perlu diinput ulang.</p>
    <pre class="whitespace-pre-wrap text-[11px] leading-snug p-3 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 max-h-48 overflow-y-auto font-sans">${esc(buildHandoverSummary(c))}</pre>
    ${warn}
    <input type="time" id="adm-time" value="${esc(nowHHMM())}" class="${inp}" />
    ${PACU_ADM_CHECKS.map(([k, t]) => `<label class="flex items-center gap-2 text-xs min-h-[44px]"><input type="checkbox" id="adm-chk-${k}" class="w-5 h-5 shrink-0" /> <span>${esc(t)}</span></label>`).join('')}
    <textarea id="adm-cond" rows="2" required placeholder="Kondisi pasien saat tiba (kesadaran, napas, keluhan) — dari pengamatan langsung" class="${inp}"></textarea>
    <button type="submit" class="w-full min-h-[44px] rounded-xl bg-emerald-600 text-white text-xs font-extrabold">Catat Penerimaan di PACU</button></form>`);
}
function submitPacuAdmission(e) {
  e.preventDefault();
  const c = getActiveCase();
  const cond = document.getElementById('adm-cond').value.trim();
  if (!cond) return showToast('Kondisi saat tiba wajib diisi dari pengamatan langsung', 'error');
  const checklist = {}; PACU_ADM_CHECKS.forEach(([k]) => { checklist[k] = !!document.getElementById('adm-chk-' + k).checked; });
  const time = document.getElementById('adm-time').value || nowHHMM();
  const incomplete = Object.values(checklist).some(v => !v);
  pushClinicalEvent(c, 'pacu_admisi', `Pasien tiba di PACU. Kondisi: ${cond}${incomplete ? ' (verifikasi belum lengkap)' : ''}`,
    { condition: cond, checklist, verificationComplete: !incomplete, handoverStatus: getHandoverState(c).status, receivedBy: getLoggedInNurseInfo().name }, time);
  saveState(); closeModal(); refreshAllViews(); showToast('Penerimaan di PACU dicatat');
}
