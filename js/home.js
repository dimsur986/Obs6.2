// Tahap 4 — Home dashboard & kartu Operan. Dimuat sebelum app.js (hanya deklarasi fungsi).
// Tahap layanan DIHITUNG dari data tercatat; tidak menyimpulkan discharge atau kepatuhan protokol.
function derivePatientStage(c) {
  const st = getHandoverState(c);
  const adm = (c.events || []).find(e => e.kind === 'pacu_admisi');
  if (adm) return (c.pacuHistory || []).length ? 'PACU — pemulihan (ada penilaian skor)' : 'PACU — sudah diterima, belum ada penilaian skor';
  if (st.status === 'menunggu') return 'Menunggu penerimaan operan';
  if (st.status === 'klarifikasi') return 'Operan menunggu klarifikasi';
  if (st.status === 'diterima') return 'Operan diterima — menunggu admisi PACU';
  if ((c.vitals || []).length || (c.drugs || []).length || (c.fluids || []).length) return 'Intra-operatif';
  return 'Persiapan / Pra-operatif';
}

function buildOutstanding(c) {
  const out = [], warn = [];
  const p = c.patient || {}, t = c.technique || {};
  const si = Object.values(c.signIn || {}).filter(Boolean).length;
  if (si < 4) out.push(`WHO Sign-In: ${si}/4 item terpenuhi`);
  if (!hoHas(p.allergy)) out.push('Alergi belum diisi');
  if (!hoHas(p.diagnosis)) out.push('Diagnosis belum diisi');
  if (!hoHas(t.airway)) out.push('Airway belum diisi');
  if (!(c.vitals || []).length) out.push('Belum ada tanda vital');
  const ev = (c.askep || []).filter(x => !x.evaluasi).length;
  if (ev) out.push(`${ev} asuhan keperawatan belum dievaluasi`);
  const st = getHandoverState(c);
  if (st.status === 'menunggu') { out.push('Operan menunggu penerimaan'); warn.push('Operan belum diterima'); }
  if (st.status === 'klarifikasi') { out.push('Operan menunggu klarifikasi'); warn.push('Ada permintaan klarifikasi operan'); }
  const cf = (c.conflicts || []).filter(x => !x.resolved).length;
  if (cf) warn.push(`${cf} konflik data sinkronisasi perlu ditinjau`);
  const al = hoHas(p.allergy) && !/^tidak ada$/i.test(String(p.allergy).trim());
  if (al) warn.unshift(`ALERGI: ${p.allergy}`);
  return { out, warn };
}

function syncSummary(c) {
  const on = fbConfig && fbConfig.enabled && fbConfig.databaseURL;
  if (!on) return 'Mode lokal (cloud nonaktif) — data hanya di perangkat ini';
  const net = navigator.onLine ? 'online' : 'offline';
  const last = c.lastSyncAt ? `terakhir tersinkron ${new Date(c.lastSyncAt).toLocaleTimeString('id-ID')}` : 'belum pernah tersinkron';
  const pend = (c.metaUpdatedAt || 0) > (c.metaSyncedAt || 0) ? ' • ada perubahan belum terkirim' : '';
  return `Cloud (${net}) • ${last}${pend}`;
}

function renderHomeDashboard() {
  const box = document.getElementById('home-dashboard');
  if (!box) return;
  if (!hasActiveCase()) { box.innerHTML = ''; return; }
  const c = getActiveCase(), p = c.patient, t = c.technique;
  const nurse = getActiveNurseInfo();
  const { out, warn } = buildOutstanding(c);
  const last = (c.vitals || []).slice().sort(cmpRec).pop();
  const recent = buildUnifiedTimeline(c).sort((a, b) => ((b.rec && b.rec.ts) || 0) - ((a.rec && a.rec.ts) || 0)).slice(0, 5);
  const row = (k, v) => `<div class="flex justify-between gap-3 py-1.5 border-b border-slate-100 dark:border-slate-800 text-xs"><span class="text-slate-500 dark:text-slate-400 shrink-0">${esc(k)}</span><span class="font-bold text-right break-words min-w-0">${esc(v)}</span></div>`;
  const card = (title, inner) => `<section class="bg-white dark:bg-ok-surface rounded-2xl border border-slate-200 dark:border-slate-800 p-4"><h3 class="text-[11px] font-bold uppercase tracking-wider text-teal-700 dark:text-teal-400 mb-2">${esc(title)}</h3>${inner}</section>`;
  const qa = (label, fn) => `<button type="button" onclick="${fn}" class="min-h-[44px] px-3 rounded-xl bg-slate-100 dark:bg-slate-800 text-xs font-bold text-slate-800 dark:text-slate-100 text-left">${esc(label)}</button>`;
  box.innerHTML = `
    ${warn.length ? `<div role="alert" class="rounded-2xl border-2 border-amber-400 bg-amber-50 dark:bg-amber-950/40 p-3 space-y-1">${warn.map(w => `<div class="text-xs font-extrabold text-amber-900 dark:text-amber-200">⚠ ${esc(w)}</div>`).join('')}</div>` : ''}
    ${card('Pasien aktif', `
      <div class="text-base font-extrabold text-slate-900 dark:text-white">${esc(hoVal(p.name))}</div>
      ${row('No. RM', hoVal(p.rm))}${row('ID Kasus', c.id)}${row('Diagnosis', hoVal(p.diagnosis))}${row('Tindakan', hoVal(p.procedure))}
      ${row('Teknik anestesi', hoVal(t.type))}${row('ASA', hoVal(p.asa))}${row('Alergi', hoVal(p.allergy))}`)}
    ${card('Status layanan', `
      ${row('Tahap (dari data tercatat)', derivePatientStage(c))}${row('Perawat penanggung jawab', `${nurse.name} [${nurse.code}]`)}
      ${row('Kondisi terakhir', last ? `${last.time} • TD ${last.sbp}/${last.dbp}, HR ${last.hr}, SpO₂ ${last.spo2}%` : 'Belum tersedia')}
      ${row('Sinkronisasi', syncSummary(c))}`)}
    ${card(`Tugas belum selesai (${out.length})`, out.length ? `<ul class="space-y-1">${out.map(o => `<li class="text-xs flex gap-2"><span aria-hidden="true">☐</span><span>${esc(o)}</span></li>`).join('')}</ul>` : '<p class="text-xs text-slate-500">Tidak ada yang terdeteksi kosong dari data tercatat.</p>')}
    ${card('Aktivitas terakhir', recent.length ? recent.map(r => `<div class="py-1.5 border-b border-slate-100 dark:border-slate-800 text-xs"><span class="font-mono text-slate-500">${esc(r.time)}</span> <span class="font-bold">${esc(r.badge)}</span> — ${esc(r.title)}</div>`).join('') : '<p class="text-xs text-slate-500">Belum ada aktivitas.</p>')}
    ${card('Akses cepat', `<div class="grid grid-cols-2 gap-2">
      ${qa('Pasien baru', 'goNewPatient()')}${qa('Pasien tersimpan', 'openDrawer()')}${qa('Scan barcode', 'goNewPatient(true)')}
      ${qa('Monitoring', "switchMainTab('intraop')")}${qa('Operan', "switchMainTab('pacu')")}${qa('PACU', 'openPacuAdmissionModal()')}</div>`)}`;
}

// Berpindah ke pasien lain: kasus aktif hanya dilepas dari tampilan, TIDAK dihapus.
function goNewPatient(receive) {
  if (hasActiveCase()) { state.activeCaseId = null; saveState(false); refreshAllViews(); showToast('Kasus sebelumnya tetap tersimpan (menu Pasien tersimpan)'); }
  switchMainTab('home');
  setHomePane(receive ? 'receive' : 'new');
}

function renderOperanCard() {
  const box = document.getElementById('operan-center-card');
  if (!box) return;
  if (!hasActiveCase()) { box.innerHTML = ''; return; }
  const c = getActiveCase(), st = getHandoverState(c);
  const label = { none: 'Belum ada operan', menunggu: '⏳ Menunggu penerimaan', klarifikasi: '❓ Menunggu klarifikasi', diterima: '✓ Operan terakhir diterima' }[st.status];
  const who = st.out ? `${st.out.from} → ${hoToText(st.out)} (${st.out.time})` : '';
  box.innerHTML = `<div class="bg-white dark:bg-ok-surface rounded-2xl border border-slate-200 dark:border-slate-800 p-4 space-y-2">
    <div class="text-[11px] font-bold uppercase tracking-wider text-teal-700 dark:text-teal-400">Handover Center</div>
    <div class="text-sm font-extrabold">${esc(label)}</div>${who ? `<div class="text-xs text-slate-500">${esc(who)}</div>` : ''}
    <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
      <button type="button" onclick="openHandoverModal()" class="min-h-[44px] rounded-xl bg-amber-600 text-white text-xs font-extrabold">${st.status === 'menunggu' || st.status === 'klarifikasi' ? 'Terima / Klarifikasi Operan' : 'Serahkan Operan'}</button>
      <button type="button" onclick="openPacuAdmissionModal()" class="min-h-[44px] rounded-xl bg-slate-100 dark:bg-slate-800 text-xs font-bold">Penerimaan di PACU</button>
      <button type="button" onclick="openOrderModal()" class="min-h-[44px] rounded-xl bg-slate-100 dark:bg-slate-800 text-xs font-bold">Instruksi Dokter</button></div></div>`;
}

// Bar aksi cepat (+Vital/+Obat/+Cairan/+Kejadian) hanya relevan di tab Klinis dengan pasien aktif.
function updateQuickBar() {
  const qb = document.getElementById('mobile-quick-bar');
  if (qb) qb.classList.toggle('hidden', !(hasActiveCase() && state.activeTab === 'intraop'));
}
