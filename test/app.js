    const STORAGE_KEY = 'intra_obs_pacu_workspace_v3';
    const FB_CONFIG_KEY = 'intra_obs_firebase_cfg_v1';

    // Konfigurasi proyek Firebase "intra-obs". Aplikasi memakai REST API (bukan SDK), jadi hanya
    // apiKey, databaseURL, dan projectId yang dibutuhkan. Web API Key memang publik; keamanan data
    // ada di Firebase Rules (auth != null) dan akun yang dibuat admin.
    const DEFAULT_FIREBASE_CFG = {
      enabled: true,
      databaseURL: 'https://intra-obs-default-rtdb.asia-southeast1.firebasedatabase.app',
      apiKey: 'AIzaSyAStFeTncZX19RiCxm8HTnMeZhrz84s9eI',
      projectId: 'intra-obs',
      unitCode: 'OK-01'
    };

    const LOCK_CONFIG_KEY = 'intra_obs_lock_cfg_v1';
    const DEFAULT_LOCK_CFG = {
      enabled: false,
      pinHash: null,
      recoveryHash: null,
      idleMinutes: 5
    };

    // ---------------------------------------------------------------------
    // HELPER UMUM: escape HTML, id aman, array, waktu, validasi
    // ---------------------------------------------------------------------
    const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
    const isSafeId = id => typeof id === 'string' && SAFE_ID_RE.test(id);
    const toArray = x => Array.isArray(x) ? x : (x && typeof x === 'object' ? Object.values(x) : []);
    const makeId = prefix => prefix + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
    const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
    const BULAN_ID = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

    // Ambang peringatan visual (sesuaikan dengan protokol unit Anda)
    const ALERT_THRESHOLDS = { mapLow: 65, sbpLow: 90, hrLow: 50, hrHigh: 120, spo2Low: 92 };

    let persistWarned = false;
    let lastAlarmKey = null;
    let audioCtx = null;
    let syncQueued = false;
    let syncTimer = null;
    let fbAuth = null;

    function todayLabel() {
      const d = new Date();
      return `${String(d.getDate()).padStart(2, '0')} ${BULAN_ID[d.getMonth()]} ${d.getFullYear()}`;
    }

    // Urutan kronologis yang benar walau melewati tengah malam (memakai ts input + jam klinis)
    function recEpoch(r) {
      if (!r || !r.ts || !TIME_RE.test(r.time || '')) return null;
      const base = new Date(r.ts);
      const [h, m] = r.time.split(':').map(Number);
      const d = new Date(base.getFullYear(), base.getMonth(), base.getDate(), h, m, 0, 0);
      const diff = d.getTime() - r.ts;
      if (diff > 12 * 3600 * 1000) d.setDate(d.getDate() - 1);
      else if (diff < -12 * 3600 * 1000) d.setDate(d.getDate() + 1);
      return d.getTime();
    }
    function cmpRec(a, b) {
      const ea = recEpoch(a), eb = recEpoch(b);
      if (ea !== null && eb !== null && ea !== eb) return ea - eb;
      return String(a.time || '').localeCompare(String(b.time || ''));
    }

    function optNum(v) {
      if (v === '' || v === null || v === undefined) return '';
      const n = parseNum(v);
      return Number.isFinite(n) ? n : NaN;
    }

    function validateVital(v) {
      if (!TIME_RE.test(v.time || '')) return 'Jam tidak valid (format HH:MM)';
      const checks = [
        ['Sistolik', v.sbp, 0, 350, true],
        ['Diastolik', v.dbp, 0, 250, true],
        ['HR', v.hr, 0, 300, true],
        ['SpO₂', v.spo2, 0, 100, true],
        ['EtCO₂', v.etco2, 0, 100, false],
        ['Suhu', v.temp, 20, 45, false]
      ];
      for (const [label, val, min, max, required] of checks) {
        if (val === '' || val === undefined || val === null) {
          if (required) return `${label} wajib diisi`;
          continue;
        }
        if (typeof val !== 'number' || !Number.isFinite(val) || val < min || val > max) {
          return `${label} harus angka ${min}–${max}`;
        }
      }
      if (v.dbp > v.sbp) return 'Diastolik tidak boleh lebih besar dari sistolik';
      return null;
    }

    // ID perangkat stabil (per browser) untuk melacak asal perubahan & mendeteksi konflik
    function getDeviceId() {
      try {
        let d = localStorage.getItem('intra_obs_device_id');
        if (!d) {
          d = 'dev-' + ((window.crypto && crypto.randomUUID) ? crypto.randomUUID().slice(0, 12) : Math.random().toString(36).slice(2, 14));
          localStorage.setItem('intra_obs_device_id', d);
        }
        return d;
      } catch (e) { return 'dev-unknown'; }
    }

    function touchMeta(c) {
      const t = c || getActiveCase();
      t.metaUpdatedAt = Date.now();
      t.metaUpdatedBy = getDeviceId();
    }

    function isTypingNow() {
      const a = document.activeElement;
      return !!(a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName));
    }

    const DEFAULT_STATE = {
      darkMode: false,
      reminder5m: true,
      activeTab: 'intraop',
      intraPhase: 'monitoring',
      activeCaseId: null,
      masterStaff: [
        { id: 'st-1', role: 'span', code: 'SPAN-001', name: 'dr. Hendra Wijaya, Sp.An' },
        { id: 'st-2', role: 'span', code: 'SPAN-002', name: 'dr. Ratna Sari, Sp.An-TI' },
        { id: 'st-3', role: 'nurse', code: 'ANEST-001', name: 'Ns. Rina, S.Kep' },
        { id: 'st-4', role: 'nurse', code: 'ANEST-002', name: 'Ns. Dimas Suryo, S.Kep' }
      ],
      cases: []
    };

    // =========================================================================
    // KONSTANTA BARU: demo lama, fase obat, pelumpuh otot
    // =========================================================================
    const DEMO_CASE_RM = { 'case-1': '12-84-90', 'case-2': '14-09-22' };
    const DRUG_PHASES = { pre: 'Pre-op', induksi: 'Induksi', intra: 'Intra-op', post: 'Post-op' };
    // Pelumpuh otot (neuromuscular blocker): saat dicatat, timer anestesi otomatis berjalan
    const MUSCLE_RELAXANTS = ['rocuronium', 'vecuronium', 'atracurium', 'cisatracurium', 'pancuronium', 'mivacurium',
      'succinylcholine', 'suxamethonium', 'suksinilkolin', 'scoline', 'esmeron', 'norcuron', 'tracrium', 'nimbex'];
    function isMuscleRelaxant(name) {
      const n = String(name || '').toLowerCase();
      return MUSCLE_RELAXANTS.some(m => n.includes(m));
    }

    // =========================================================================
    // PENYIMPANAN TAHAN LAMA: localStorage + cermin IndexedDB (cadangan)
    // =========================================================================
    const AUDIT_KEY = 'intra_obs_audit_v1';
    const AUDIT_MAX = 20000;       // batas total di memori / IndexedDB
    const AUDIT_LS_TAIL = 1500;    // yang disalin ke localStorage (sisanya ada di IndexedDB)
    const IDB_NAME = 'intra_obs_db_v1';
    const IDB_STORE = 'kv';
    let lastLocalSaveAt = null;
    let idbTimer = null;
    let auditDirty = false;

    function idbOpen() {
      return new Promise((resolve, reject) => {
        if (!window.indexedDB) { reject(new Error('IDB_UNAVAILABLE')); return; }
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => { req.result.createObjectStore(IDB_STORE); };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    async function idbSet(key, value) {
      try {
        const db = await idbOpen();
        return await new Promise((resolve, reject) => {
          const tx = db.transaction(IDB_STORE, 'readwrite');
          tx.objectStore(IDB_STORE).put(value, key);
          tx.oncomplete = () => { db.close(); resolve(true); };
          tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
        });
      } catch (e) { return false; }
    }
    async function idbGet(key) {
      try {
        const db = await idbOpen();
        return await new Promise((resolve, reject) => {
          const req = db.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE).get(key);
          req.onsuccess = () => { db.close(); resolve(req.result); };
          req.onerror = () => { db.close(); reject(req.error); };
        });
      } catch (e) { return null; }
    }
    function scheduleIdbMirror() {
      clearTimeout(idbTimer);
      idbTimer = setTimeout(flushIdbMirror, 400);
    }
    function flushIdbMirror() {
      clearTimeout(idbTimer);
      try {
        idbSet('state', JSON.stringify(state));
        idbSet('audit', JSON.stringify(auditLog));
      } catch (e) {}
    }

    // Pulihkan dari cadangan IndexedDB bila localStorage kosong / lebih lama (mis. dibersihkan browser)
    async function restoreFromIdb() {
      try {
        const rawState = await idbGet('state');
        if (rawState) {
          const idbState = JSON.parse(rawState);
          if ((Number(idbState.savedAt) || 0) > (Number(state.savedAt) || 0)) {
            const keepTab = state.activeTab;
            state = normalizeState(idbState);
            if (!state.activeTab) state.activeTab = keepTab;
            auditShadow = buildAuditShadow(state);
            try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (e) {}
            refreshAllViews();
            showToast('Data lokal dipulihkan dari cadangan penyimpanan perangkat', 'warn');
          }
        }
        const rawAudit = await idbGet('audit');
        if (rawAudit) {
          const arr = JSON.parse(rawAudit);
          if (Array.isArray(arr)) {
            const have = new Set(auditLog.map(a => a.id));
            let added = false;
            arr.forEach(a => { if (a && a.id && !have.has(a.id)) { auditLog.push(a); added = true; } });
            if (added) {
              auditLog.sort((a, b) => (a.ts || 0) - (b.ts || 0));
              persistAuditLog();
              if (state.activeTab === 'log') renderActivityLog();
            }
          }
        }
      } catch (e) {}
    }

    async function requestPersistentStorage() {
      try {
        if (navigator.storage && navigator.storage.persist) await navigator.storage.persist();
      } catch (e) {}
    }

    // =========================================================================
    // JEJAK AUDIT AKTIVITAS — tersimpan lokal (append-only), terpisah dari data kasus
    // Dibuat otomatis dengan membandingkan kondisi kasus sebelum/sesudah setiap penyimpanan.
    // =========================================================================
    const AUDIT_COLLECTIONS = [
      ['vitals', 'Vital Sign'], ['drugs', 'Obat'], ['fluids', 'Cairan'], ['events', 'Kejadian'],
      ['handovers', 'Operan ID'], ['pacuHistory', 'Skor PACU'], ['askep', 'Asuhan Keperawatan']
    ];
    const AUDIT_FIELD_LABELS = {
      name: 'Nama', rm: 'No. RM', age: 'Umur', weight: 'BB', asa: 'ASA', allergy: 'Alergi', procedure: 'Tindakan',
      span: 'SpAn', surgeon: 'Operator', nurse: 'Perawat', nurseCode: 'Kode perawat',
      type: 'Jenis teknik', airway: 'Jalan napas', vent: 'Ventilasi', line: 'Akses', linesJson: 'Akses', pos: 'Posisi',
      punctureSite: 'Lokasi tusukan', needle: 'Jarum', regDrug: 'Obat & dosis regional', blockLevel: 'Level blok'
    };

    function loadAuditLog() {
      try {
        const a = JSON.parse(localStorage.getItem(AUDIT_KEY) || '[]');
        return Array.isArray(a) ? a : [];
      } catch (e) { return []; }
    }
    function persistAuditLog() {
      if (auditLog.length > AUDIT_MAX) auditLog = auditLog.slice(auditLog.length - AUDIT_MAX);
      try {
        localStorage.setItem(AUDIT_KEY, JSON.stringify(auditLog.slice(-AUDIT_LS_TAIL)));
      } catch (e) {
        try { localStorage.setItem(AUDIT_KEY, JSON.stringify(auditLog.slice(-300))); } catch (e2) {}
      }
      scheduleIdbMirror();
    }

    function auditSummary(k, r) {
      if (!r) return '';
      switch (k) {
        case 'vitals': return `TD ${r.sbp}/${r.dbp}, HR ${r.hr}, SpO₂ ${r.spo2}% (jam ${r.time})`;
        case 'drugs': return `${r.name} ${r.dose} ${r.unit}${r.route ? ', ' + r.route : ''}${r.phase ? ' • ' + (DRUG_PHASES[r.phase] || r.phase) : ''}${r.cat === 'antibiotik' ? ' • Antibiotik profilaksis' : ''} (jam ${r.time})`;
        case 'fluids': return `${r.dir} ${r.name} ${r.vol} mL (jam ${r.time})`;
        case 'events': return `${r.desc} (jam ${r.time})`;
        case 'handovers': return `${hoLabel(r)}: ${r.from} → ${r.to || '(menunggu penerima)'}`;
        case 'pacuHistory': return `${r.scaleName}: skor ${r.score}`;
        case 'askep': return `${r.dxCode || ''} ${r.dxLabel || ''}${r.evaluasi ? ' • evaluasi: ' + r.evaluasi : ''}`.trim();
        default: return String(r.id || '');
      }
    }

    function auditSnapCase(c) {
      const snap = {
        arrays: {},
        patient: JSON.stringify(c.patient || {}),
        technique: JSON.stringify(c.technique || {}),
        signIn: JSON.stringify(c.signIn || {}),
        timerOn: !!c.timerStartedAt,
        signed: !!c.signatureDataUrl
      };
      AUDIT_COLLECTIONS.forEach(([k]) => {
        const m = {};
        (c[k] || []).forEach(r => { m[r.id] = r.editedAt || ''; });
        snap.arrays[k] = m;
      });
      return snap;
    }
    function buildAuditShadow(st) {
      const m = {};
      (st.cases || []).forEach(c => { m[c.id] = auditSnapCase(c); });
      return m;
    }
    // Panggil setelah data berubah karena sinkronisasi (bukan aksi perawat) agar tidak tercatat dobel
    function refreshAuditShadow() { auditShadow = buildAuditShadow(state); }

    function auditChangedFields(a, b) {
      let pa = {}, pb = {};
      try { pa = JSON.parse(a); } catch (e) {}
      try { pb = JSON.parse(b); } catch (e) {}
      return [...new Set([...Object.keys(pa), ...Object.keys(pb)])]
        .filter(f => String(pa[f] ?? '') !== String(pb[f] ?? ''));
    }

    function auditAdd(e, c) {
      const nurse = getActiveNurseInfo();
      const rec = {
        id: makeId('au'),
        ts: Date.now(),
        date: todayLabel(),
        time: nowHHMMSS(),
        caseId: c ? c.id : '',
        rm: c ? String(c.patient.rm || '') : '',
        patient: c ? String(c.patient.name || '') : '',
        user: (typeof authSession !== 'undefined' && authSession) ? authSession.email : '',
        nurse: e.by || nurse.name,
        cat: e.cat,
        action: e.action,
        detail: e.detail,
        ref: e.ref || ''
      };
      if (e.coalesce) {
        // Perubahan beruntun pada kolom yang sama (mengetik) digabung jadi satu baris
        const last = auditLog[auditLog.length - 1];
        if (last && last.coalesce === e.coalesce && last.caseId === rec.caseId && rec.ts - last.ts < 90000) {
          last.fields = [...new Set([...(last.fields || []), ...(e.fields || [])])];
          last.detail = e.prefix + last.fields.join(', ');
          last.ts = rec.ts; last.time = rec.time;
          auditDirty = true;
          return;
        }
        rec.coalesce = e.coalesce;
        rec.fields = e.fields || [];
      }
      auditLog.push(rec);
      auditDirty = true;
    }

    // Catat aktivitas non-data (login, kunci, ekspor, dll.)
    function logAudit(cat, action, detail, c) {
      try {
        auditAdd({ cat, action, detail }, c === undefined ? (hasActiveCase() ? getActiveCase() : null) : c);
        persistAuditLog();
        if (state.activeTab === 'log' && typeof renderActivityLog === 'function') renderActivityLog();
      } catch (e) {}
    }

    function auditDiff() {
      const seen = new Set();
      state.cases.forEach(c => {
        seen.add(c.id);
        const prev = auditShadow[c.id];
        const cur = auditSnapCase(c);
        if (!prev) {
          auditShadow[c.id] = cur;
          auditAdd({ cat: 'pasien', action: 'tambah', detail: `Pasien baru dibuat: ${c.patient.name} (RM ${c.patient.rm})` }, c);
          return;
        }
        AUDIT_COLLECTIONS.forEach(([k, label]) => {
          const pm = prev.arrays[k] || {};
          const cm = cur.arrays[k] || {};
          (c[k] || []).forEach(r => {
            if (!(r.id in pm)) auditAdd({ cat: k, action: 'tambah', detail: `${label}: ${auditSummary(k, r)}`, ref: r.id, by: r.createdBy }, c);
            else if ((r.editedAt || '') !== pm[r.id]) auditAdd({ cat: k, action: 'ubah', detail: `${label} direvisi: ${auditSummary(k, r)}`, ref: r.id, by: r.editedBy }, c);
          });
          Object.keys(pm).forEach(id => {
            if (!(id in cm)) {
              const t = (c.tombstones || {})[id];
              auditAdd({ cat: k, action: 'hapus', detail: `${label} dihapus: ${t && t.item ? auditSummary(k, t.item) : id}`, ref: id, by: t && t.by }, c);
            }
          });
        });
        const lbl = f => AUDIT_FIELD_LABELS[f] || f;
        if (prev.patient !== cur.patient) {
          const f = auditChangedFields(prev.patient, cur.patient).map(lbl);
          if (f.length) auditAdd({ cat: 'pasien', action: 'ubah', coalesce: 'patient', prefix: 'Data pasien diubah: ', fields: f, detail: 'Data pasien diubah: ' + f.join(', ') }, c);
        }
        if (prev.technique !== cur.technique) {
          const f = [...new Set(auditChangedFields(prev.technique, cur.technique).map(lbl))];
          if (f.length) auditAdd({ cat: 'teknik', action: 'ubah', coalesce: 'technique', prefix: 'Teknik anestesi diubah: ', fields: f, detail: 'Teknik anestesi diubah: ' + f.join(', ') }, c);
        }
        if (prev.signIn !== cur.signIn) {
          let ps = {}, cs = {};
          try { ps = JSON.parse(prev.signIn); cs = JSON.parse(cur.signIn); } catch (e) {}
          auditChangedFields(prev.signIn, cur.signIn).forEach(f => {
            auditAdd({ cat: 'signin', action: 'ubah', detail: `Sign-In "${f}": ${cs[f] ? 'dicentang' : 'tidak dicentang'}` }, c);
          });
        }
        if (!prev.timerOn && cur.timerOn) auditAdd({ cat: 'timer', action: 'ubah', detail: 'Timer anestesi dimulai / dilanjutkan' }, c);
        if (prev.timerOn && !cur.timerOn) auditAdd({ cat: 'timer', action: 'ubah', detail: 'Timer anestesi dijeda' }, c);
        if (!prev.signed && cur.signed) auditAdd({ cat: 'laporan', action: 'ubah', detail: 'Laporan disahkan dengan tanda tangan' }, c);
        auditShadow[c.id] = cur;
      });
      Object.keys(auditShadow).forEach(id => {
        if (!seen.has(id)) { delete auditShadow[id]; auditAdd({ cat: 'pasien', action: 'hapus', detail: `Kasus dihapus dari perangkat (${id})` }, null); }
      });
      if (auditDirty) { auditDirty = false; persistAuditLog(); }
    }

    // =========================================================================
    // KASUS KOSONG: tidak ada pasien aktif sampai perawat memilih / membuat pasien
    // =========================================================================
    function makeEmptyCase() {
      return normalizeCase({
        id: 'case-empty', date: '',
        patient: { name: '', rm: '', age: '', weight: '', asa: 'ASA I', allergy: '', procedure: '', diagnosis: '', history: '', span: '', surgeon: '', nurse: '', nurseCode: '' },
        signIn: {},
        technique: { type: 'GA - ETT (General Anesthesia)', airway: '', vent: '', line: '', linesJson: '', pos: '' },
        vitals: [], drugs: [], fluids: [], events: [], handovers: [], askep: [], pacuHistory: []
      });
    }
    function hasActiveCase() {
      return state.cases.some(c => c.id === state.activeCaseId);
    }
    function requireActiveCase() {
      if (hasActiveCase()) return true;
      showToast('Belum ada pasien aktif. Buat atau pilih pasien dulu.', 'warn');
      return false;
    }

    let state = loadState();
    let fbConfig = loadFirebaseConfig();
    let lockCfg = loadLockConfig();
    let auditLog = loadAuditLog();
    let auditShadow = buildAuditShadow(state);
    let appLocked = false;
    let authVerified = false;       // true hanya setelah login baru / sesi tersimpan terverifikasi
    let activeCameraOwner = null;   // 'modal' | 'home-new' | 'home-receive'
    let idleLockTimer = null;
    let hiddenSinceTs = null;
    let pendingRecoveryUnlock = false;
    let currentLogFilter = 'all';
    let sidebarCollapsed = false;
    let activeCameraStream = null;
    let barcodeScanRaf = null;
    let syncInProgress = false;

    function normalizeCase(c) {
      c.patient = c.patient && typeof c.patient === 'object' ? c.patient : {};
      ['vitals', 'drugs', 'fluids', 'events', 'handovers', 'pacuHistory', 'askep'].forEach(k => {
        c[k] = toArray(c[k]).filter(x => x && isSafeId(x.id));
      });
      c.signIn = c.signIn && typeof c.signIn === 'object' ? c.signIn : {};
      c.technique = c.technique && typeof c.technique === 'object' ? c.technique : {};
      c.sbar = c.sbar && typeof c.sbar === 'object' ? c.sbar : { s: '', b: '', a: '', r: '' };
      c.tombstones = c.tombstones && typeof c.tombstones === 'object' ? c.tombstones : {};
      c.timerSeconds = Number(c.timerSeconds) || 0;
      // Timer berbasis cap waktu: tetap akurat walau tab di latar belakang / layar terkunci
      if (c.timerRunning && !c.timerStartedAt) c.timerStartedAt = Date.now();
      if (!c.timerRunning) c.timerStartedAt = null;
      c.timerRunning = !!c.timerStartedAt;
      c.metaUpdatedAt = Number(c.metaUpdatedAt) || 0;
      c.metaUpdatedBy = typeof c.metaUpdatedBy === 'string' ? c.metaUpdatedBy.slice(0, 40) : '';
      c.metaSyncedAt = c.metaSyncedAt === undefined ? c.metaUpdatedAt : (Number(c.metaSyncedAt) || 0);
      c.conflicts = toArray(c.conflicts).filter(x => x && isSafeId(x.id)).slice(-200);
      c.lastVitalTimestamp = Number(c.lastVitalTimestamp) || Date.now();
      return c;
    }

    function normalizeState(s) {
      s.masterStaff = toArray(s.masterStaff).map((st, idx) => {
        const out = {
          code: st.code || (st.role === 'span' ? `SPAN-00${idx + 1}` : `ANEST-00${idx + 1}`),
          ...st
        };
        if (!isSafeId(out.id)) out.id = makeId('st');
        return out;
      });
      // Data demo bawaan versi lama (Tn. Budi Santoso / Ny. Siti Aminah) dibuang otomatis
      s.cases = toArray(s.cases)
        .filter(c => c && isSafeId(c.id))
        .filter(c => !(DEMO_CASE_RM[c.id] && c.patient && c.patient.rm === DEMO_CASE_RM[c.id]))
        .map(normalizeCase);
      // Tanpa kasus aktif = halaman awal kosong (tidak ada pasien yang otomatis terbuka)
      if (!s.cases.some(c => c.id === s.activeCaseId)) s.activeCaseId = null;
      return s;
    }

    function loadState() {
      let raw = null;
      try {
        raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return normalizeState(JSON.parse(JSON.stringify(DEFAULT_STATE)));
        return normalizeState(JSON.parse(raw));
      } catch (e) {
        // Data rusak: simpan salinan mentah agar bisa dipulihkan, jangan hilang diam-diam
        try { if (raw) localStorage.setItem(STORAGE_KEY + '_corrupt_' + Date.now(), raw); } catch (e2) {}
        return normalizeState(JSON.parse(JSON.stringify(DEFAULT_STATE)));
      }
    }

    function loadFirebaseConfig() {
      try {
        const raw = localStorage.getItem(FB_CONFIG_KEY);
        const merged = raw ? { ...DEFAULT_FIREBASE_CFG, ...JSON.parse(raw) } : { ...DEFAULT_FIREBASE_CFG };
        // Nilai kosong hasil simpanan lama tidak boleh menimpa bawaan proyek
        ['databaseURL', 'apiKey', 'projectId'].forEach(k => { if (!merged[k]) merged[k] = DEFAULT_FIREBASE_CFG[k]; });
        return merged;
      } catch (e) {
        return { ...DEFAULT_FIREBASE_CFG };
      }
    }

    function saveFirebaseConfig() {
      localStorage.setItem(FB_CONFIG_KEY, JSON.stringify(fbConfig));
      updateSyncStatusUI();
    }

    // =========================================================================
    // KUNCI APLIKASI (PIN) — mencegah data pasien terlihat saat device ditinggal
    // Catatan: ini pencegah "walk-up viewing" di device bersama, BUKAN enkripsi
    // penuh. PIN & kode pemulihan disimpan sebagai hash SHA-256 (bukan plaintext).
    // =========================================================================
    function loadLockConfig() {
      try {
        const raw = localStorage.getItem(LOCK_CONFIG_KEY);
        return raw ? { ...DEFAULT_LOCK_CFG, ...JSON.parse(raw) } : { ...DEFAULT_LOCK_CFG };
      } catch (e) {
        return { ...DEFAULT_LOCK_CFG };
      }
    }

    function saveLockConfig() {
      localStorage.setItem(LOCK_CONFIG_KEY, JSON.stringify(lockCfg));
      updateLockStatusUI();
    }

    async function sha256Hex(text) {
      if (!(window.crypto && window.crypto.subtle)) {
        throw new Error('WebCrypto tidak tersedia (butuh HTTPS atau localhost)');
      }
      const data = new TextEncoder().encode('intra-obs-pacu-salt-v1:' + String(text));
      const digest = await crypto.subtle.digest('SHA-256', data);
      return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
    }

    function genRecoveryCode() {
      const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // tanpa 0/O/1/I agar tidak rancu saat ditulis tangan
      const arr = new Uint32Array(8);
      if (window.crypto && window.crypto.getRandomValues) crypto.getRandomValues(arr);
      else for (let i = 0; i < 8; i++) arr[i] = Math.floor(Math.random() * 4294967295);
      let out = '';
      for (let i = 0; i < 8; i++) out += chars[arr[i] % chars.length];
      return out;
    }

    function updateLockStatusUI() {
      const el = document.getElementById('master-lock-status');
      if (!el) return;
      el.textContent = (lockCfg.enabled && lockCfg.pinHash)
        ? `Aktif • otomatis kunci setelah ${lockCfg.idleMinutes} menit tanpa aktivitas`
        : 'Nonaktif';
    }

    function clearIdleLockTimer() {
      if (idleLockTimer) { clearTimeout(idleLockTimer); idleLockTimer = null; }
    }

    function resetIdleLockTimer() {
      clearIdleLockTimer();
      if (!authVerified || !lockCfg.enabled || !lockCfg.pinHash || appLocked) return;
      const ms = Math.max(1, Number(lockCfg.idleMinutes) || 5) * 60000;
      idleLockTimer = setTimeout(() => lockAppNow(), ms);
    }

    // Kunci PIN hanya berlaku untuk sesi yang sudah terverifikasi. Saat belum login / verifikasi
    // belum selesai, overlay tidak boleh muncul (hindari menumpuk di atas layar login).
    function resetLockForLoggedOut() {
      authVerified = false;
      appLocked = false;
      clearIdleLockTimer();
      const ov = document.getElementById('app-lock-overlay');
      if (ov) ov.classList.add('hidden');
      const pi = document.getElementById('lock-pin-input');
      if (pi) pi.value = '';
    }

    function lockAppNow() {
      if (!authVerified) return;
      if (!lockCfg.enabled || !lockCfg.pinHash) {
        showToast('Kunci PIN belum diaktifkan — atur dulu di Pengaturan (Laporan & Master).', 'warn');
        return;
      }
      appLocked = true;
      logAudit('akun', 'sistem', 'Aplikasi dikunci');
      clearIdleLockTimer();
      closeModal();
      closeDrawer();
      const overlay = document.getElementById('app-lock-overlay');
      overlay.classList.remove('hidden');
      document.getElementById('lock-recovery-form').classList.add('hidden');
      document.getElementById('lock-pin-form').classList.remove('hidden');
      document.getElementById('lock-mode-toggle').textContent = 'Lupa PIN? Gunakan kode pemulihan';
      document.getElementById('lock-pin-form').reset();
      document.getElementById('lock-pin-error').textContent = '';
      document.getElementById('lock-recovery-error').textContent = '';
      setTimeout(() => document.getElementById('lock-pin-input')?.focus(), 50);
    }

    function hideLockOverlay() {
      appLocked = false;
      document.getElementById('app-lock-overlay').classList.add('hidden');
      resetIdleLockTimer();
    }

    function toggleRecoveryMode() {
      const pinForm = document.getElementById('lock-pin-form');
      const recForm = document.getElementById('lock-recovery-form');
      const toggleBtn = document.getElementById('lock-mode-toggle');
      const showingRecoveryNext = recForm.classList.contains('hidden');
      pinForm.classList.toggle('hidden', showingRecoveryNext);
      recForm.classList.toggle('hidden', !showingRecoveryNext);
      toggleBtn.textContent = showingRecoveryNext ? 'Kembali ke input PIN' : 'Lupa PIN? Gunakan kode pemulihan';
      document.getElementById('lock-pin-error').textContent = '';
      document.getElementById('lock-recovery-error').textContent = '';
    }

    async function attemptUnlock(e) {
      e.preventDefault();
      const input = document.getElementById('lock-pin-input');
      const errEl = document.getElementById('lock-pin-error');
      const val = input.value.trim();
      if (!val) return;
      const hash = await sha256Hex(val);
      if (hash === lockCfg.pinHash) {
        errEl.textContent = '';
        hideLockOverlay();
        logAudit('akun', 'sistem', 'Aplikasi dibuka dengan PIN');
      } else {
        logAudit('akun', 'sistem', 'Percobaan PIN salah');
        errEl.textContent = 'PIN salah, coba lagi.';
        input.value = '';
        input.focus();
      }
    }

    async function attemptRecoveryUnlock(e) {
      e.preventDefault();
      const input = document.getElementById('lock-recovery-input');
      const errEl = document.getElementById('lock-recovery-error');
      const val = input.value.trim().toUpperCase();
      if (!val) return;
      const hash = await sha256Hex(val);
      if (lockCfg.recoveryHash && hash === lockCfg.recoveryHash) {
        errEl.textContent = '';
        hideLockOverlay();
        logAudit('akun', 'sistem', 'Aplikasi dibuka dengan kode pemulihan');
        showToast('Masuk dengan kode pemulihan — segera atur PIN baru.', 'warn');
        setTimeout(() => openLockSettingsModal(), 300);
      } else {
        errEl.textContent = 'Kode pemulihan salah.';
        input.focus();
      }
    }

    function openLockSettingsModal() {
      const isOn = !!(lockCfg.enabled && lockCfg.pinHash);
      openModal('Kunci Aplikasi (PIN)', `
        <form onsubmit="submitLockSettingsForm(event)" class="space-y-3">
          <div class="p-2.5 rounded-xl border text-[11px] ${isOn ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200' : 'bg-slate-50 dark:bg-ok-elevated border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'}">
            Status: <strong>${isOn ? 'Aktif' : 'Nonaktif'}</strong>${isOn ? ` • otomatis kunci setelah ${esc(lockCfg.idleMinutes)} menit tanpa aktivitas` : ''}<br/>
            PIN ini mencegah orang lain melihat data pasien di device, bukan enkripsi penuh — tetap jaga keamanan fisik device dan Firebase Rules secara terpisah.
          </div>

          ${isOn ? `
          <div>
            <label class="block text-[11px] font-bold mb-1">PIN Saat Ini (wajib untuk menyimpan perubahan apa pun)</label>
            <input type="password" inputmode="numeric" id="lock-current-pin" maxlength="6" placeholder="••••••" required autofocus class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-300 dark:border-slate-700 text-sm font-mono tracking-widest text-center">
          </div>` : ''}

          <div class="grid grid-cols-2 gap-2">
            <div>
              <label class="block text-[11px] font-bold mb-1">${isOn ? 'PIN Baru (kosongkan jika tetap)' : 'PIN Baru (4-6 digit)'}</label>
              <input type="password" inputmode="numeric" id="lock-new-pin" maxlength="6" placeholder="••••••" ${isOn ? '' : 'required autofocus'} class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-300 dark:border-slate-700 text-sm font-mono tracking-widest text-center">
            </div>
            <div>
              <label class="block text-[11px] font-bold mb-1">Konfirmasi PIN Baru</label>
              <input type="password" inputmode="numeric" id="lock-new-pin-confirm" maxlength="6" placeholder="••••••" class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-300 dark:border-slate-700 text-sm font-mono tracking-widest text-center">
            </div>
          </div>

          <div>
            <label class="block text-[11px] font-bold mb-1">Kunci Otomatis Setelah Tidak Ada Aktivitas</label>
            <select id="lock-idle-minutes" class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-300 dark:border-slate-700 text-xs font-semibold">
              ${[2, 3, 5, 10, 15, 30].map(m => `<option value="${m}" ${Number(lockCfg.idleMinutes) === m ? 'selected' : ''}>${m} menit</option>`).join('')}
            </select>
          </div>

          <div id="lock-settings-error" class="text-rose-600 dark:text-rose-400 text-[11px] font-semibold min-h-[14px]"></div>

          <div class="flex flex-wrap gap-2 pt-1">
            ${isOn ? `
            <button type="button" onclick="handleDisableLock()" class="px-3 py-2 rounded-xl border border-rose-300 dark:border-rose-800 text-rose-600 dark:text-rose-400 text-xs font-bold">Nonaktifkan</button>
            <button type="button" onclick="handleRegenerateRecovery()" class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 text-xs font-bold">Kode Pemulihan Baru</button>` : ''}
            <button type="submit" class="flex-1 py-2 rounded-xl bg-slate-900 dark:bg-teal-600 text-white text-xs font-bold">${isOn ? 'Simpan Perubahan' : 'Aktifkan Kunci Aplikasi'}</button>
          </div>
        </form>
      `);
    }

    async function verifyCurrentPinFromModal() {
      const errEl = document.getElementById('lock-settings-error');
      const currentPin = (document.getElementById('lock-current-pin')?.value || '').trim();
      const currentHash = await sha256Hex(currentPin);
      if (currentHash !== lockCfg.pinHash) {
        if (errEl) errEl.textContent = 'PIN saat ini salah.';
        return false;
      }
      return true;
    }

    async function submitLockSettingsForm(e) {
      e.preventDefault();
      const errEl = document.getElementById('lock-settings-error');
      errEl.textContent = '';
      const isOn = !!(lockCfg.enabled && lockCfg.pinHash);

      if (isOn && !(await verifyCurrentPinFromModal())) return;

      const idleMinutes = parseInt(document.getElementById('lock-idle-minutes').value, 10) || 5;
      const newPin = document.getElementById('lock-new-pin').value.trim();
      const newPinConfirm = document.getElementById('lock-new-pin-confirm').value.trim();

      if (!isOn && !newPin) { errEl.textContent = 'PIN baru wajib diisi.'; return; }
      if (newPin && !/^\d{4,6}$/.test(newPin)) { errEl.textContent = 'PIN harus 4-6 digit angka.'; return; }
      if (newPin && newPin !== newPinConfirm) { errEl.textContent = 'Konfirmasi PIN baru tidak sama.'; return; }

      if (newPin) lockCfg.pinHash = await sha256Hex(newPin);

      let newRecoveryCode = null;
      if (!lockCfg.recoveryHash) {
        newRecoveryCode = genRecoveryCode();
        lockCfg.recoveryHash = await sha256Hex(newRecoveryCode);
      }

      lockCfg.enabled = true;
      lockCfg.idleMinutes = idleMinutes;
      saveLockConfig();
      resetIdleLockTimer();

      if (newRecoveryCode) {
        showRecoveryCodeOnce(newRecoveryCode);
      } else {
        closeModal();
        showToast('Pengaturan kunci aplikasi disimpan.');
      }
    }

    async function handleDisableLock() {
      if (!(await verifyCurrentPinFromModal())) return;
      lockCfg = { ...DEFAULT_LOCK_CFG };
      saveLockConfig();
      clearIdleLockTimer();
      closeModal();
      showToast('Kunci aplikasi dinonaktifkan.', 'warn');
    }

    async function handleRegenerateRecovery() {
      if (!(await verifyCurrentPinFromModal())) return;
      const code = genRecoveryCode();
      lockCfg.recoveryHash = await sha256Hex(code);
      saveLockConfig();
      showRecoveryCodeOnce(code);
    }

    function showRecoveryCodeOnce(code) {
      openModal('Simpan Kode Pemulihan Ini', `
        <div class="space-y-3">
          <div class="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-[11px] text-amber-900 dark:text-amber-200">
            Kode ini hanya ditampilkan <strong>satu kali</strong>. Catat & simpan di tempat aman (mis. buku serah terima OK) untuk membuka aplikasi jika PIN lupa.
          </div>
          <div class="text-center py-3 rounded-xl bg-slate-900 text-white font-mono text-2xl font-extrabold tracking-[0.3em]">${esc(code)}</div>
          <button onclick="closeModal(); showToast('Pengaturan kunci aplikasi disimpan.');" class="w-full py-2.5 rounded-xl bg-teal-600 text-white text-xs font-extrabold">Sudah Saya Catat</button>
        </div>
      `);
    }

    function persistState() {
      state.savedAt = Date.now();
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        lastLocalSaveAt = Date.now();
        scheduleIdbMirror();
        return true;
      } catch (e) {
        scheduleIdbMirror(); // tetap tersimpan di IndexedDB bila localStorage penuh
        if (!persistWarned) {
          persistWarned = true;
          showToast('Penyimpanan lokal penuh/gagal — segera ekspor CSV!', 'error');
        }
        return false;
      }
    }

    function saveState(triggerSync = true) {
      try { auditDiff(); } catch (e) {}
      persistState();
      if (triggerSync && state.activeCaseId && fbConfig.enabled && fbConfig.databaseURL) {
        scheduleSync();
      }
    }

    function getActiveCase() {
      return state.cases.find(c => c.id === state.activeCaseId) || makeEmptyCase();
    }

    function getLoggedInNurseInfo() {
      if (typeof authSession !== 'undefined' && authSession && typeof getCurrentNurseIdentity === 'function') {
        const id = getCurrentNurseIdentity();
        return {
          name: id.name || 'Perawat Anestesi',
          code: id.code || 'ANEST-001'
        };
      }
      const fallback = (state.masterStaff || []).find(s => s.role === 'nurse') || { name: 'Perawat Anestesi', code: 'ANEST-001' };
      return { name: fallback.name, code: fallback.code };
    }

    function getActiveNurseInfo() {
      const c = getActiveCase();
      const loggedIn = getLoggedInNurseInfo();
      const staff = state.masterStaff.find(s => s.role === 'nurse' && (s.code === c.patient.nurseCode || s.name === c.patient.nurse));
      return {
        name: staff ? staff.name : (c.patient.nurse || loggedIn.name),
        code: staff ? staff.code : (c.patient.nurseCode || loggedIn.code)
      };
    }

    function parseNum(val) {
      if (val === null || val === undefined) return NaN;
      return parseFloat(String(val).replace(',', '.').trim());
    }

    function calcMAP(sbp, dbp) {
      const s = parseNum(sbp), d = parseNum(dbp);
      if (isNaN(s) || isNaN(d)) return '-';
      return Math.round((s + 2 * d) / 3);
    }

    function nowHHMM() {
      const d = new Date();
      return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    }

    function nowHHMMSS() {
      const d = new Date();
      return [
        String(d.getHours()).padStart(2, '0'),
        String(d.getMinutes()).padStart(2, '0'),
        String(d.getSeconds()).padStart(2, '0')
      ].join(':');
    }

    function makeAuditMeta() {
      const nurse = getActiveNurseInfo();
      return {
        createdBy: nurse.name,
        inputAt: nowHHMMSS()
      };
    }

    function showToast(msg, type = 'success') {
      const container = document.getElementById('toast-container');
      const el = document.createElement('div');
      const colors = type === 'error'
        ? 'bg-rose-600 text-white'
        : (type === 'warn' ? 'bg-amber-600 text-white' : 'bg-slate-900 dark:bg-teal-600 text-white');
      el.className = `${colors} px-3.5 py-2.5 rounded-xl shadow-lg text-xs font-bold flex items-center justify-between gap-2 transition-all transform translate-y-0 opacity-100`;
      const span = document.createElement('span');
      span.textContent = msg;
      el.appendChild(span);
      container.appendChild(el);
      setTimeout(() => {
        el.style.opacity = '0';
        setTimeout(() => el.remove(), 250);
      }, 2600);
    }

    // =========================================================================
    // FIREBASE REALTIME DATABASE SYNC (units/{KodeUnit}/cases/{caseId})
    // =========================================================================
    const SYNC_ARRAYS = ['vitals', 'drugs', 'fluids', 'events', 'handovers', 'pacuHistory', 'askep'];

    // Gabungkan per id. Entri yang sudah dihapus (tombstone) tidak dihidupkan kembali.
    // Bila id sama di dua sisi, yang updatedAt-nya lebih baru menang (seri: lokal).
    function mergeArrayById(localArr = [], remoteArr = [], tomb = {}) {
      const map = new Map();
      toArray(remoteArr).forEach(item => {
        if (item && isSafeId(item.id) && !tomb[item.id]) map.set(item.id, item);
      });
      toArray(localArr).forEach(item => {
        if (!item || !isSafeId(item.id) || tomb[item.id]) return;
        const r = map.get(item.id);
        if (!r || (item.updatedAt || 0) >= (r.updatedAt || 0)) map.set(item.id, item);
      });
      return Array.from(map.values());
    }

    function sanitizeTombstone(t) {
      if (!t || typeof t !== 'object') return null;
      return {
        type: String(t.type || ''),
        by: String(t.by || ''),
        at: String(t.at || ''),
        ts: Number(t.ts) || 0,
        item: t.item && typeof t.item === 'object' ? t.item : null
      };
    }

    function mergeRemoteCase(c, remote) {
      c.tombstones = c.tombstones || {};
      const remoteTomb = remote.tombstones && typeof remote.tombstones === 'object' ? remote.tombstones : {};
      Object.keys(remoteTomb).forEach(id => {
        if (!isSafeId(id) || c.tombstones[id]) return;
        const t = sanitizeTombstone(remoteTomb[id]);
        if (t) c.tombstones[id] = t;
      });

      SYNC_ARRAYS.forEach(k => {
        c[k] = mergeArrayById(c[k], remote[k], c.tombstones);
        if (k === 'pacuHistory') c[k].sort((a, b) => cmpRec(b, a)); // terbaru di indeks 0
        else c[k].sort(cmpRec);
      });

      // Konflik: kedua sisi mengubah meta sejak sinkron terakhir. Nilai yang kalah DISIMPAN di c.conflicts (tidak hilang).
      detectMetaConflicts(c, remote);

      // Bagian "meta" (pasien, checklist, teknik, SBAR, timer, TTD): versi yang lebih baru menang
      if ((Number(remote.metaUpdatedAt) || 0) > (c.metaUpdatedAt || 0)) {
        ['patient', 'technique'].forEach(k => {
          if (remote[k] && typeof remote[k] === 'object') {
            const next = { ...c[k] };
            Object.keys(remote[k]).forEach(f => { next[f] = String(remote[k][f] ?? ''); });
            c[k] = next;
          }
        });
        if (remote.signIn && typeof remote.signIn === 'object') {
          const next = { ...c.signIn };
          Object.keys(remote.signIn).forEach(f => { next[f] = !!remote.signIn[f]; });
          c.signIn = next;
        }
        if (remote.sbar && typeof remote.sbar === 'object') {
          const next = { ...c.sbar };
          ['s', 'b', 'a', 'r'].forEach(f => { if (remote.sbar[f] !== undefined) next[f] = String(remote.sbar[f] ?? ''); });
          c.sbar = next;
        }
        if (typeof remote.timerSeconds === 'number') {
          c.timerSeconds = remote.timerSeconds;
          c.timerStartedAt = typeof remote.timerStartedAt === 'number' ? remote.timerStartedAt : null;
          c.timerRunning = !!c.timerStartedAt;
        }
        if (typeof remote.signatureDataUrl === 'string' && /^data:image\/(png|svg\+xml)/.test(remote.signatureDataUrl)) {
          c.signatureDataUrl = remote.signatureDataUrl;
          c.signatureMeta = remote.signatureMeta && typeof remote.signatureMeta === 'object' ? remote.signatureMeta : null;
        }
        c.metaUpdatedAt = Number(remote.metaUpdatedAt) || 0;
        c.metaUpdatedBy = typeof remote.metaUpdatedBy === 'string' ? remote.metaUpdatedBy.slice(0, 40) : '';
        c.metaSyncedAt = c.metaUpdatedAt;
      }
    }

    const META_GROUPS = ['patient', 'technique', 'signIn', 'sbar'];
    function detectMetaConflicts(c, remote) {
      const rTs = Number(remote.metaUpdatedAt) || 0, lTs = c.metaUpdatedAt || 0, synced = c.metaSyncedAt || 0;
      if (!(lTs > synced && rTs > synced)) return 0;           // salah satu sisi tidak berubah sejak sinkron terakhir
      const rDev = typeof remote.metaUpdatedBy === 'string' ? remote.metaUpdatedBy.slice(0, 40) : '';
      if (rDev && rDev === getDeviceId()) return 0;            // perubahan berasal dari perangkat ini
      c.conflicts = toArray(c.conflicts);
      let n = 0;
      META_GROUPS.forEach(g => {
        const L = c[g] || {}, R = remote[g];
        if (!R || typeof R !== 'object') return;
        Object.keys(R).forEach(f => {
          const lv = String(L[f] ?? ''), rv = String(R[f] ?? '');
          if (lv === rv) return;
          if (c.conflicts.some(x => !x.resolved && x.group === g && x.field === f && x.localValue === lv && x.remoteValue === rv)) return;
          c.conflicts.push({ id: makeId('cf'), detectedAt: Date.now(), group: g, field: f, localValue: lv, remoteValue: rv,
            localUpdatedAt: lTs, remoteUpdatedAt: rTs, remoteDevice: rDev || 'tidak diketahui',
            winner: rTs > lTs ? 'remote' : 'local', resolved: false });
          n++;
        });
      });
      if (c.conflicts.length > 200) c.conflicts = c.conflicts.slice(-200);
      if (n) { logAudit('sistem', 'ubah', `${n} konflik data terdeteksi saat sinkronisasi (nilai yang kalah disimpan untuk ditinjau)`, c); }
      return n;
    }

    function buildSanitizedCasePayload(c) {
      // deviceLabel tidak pernah dikirim ke cloud
      const strip = ({ deviceLabel, ...rest }) => rest;
      const mapArr = arr => (arr || []).map(strip);
      return {
        id: c.id,
        date: c.date,
        timerSeconds: c.timerSeconds || 0,
        timerRunning: !!c.timerStartedAt,
        timerStartedAt: c.timerStartedAt || null,
        patient: { ...c.patient },
        signIn: { ...c.signIn },
        technique: { ...c.technique },
        vitals: mapArr(c.vitals),
        drugs: mapArr(c.drugs),
        fluids: mapArr(c.fluids),
        events: mapArr(c.events),
        handovers: mapArr(c.handovers),
        askep: mapArr(c.askep),
        sbar: { ...c.sbar },
        pacuHistory: mapArr(c.pacuHistory),
        tombstones: c.tombstones || {},
        signatureDataUrl: c.signatureDataUrl || null,
        signatureMeta: c.signatureMeta || null,
        metaUpdatedAt: c.metaUpdatedAt || 0,
        metaUpdatedBy: c.metaUpdatedBy || '',
        updatedAt: nowHHMMSS()
      };
    }

    // Autentikasi Realtime DB memakai token akun (email + password) dari halaman login.
    // Token diperbarui lewat refresh token; tidak ada lagi login anonim diam-diam.
    async function firebaseSignIn(key) {
      if (!authSession || !fbAuth || !fbAuth.refreshToken) throw new Error('AUTH_NO_SESSION');
      try {
        await refreshFbToken();
      } catch (e) {
        if (e.fatal) doLogout('Sesi berakhir. Silakan masuk lagi.');
        throw e;
      }
    }

    async function getFirebaseAuthQuery() {
      const key = (fbConfig.apiKey || '').trim();
      if (!key) return '';
      if (!/^AIza/.test(key)) return `?auth=${encodeURIComponent(key)}`;
      if (!fbAuth || Date.now() > fbAuth.expiresAt - 60000) await firebaseSignIn(key);
      return `?auth=${encodeURIComponent(fbAuth.idToken)}`;
    }

    function scheduleSync() {
      clearTimeout(syncTimer);
      syncTimer = setTimeout(() => syncActiveCaseToFirebase(false), 700);
    }

    async function syncActiveCaseToFirebase(manual = false, opts = {}) {
      if (!authVerified) return; // jangan memakai token tersimpan sebelum sesi terverifikasi
      if (!hasActiveCase()) { updateSyncStatusUI(); return; } // halaman awal kosong: tidak ada yang disinkronkan
      if (!fbConfig.enabled || !fbConfig.databaseURL) {
        updateSyncStatusUI('local');
        return;
      }
      if (!/^https:\/\//i.test(fbConfig.databaseURL)) {
        updateSyncStatusUI('error');
        if (manual) showToast('Database URL harus diawali https://', 'error');
        return;
      }
      if (!navigator.onLine) {
        updateSyncStatusUI('offline');
        if (manual) showToast('Offline: data antre di localStorage', 'warn');
        return;
      }
      if (syncInProgress) { syncQueued = true; return; } // jangan buang perubahan: ulangi setelah selesai

      syncInProgress = true;
      updateSyncStatusUI('syncing');
      const c = getActiveCase();
      const snapshot = () => JSON.stringify([
        c.vitals, c.drugs, c.fluids, c.events, c.handovers, c.pacuHistory, c.askep, c.tombstones,
        c.patient, c.technique, c.signIn, c.sbar, c.timerSeconds, c.timerStartedAt,
        c.metaUpdatedAt, c.signatureDataUrl ? c.signatureDataUrl.length : 0
      ]);
      const before = snapshot();
      let failMsg = 'Gagal sinkron Firebase, tersimpan lokal';

      try {
        const baseUrl = fbConfig.databaseURL.replace(/\/+$/, '');
        const unit = encodeURIComponent((fbConfig.unitCode || 'OK-01').trim());
        const casePath = `${baseUrl}/units/${unit}/cases/${encodeURIComponent(c.id)}.json`;
        const authQuery = await getFirebaseAuthQuery();

        // 1. Tarik data remote lalu gabungkan per entri
        const getRes = await fetch(casePath + authQuery);
        if (getRes.status === 401 || getRes.status === 403) {
          failMsg = 'Ditolak Firebase (401/403): cek API key, Authentication Anonymous, dan Rules';
          throw new Error('HTTP ' + getRes.status);
        }
        if (!getRes.ok) throw new Error(`HTTP ${getRes.status}`);
        const remote = await getRes.json();
        if (remote && typeof remote === 'object') { mergeRemoteCase(c, remote); refreshAuditShadow(); }

        // 2. Kirim hasil gabungan
        const metaAtPush = c.metaUpdatedAt || 0;
        const putRes = await fetch(casePath + authQuery, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(buildSanitizedCasePayload(c))
        });
        if (!putRes.ok) throw new Error(`HTTP ${putRes.status}`);
        c.metaSyncedAt = Math.max(c.metaSyncedAt || 0, metaAtPush);
        c.lastSyncAt = Date.now();

        const changed = snapshot() !== before;
        persistState();
        updateIntegrityButton();
        updateSyncStatusUI('synced');
        if (manual) showToast(`Tersinkron ke units/${fbConfig.unitCode}/cases/${c.id}`);
        if (manual || (changed && opts.refresh && !isTypingNow())) refreshAllViews();
      } catch (err) {
        updateSyncStatusUI('error');
        if (manual) showToast(failMsg, 'error');
      } finally {
        syncInProgress = false;
        if (syncQueued) { syncQueued = false; scheduleSync(); }
      }
    }

    function updateSyncStatusUI(statusOverride) {
      const unitCode = (fbConfig.unitCode || 'OK-01').trim();
      const status = statusOverride || (!fbConfig.enabled || !fbConfig.databaseURL ? 'local' : (navigator.onLine ? 'synced' : 'offline'));

      const unitBadges = [document.getElementById('sidebar-unit-badge'), document.getElementById('drawer-unit-code'), document.getElementById('pr-unit-code')];
      unitBadges.forEach(el => { if (el) el.textContent = unitCode; });

      const sDot = document.getElementById('sidebar-sync-dot');
      const bDot = document.getElementById('bar-sync-dot');
      const bText = document.getElementById('bar-sync-text');
      const mStatus = document.getElementById('master-fb-status');

      const map = {
        local: { dot: 'bg-slate-400', label: `Lokal (${unitCode})`, desc: `Mode Lokal • Unit ${unitCode}` },
        syncing: { dot: 'bg-sky-500 animate-ping', label: 'Syncing...', desc: `Menyinkronkan units/${unitCode}...` },
        synced: { dot: 'bg-emerald-500', label: `Cloud (${unitCode})`, desc: `Aktif • units/${unitCode}/cases/${getActiveCase().id}` },
        offline: { dot: 'bg-amber-500', label: `Offline (${unitCode})`, desc: `Offline-First • Antre lokal (${unitCode})` },
        error: { dot: 'bg-rose-500', label: `Retry (${unitCode})`, desc: `Gangguan koneksi Firebase • Data aman lokal` }
      };

      const cfg = map[status] || map.local;
      if (sDot) sDot.className = `w-2 h-2 rounded-full shrink-0 ${cfg.dot}`;
      if (bDot) bDot.className = `w-1.5 h-1.5 rounded-full ${cfg.dot}`;
      if (bText) bText.textContent = cfg.label;
      if (mStatus) mStatus.textContent = cfg.desc + (lastLocalSaveAt ? ` • Tersimpan lokal ${new Date(lastLocalSaveAt).toTimeString().slice(0, 8)}` : '');
    }

    window.addEventListener('online', () => {
      updateSyncStatusUI();
      if (fbConfig.enabled && fbConfig.databaseURL) {
        syncActiveCaseToFirebase(true);
      }
    });
    window.addEventListener('offline', () => updateSyncStatusUI('offline'));

    function openFirebaseConfigModal() {
      const c = getActiveCase();
      openModal('Firebase Sync & Kode Unit (1 Device = 1 Perawat = 1 Pasien)', `
        <form onsubmit="saveFirebaseConfigForm(event)" class="space-y-3">
          <div class="p-2.5 rounded-xl bg-teal-50 dark:bg-teal-950/50 border border-teal-200 dark:border-teal-800 text-[11px] text-teal-900 dark:text-teal-200">
            Jalur isolasi kasus: <strong class="font-mono">units/<span id="prev-fb-unit">${esc(fbConfig.unitCode || 'OK-01')}</span>/cases/${esc(c.id)}</strong><br/>
            Entri digabung per item (tidak saling menimpa) dan dicek ulang tiap 15 detik.
          </div>
          <div class="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-[11px] text-amber-900 dark:text-amber-200">
            Data pasien dikirim ke cloud — pastikan sesuai kebijakan data RS. Di Firebase Console aktifkan <strong>Authentication → Anonymous</strong> dan atur Rules <span class="font-mono">auth != null</span>. Jangan biarkan database terbuka (read/write: true).
          </div>
          <div class="flex items-center justify-between p-2.5 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700">
            <span class="text-xs font-bold">Aktifkan Sinkronisasi Realtime DB</span>
            <input type="checkbox" id="fb-enabled" ${fbConfig.enabled ? 'checked' : ''} class="w-4 h-4 accent-teal-600">
          </div>
          <div class="grid grid-cols-2 gap-2">
            <div>
              <label class="block text-[11px] font-bold mb-1">Kode Unit / Kamar OK</label>
              <input type="text" id="fb-unit" value="${esc(fbConfig.unitCode || 'OK-01')}" oninput="document.getElementById('prev-fb-unit').textContent = this.value || 'OK-01'" placeholder="OK-01" required class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-300 dark:border-slate-700 text-xs font-mono uppercase">
            </div>
            <div>
              <label class="block text-[11px] font-bold mb-1">Project ID</label>
              <input type="text" id="fb-project" value="${esc(fbConfig.projectId || '')}" placeholder="anespulse-rs" class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-300 dark:border-slate-700 text-xs font-mono">
            </div>
          </div>
          <div>
            <label class="block text-[11px] font-bold mb-1">Firebase Database URL (https)</label>
            <input type="url" id="fb-url" value="${esc(fbConfig.databaseURL || '')}" placeholder="https://project-id-default-rtdb.asia-southeast1.firebasedatabase.app" class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-300 dark:border-slate-700 text-xs font-mono">
          </div>
          <div>
            <label class="block text-[11px] font-bold mb-1">Web API Key Firebase (AIza…) — dipakai untuk login anonim</label>
            <input type="password" id="fb-apikey" value="${esc(fbConfig.apiKey || '')}" placeholder="AIzaSy..." class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-300 dark:border-slate-700 text-xs font-mono">
          </div>
          <div class="flex gap-2 pt-1">
            <button type="button" onclick="syncActiveCaseToFirebase(true)" class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 text-xs font-bold">Sync Sekarang</button>
            <button type="submit" class="flex-1 py-2 rounded-xl bg-teal-600 text-white text-xs font-bold">Simpan Konfigurasi</button>
          </div>
        </form>
      `);
    }

    function saveFirebaseConfigForm(e) {
      e.preventDefault();
      const url = document.getElementById('fb-url').value.trim();
      const enabled = document.getElementById('fb-enabled').checked;
      if (enabled && !/^https:\/\//i.test(url)) {
        showToast('Database URL wajib diawali https://', 'error');
        return;
      }
      fbConfig.enabled = enabled;
      fbConfig.unitCode = (document.getElementById('fb-unit').value || 'OK-01').trim().toUpperCase();
      fbConfig.projectId = document.getElementById('fb-project').value.trim();
      fbConfig.databaseURL = url;
      fbConfig.apiKey = document.getElementById('fb-apikey').value.trim();
      fbAuth = null;
      saveFirebaseConfig();
      closeModal();
      if (fbConfig.enabled && fbConfig.databaseURL) {
        syncActiveCaseToFirebase(true);
      } else {
        showToast(`Konfigurasi Unit ${fbConfig.unitCode} disimpan (Mode Lokal)`);
      }
    }

    // =========================================================================
    // AKUN: LOGIN EMAIL + PASSWORD, LUPA PASSWORD, LOGOUT (Firebase Authentication REST)
    // Akun dibuat admin di Firebase Console (Authentication > Users). Tidak ada pendaftaran mandiri.
    // =========================================================================
    const AUTH_KEY = 'intra_obs_auth_v1';
    const FATAL_REFRESH_ERRORS = ['TOKEN_EXPIRED', 'USER_DISABLED', 'USER_NOT_FOUND', 'INVALID_REFRESH_TOKEN'];
    let authSession = loadAuthSession(); // { email, localId, idToken, refreshToken, expiresAt }
    if (authSession) fbAuth = { idToken: authSession.idToken, refreshToken: authSession.refreshToken, expiresAt: authSession.expiresAt || 0 };
    let forgotCooldownTimer = null;

    function loadAuthSession() {
      try {
        const a = JSON.parse(localStorage.getItem(AUTH_KEY) || 'null');
        return a && a.refreshToken && a.email ? a : null;
      } catch (e) { return null; }
    }

    function saveAuthSession() {
      try {
        if (authSession) localStorage.setItem(AUTH_KEY, JSON.stringify(authSession));
        else localStorage.removeItem(AUTH_KEY);
      } catch (e) {}
    }

    function authApiKey() { return (fbConfig.apiKey || '').trim(); }

    function authErrorText(code) {
      switch (code) {
        case 'NO_API_KEY': return 'Isi Web API Key Firebase (diawali AIza) di bagian Koneksi Firebase.';
        case 'NETWORK': return 'Tidak ada koneksi internet. Login pertama di perangkat ini butuh internet.';
        case 'INVALID_LOGIN_CREDENTIALS':
        case 'EMAIL_NOT_FOUND':
        case 'INVALID_PASSWORD': return 'Email atau password salah.';
        case 'INVALID_EMAIL': return 'Format email tidak valid.';
        case 'MISSING_EMAIL': return 'Email wajib diisi.';
        case 'MISSING_PASSWORD': return 'Password wajib diisi.';
        case 'USER_DISABLED': return 'Akun ini dinonaktifkan. Hubungi admin unit.';
        case 'TOO_MANY_ATTEMPTS_TRY_LATER': return 'Terlalu banyak percobaan. Tunggu beberapa menit lalu coba lagi.';
        case 'OPERATION_NOT_ALLOWED': return 'Login Email/Password belum diaktifkan di Firebase Console (Authentication, Sign-in method).';
        case 'API':
        case 'API_KEY_INVALID': return 'Web API Key tidak valid. Periksa kembali di Koneksi Firebase.';
        default: return 'Gagal (' + code + '). Coba lagi.';
      }
    }

    async function authRequest(endpoint, body, extraHeaders = {}) {
      const key = authApiKey();
      if (!/^AIza/.test(key)) throw new Error('NO_API_KEY');
      let res;
      try {
        res = await fetch(`https://identitytoolkit.googleapis.com/v1/${endpoint}?key=${encodeURIComponent(key)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...extraHeaders },
          body: JSON.stringify(body)
        });
      } catch (e) { throw new Error('NETWORK'); }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(String((data.error && data.error.message) || 'UNKNOWN').split(' ')[0]);
      return data;
    }

    async function refreshFbToken() {
      const key = authApiKey();
      if (!/^AIza/.test(key) || !fbAuth || !fbAuth.refreshToken) throw new Error('NO_API_KEY');
      let r;
      try {
        r = await fetch(`https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(key)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'grant_type=refresh_token&refresh_token=' + encodeURIComponent(fbAuth.refreshToken)
        });
      } catch (e) { throw new Error('NETWORK'); }
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        const code = String((d.error && d.error.message) || 'UNKNOWN').split(' ')[0];
        const err = new Error(code);
        err.fatal = FATAL_REFRESH_ERRORS.includes(code);
        throw err;
      }
      fbAuth = { idToken: d.id_token, refreshToken: d.refresh_token, expiresAt: Date.now() + Number(d.expires_in) * 1000 };
      if (authSession) { authSession = { ...authSession, ...fbAuth }; saveAuthSession(); }
    }

    let loginLang = 'id';

    const LOGIN_COPY = {
      id: {
        infoText: 'Masuk ke Workspace Klinis — Gunakan email dan password yang didaftarkan oleh admin unit.',
        emailLabel: 'Email',
        emailPlaceholder: 'nama@rumahsakit.id',
        passwordLabel: 'Password',
        passwordPlaceholder: 'Masukkan password',
        capsLock: 'Caps Lock aktif',
        forgotBtn: 'Lupa password?',
        submitBtn: 'Masuk ke Workspace',
        footerHelp: 'Akun dibuat oleh admin unit • Hubungi Admin Unit jika ada kendala',
        forgotBack: '← Kembali ke halaman masuk',
        forgotTitle: 'Atur ulang password',
        forgotDesc: 'Masukkan email akun Anda. Kami kirim tautan untuk membuat password baru.',
        forgotSubmit: 'Kirim tautan reset',
        forgotSpam: 'Email bisa masuk ke folder spam. Bila tidak sampai dalam beberapa menit, minta admin unit mengatur ulang password Anda.',
        sysOnline: 'Sistem: Terhubung (Firebase) • v1.4.2',
        sysOffline: 'Sistem: Mode Offline (Lokal) • v1.4.2'
      },
      en: {
        infoText: 'Sign in to Clinical Workspace — Use the email and password registered by your unit administrator.',
        emailLabel: 'Email',
        emailPlaceholder: 'name@hospital.org',
        passwordLabel: 'Password',
        passwordPlaceholder: 'Enter password',
        capsLock: 'Caps Lock is on',
        forgotBtn: 'Forgot password?',
        submitBtn: 'Sign in to Workspace',
        footerHelp: 'Accounts are provisioned by unit admin • Contact Unit Admin for assistance',
        forgotBack: '← Back to sign in',
        forgotTitle: 'Reset Password',
        forgotDesc: 'Enter your registered email address. We will send a link to create a new password.',
        forgotSubmit: 'Send Reset Link',
        forgotSpam: 'Emails may land in your spam folder. If it does not arrive within a few minutes, ask your unit admin to reset your password.',
        sysOnline: 'System: Connected (Firebase) • v1.4.2',
        sysOffline: 'System: Offline Mode (Local) • v1.4.2'
      }
    };

    function setLoginLang(lang) {
      loginLang = lang === 'en' ? 'en' : 'id';
      const c = LOGIN_COPY[loginLang];
      const setText = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
      const setPh = (id, val) => { const el = document.getElementById(id); if (el) el.placeholder = val; };

      setText('login-info-text', c.infoText);
      setText('login-email-label', c.emailLabel);
      setPh('login-email', c.emailPlaceholder);
      setText('login-password-label', c.passwordLabel);
      setPh('login-password', c.passwordPlaceholder);
      setText('login-capslock-text', c.capsLock);
      setText('login-forgot-btn', c.forgotBtn);
      const submitBtn = document.getElementById('login-submit');
      if (submitBtn && !submitBtn.disabled) submitBtn.textContent = c.submitBtn;
      setText('login-footer-help', c.footerHelp);
      setText('forgot-back-btn', c.forgotBack);
      setText('forgot-title', c.forgotTitle);
      setText('forgot-desc', c.forgotDesc);
      setText('forgot-email-label', c.emailLabel);
      setPh('forgot-email', c.emailPlaceholder);
      const forgotBtn = document.getElementById('forgot-submit');
      if (forgotBtn && !forgotBtn.disabled) forgotBtn.textContent = c.forgotSubmit;
      setText('forgot-spam-note', c.forgotSpam);

      document.getElementById('login-lang-id')?.classList.toggle('is-active', loginLang === 'id');
      document.getElementById('login-lang-en')?.classList.toggle('is-active', loginLang === 'en');
      updateLoginFooterStatus();
    }

    function toggleLoginTheme() {
      const html = document.documentElement;
      const nextDark = !html.classList.contains('dark');
      html.classList.toggle('dark', nextDark);
      try { localStorage.setItem('obs6_theme', nextDark ? 'dark' : 'light'); } catch {}
    }

    function updateLoginCapsLock(e) {
      const badge = document.getElementById('login-capslock');
      if (!badge || !e || typeof e.getModifierState !== 'function') return;
      badge.classList.toggle('hidden', !e.getModifierState('CapsLock'));
    }

    function hideLoginCapsLock() {
      document.getElementById('login-capslock')?.classList.add('hidden');
    }

    function updateLoginFooterStatus() {
      const dot = document.getElementById('login-footer-dot');
      const sys = document.getElementById('login-footer-sys');
      if (!dot || !sys) return;
      const c = LOGIN_COPY[loginLang] || LOGIN_COPY.id;
      const online = typeof navigator === 'undefined' ? true : navigator.onLine;
      dot.className = 'w-2 h-2 rounded-full shrink-0 ' + (online ? 'bg-emerald-500' : 'bg-amber-500');
      sys.textContent = online ? c.sysOnline : c.sysOffline;
    }

    function showLoginScreen(notice) {
      resetLockForLoggedOut(); // layar login tidak boleh tertimpa / tertumpuk overlay PIN
      hideAuthPending();
      const el = document.getElementById('login-screen');
      el.classList.remove('hidden');
      showLoginView('login');
      setLoginLang(loginLang);
      const n = document.getElementById('login-notice');
      if (notice) { n.textContent = notice; n.classList.remove('hidden'); } else { n.classList.add('hidden'); }
      document.getElementById('login-apikey').value = authApiKey();
      updateLoginFbPill();
      document.getElementById('login-setup').open = !/^AIza/.test(authApiKey());
      document.getElementById('login-password').value = '';
      document.getElementById('login-error').textContent = '';
      hideLoginCapsLock();
      setTimeout(() => document.getElementById('login-email')?.focus(), 50);
    }

    function hideLoginScreen() {
      document.getElementById('login-screen').classList.add('hidden');
    }

    function showLoginView(view) {
      document.getElementById('login-view-login').classList.toggle('hidden', view !== 'login');
      document.getElementById('login-view-forgot').classList.toggle('hidden', view !== 'forgot');
      if (view === 'forgot') {
        const typed = document.getElementById('login-email').value.trim();
        const f = document.getElementById('forgot-email');
        if (typed && !f.value) f.value = typed;
        document.getElementById('forgot-msg').textContent = '';
        setTimeout(() => f.focus(), 50);
      }
    }

    function toggleLoginPassword() {
      const input = document.getElementById('login-password');
      const openSvg = document.getElementById('login-eye-open');
      const closedSvg = document.getElementById('login-eye-closed');
      if (!input) return;
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      if (openSvg) openSvg.classList.toggle('hidden', show);
      if (closedSvg) closedSvg.classList.toggle('hidden', !show);
    }

    // Pill status di layar login: mencerminkan kondisi nyata Web API Key & jaringan (bukan simulasi)
    function updateLoginFbPill() {
      const dot = document.getElementById('login-fb-dot');
      const label = document.getElementById('login-fb-label');
      if (!dot || !label) return;
      const typed = (document.getElementById('login-apikey')?.value || '').trim();
      const ready = /^AIza/.test(typed || authApiKey());
      let tone = 'bg-emerald-500', text = 'Firebase: siap';
      if (!ready) { tone = 'bg-amber-500'; text = 'Firebase: belum diatur'; }
      else if (!navigator.onLine) { tone = 'bg-amber-500'; text = 'Firebase: offline'; }
      dot.className = 'w-2 h-2 rounded-full ' + tone;
      label.textContent = text;
    }
    window.addEventListener('online', () => { updateLoginFbPill(); updateLoginFooterStatus(); });
    window.addEventListener('offline', () => { updateLoginFbPill(); updateLoginFooterStatus(); });

    function saveLoginApiKey() {
      const v = (document.getElementById('login-apikey').value || '').trim();
      if (v && v !== fbConfig.apiKey) {
        fbConfig.apiKey = v;
        fbAuth = null;
        saveFirebaseConfig();
      }
    }

    async function submitLogin(e) {
      e.preventDefault();
      const errEl = document.getElementById('login-error');
      const btn = document.getElementById('login-submit');
      const email = document.getElementById('login-email').value.trim();
      const password = document.getElementById('login-password').value;
      errEl.textContent = '';
      if (!email || !password) { errEl.textContent = !email ? authErrorText('MISSING_EMAIL') : authErrorText('MISSING_PASSWORD'); return; }
      saveLoginApiKey();
      btn.disabled = true;
      btn.textContent = 'Memeriksa...';
      try {
        const d = await authRequest('accounts:signInWithPassword', { email, password, returnSecureToken: true });
        fbAuth = { idToken: d.idToken, refreshToken: d.refreshToken, expiresAt: Date.now() + Number(d.expiresIn) * 1000 };
        authSession = { email: d.email || email, localId: d.localId, ...fbAuth };
        saveAuthSession();
        document.getElementById('login-password').value = '';
        hideLoginScreen();
        updateAuthUI();
        // Setelah login: halaman awal kosong. Data pasien tetap tersimpan lokal dan bisa dipilih lagi.
        state.activeCaseId = null;
        saveState(false);
        onSessionVerified({ fresh: true });
        refreshAllViews();
        switchMainTab('intraop');
        logAudit('akun', 'sistem', 'Login: ' + authSession.email, null);
        showToast(buildGreeting());
      } catch (err) {
        errEl.textContent = authErrorText(err.message);
        if (err.message === 'NO_API_KEY' || err.message === 'API' || err.message === 'API_KEY_INVALID') {
          document.getElementById('login-setup').open = true;
        }
      } finally {
        btn.disabled = false;
        btn.textContent = 'Masuk';
      }
    }

    async function submitForgotPassword(e) {
      e.preventDefault();
      const msgEl = document.getElementById('forgot-msg');
      const btn = document.getElementById('forgot-submit');
      const email = document.getElementById('forgot-email').value.trim();
      const setMsg = (text, ok) => {
        msgEl.textContent = text;
        msgEl.className = 'min-h-[1rem] text-xs font-semibold leading-relaxed ' + (ok ? 'text-teal-300' : 'text-rose-400');
      };
      if (!email) { setMsg(authErrorText('MISSING_EMAIL'), false); return; }
      saveLoginApiKey();
      btn.disabled = true;
      btn.textContent = 'Mengirim...';
      let sent = false;
      try {
        await authRequest('accounts:sendOobCode', { requestType: 'PASSWORD_RESET', email }, { 'X-Firebase-Locale': 'id' });
        sent = true;
      } catch (err) {
        // Email tidak terdaftar diperlakukan sama seperti berhasil agar daftar akun tidak bisa ditebak
        if (err.message === 'EMAIL_NOT_FOUND') sent = true;
        else {
          setMsg(authErrorText(err.message), false);
          if (err.message === 'NO_API_KEY' || err.message === 'API' || err.message === 'API_KEY_INVALID') {
            showLoginView('login');
            document.getElementById('login-setup').open = true;
            document.getElementById('login-error').textContent = authErrorText(err.message);
          }
        }
      }
      if (sent) {
        setMsg('Jika ' + email + ' terdaftar, tautan reset password sudah dikirim. Cek juga folder spam.', true);
        let left = 60;
        clearInterval(forgotCooldownTimer);
        btn.disabled = true;
        btn.textContent = 'Kirim ulang (' + left + ')';
        forgotCooldownTimer = setInterval(() => {
          left -= 1;
          if (left <= 0) { clearInterval(forgotCooldownTimer); btn.disabled = false; btn.textContent = 'Kirim tautan reset'; }
          else btn.textContent = 'Kirim ulang (' + left + ')';
        }, 1000);
      } else {
        btn.disabled = false;
        btn.textContent = 'Kirim tautan reset';
      }
    }

    function updateAuthUI() {
      const email = authSession ? authSession.email : '-';
      ['sidebar-user-email', 'drawer-user-email'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.textContent = email;
      });
    }

    function logoutAccount() {
      if (!confirm('Keluar dari akun?\n\nData pasien di perangkat ini tetap tersimpan. Yang belum tersinkron akan terkirim setelah Anda masuk lagi.')) return;
      doLogout();
    }

    function doLogout(notice) {
      const who = authSession ? authSession.email : '-';
      state.activeCaseId = null;
      saveState(false);
      logAudit('akun', 'sistem', 'Logout: ' + who, null);
      authSession = null;
      fbAuth = null;
      saveAuthSession();
      closeModal();
      closeDrawer();
      updateAuthUI();
      updateSyncStatusUI();
      showLoginScreen(notice);
    }

    function showAuthPending() { document.getElementById('auth-pending-cover')?.classList.remove('hidden'); }
    function hideAuthPending() { document.getElementById('auth-pending-cover')?.classList.add('hidden'); }

    // Dipanggil setelah login baru berhasil atau sesi tersimpan lolos verifikasi.
    // Hanya di sini kunci PIN boleh aktif (saat reload) dan sinkronisasi boleh berjalan.
    function ensureLoggedInNurseStaff() {
      if (!authSession || typeof getCurrentNurseIdentity !== 'function') return;
      const id = getCurrentNurseIdentity();
      if (!id.staff && id.email) {
        const nextNum = (state.masterStaff || []).filter(s => s.role === 'nurse').length + 1;
        const code = 'ANEST-' + String(nextNum).padStart(3, '0');
        state.masterStaff.push({
          id: 'st-' + Date.now(),
          role: 'nurse',
          code,
          name: id.name,
          email: id.email
        });
      }
    }

    function onSessionVerified(opts = {}) {
      authVerified = true;
      ensureLoggedInNurseStaff();
      updateAuthUI();
      updateHomeGreeting();
      if (!opts.fresh && lockCfg.enabled && lockCfg.pinHash) lockAppNow(); // reload: wajib PIN
      else resetIdleLockTimer();
      if (!opts.fresh && fbConfig.enabled && fbConfig.databaseURL) syncActiveCaseToFirebase(false, { refresh: true });
      // Fokus ke kolom scan (khusus perangkat dengan mouse/keyboard) agar scanner eksternal langsung siap
      setTimeout(() => {
        const es = document.getElementById('empty-case-state');
        if (es && !es.classList.contains('hidden')) focusHomeScanIfDesktop();
      }, 150);
    }

    async function initAuthGate() {
      authVerified = false;
      if (!authSession) { showLoginScreen(); return; }
      // Sesi tersimpan: verifikasi dulu (maks. 5 dtk). Selama itu aplikasi tertutup dan PIN belum ditampilkan.
      showAuthPending();
      updateAuthUI();
      let valid = true;
      let timedOut = false;
      if (navigator.onLine && /^AIza/.test(authApiKey())) {
        const refreshing = refreshFbToken();
        refreshing.catch(err => { if (timedOut && err.fatal) doLogout('Sesi berakhir. Silakan masuk lagi.'); });
        try {
          await Promise.race([refreshing, new Promise((_, rej) => setTimeout(() => { timedOut = true; rej(new Error('TIMEOUT')); }, 5000))]);
        } catch (err) {
          // Akun dinonaktifkan/dihapus = sesi tidak valid. Gangguan jaringan/timeout = tetap boleh (offline-first).
          if (err.fatal) valid = false;
        }
      }
      if (!valid) { doLogout('Sesi berakhir. Silakan masuk lagi.'); return; }
      hideAuthPending();
      onSessionVerified({ fresh: false });
    }

    // =========================================================================
    // THEME (MODE OK) & NAVIGATION
    // =========================================================================
    function applyTheme() {
      const html = document.documentElement;
      if (state.darkMode) {
        html.classList.add('dark');
        document.getElementById('desktop-theme-icon').textContent = '☀️';
        document.getElementById('desktop-theme-text').textContent = 'Clinical Light';
        document.getElementById('mobile-theme-icon').textContent = '☀️';
      } else {
        html.classList.remove('dark');
        document.getElementById('desktop-theme-icon').textContent = '🌙';
        document.getElementById('desktop-theme-text').textContent = 'Mode OK (Gelap)';
        document.getElementById('mobile-theme-icon').textContent = '🌙';
      }
    }

    function toggleDarkMode() {
      state.darkMode = !state.darkMode;
      saveState(false);
      applyTheme();
      renderSvgChart();
    }

    function toggleReminder5m() {
      state.reminder5m = document.getElementById('set-reminder-5m').checked;
      saveState(false);
      check5MinVitalReminder();
    }

    function toggleSidebarCollapse() {
      sidebarCollapsed = !sidebarCollapsed;
      const sb = document.getElementById('desktop-sidebar');
      const labels = sb.querySelectorAll('.sidebar-label');
      if (sidebarCollapsed) {
        sb.classList.remove('w-64', 'lg:w-68');
        sb.classList.add('w-20');
        labels.forEach(l => l.classList.add('hidden'));
      } else {
        sb.classList.add('w-64', 'lg:w-68');
        sb.classList.remove('w-20');
        labels.forEach(l => l.classList.remove('hidden'));
      }
    }

    function switchMainTab(tab) {
      state.activeTab = tab;
      saveState(false);

      document.querySelectorAll('.workspace-view').forEach(v => v.classList.add('hidden'));
      const target = document.getElementById(`view-${tab}`);
      if (target) target.classList.remove('hidden');

      document.querySelectorAll('.nav-btn-desktop').forEach(btn => {
        const active = btn.dataset.nav === tab;
        btn.className = active
          ? 'nav-btn-desktop w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-sm font-bold bg-teal-600 text-white shadow-sm transition'
          : 'nav-btn-desktop w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-sm font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition';
      });

      document.querySelectorAll('.nav-btn-mobile').forEach(btn => {
        const active = btn.dataset.nav === tab;
        btn.className = active
          ? 'nav-btn-mobile flex flex-col items-center justify-center gap-0.5 text-[11px] font-extrabold text-teal-600 dark:text-teal-400'
          : 'nav-btn-mobile flex flex-col items-center justify-center gap-0.5 text-[11px] font-semibold text-slate-500 dark:text-slate-400';
      });

      if (tab === 'home') renderHomeDashboard();
      if (tab === 'pacu') { renderPacuTab(); renderOperanCard(); }
      if (tab === 'log') renderAuditTimeline();
      if (tab === 'laporan') renderLaporanTab();
      applyEmptyState();
      updateQuickBar();
    }

    function setIntraPhase(phase) {
      state.intraPhase = phase;
      saveState(false);

      document.querySelectorAll('.intra-phase-panel').forEach(p => p.classList.add('hidden'));
      document.getElementById(`phase-panel-${phase}`).classList.remove('hidden');

      document.querySelectorAll('.phase-pill').forEach(pill => {
        const active = pill.dataset.phase === phase;
        pill.className = active
          ? 'phase-pill px-3 py-1.5 rounded-xl text-xs font-extrabold bg-teal-600 text-white shadow-xs whitespace-nowrap transition'
          : 'phase-pill px-3 py-1.5 rounded-xl text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap transition';
      });
    }

    function switchQuickEntryTab(qtab) {
      document.querySelectorAll('.qentry-form').forEach(f => f.classList.add('hidden'));
      document.getElementById(`qform-${qtab}`).classList.remove('hidden');

      document.querySelectorAll('.qentry-tab').forEach(btn => {
        const active = btn.dataset.qtab === qtab;
        btn.className = active
          ? 'qentry-tab flex-1 py-1.5 rounded-lg text-xs font-extrabold bg-white dark:bg-ok-surface text-slate-900 dark:text-white shadow-xs transition'
          : 'qentry-tab flex-1 py-1.5 rounded-lg text-xs font-semibold text-slate-500 dark:text-slate-400 transition';
      });
    }

    // =========================================================================
    // TIMER (BERBASIS CAP WAKTU) & PENGINGAT VITAL SIGN 5 MENIT
    // =========================================================================
    function getElapsedSeconds(c) {
      const running = c.timerStartedAt ? Math.max(0, Math.floor((Date.now() - c.timerStartedAt) / 1000)) : 0;
      return (c.timerSeconds || 0) + running;
    }

    let reminderTick = 0;
    setInterval(() => {
      const c = getActiveCase();
      if (!c) return;
      updateTimerUI();
      if (++reminderTick % 5 === 0) check5MinVitalReminder();
    }, 1000);

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        updateTimerUI();
        check5MinVitalReminder();
      }
    });

    function unlockAudio() {
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC && !audioCtx) audioCtx = new AC();
        if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
      } catch (e) {}
    }

    function soundVitalAlarm() {
      try { if (navigator.vibrate) navigator.vibrate([200, 100, 200]); } catch (e) {}
      try {
        if (!audioCtx || audioCtx.state !== 'running') return;
        const o = audioCtx.createOscillator();
        const g = audioCtx.createGain();
        o.frequency.value = 880;
        g.gain.value = 0.08;
        o.connect(g);
        g.connect(audioCtx.destination);
        o.start();
        o.stop(audioCtx.currentTime + 0.35);
      } catch (e) {}
    }

    function check5MinVitalReminder() {
      const c = getActiveCase();
      const alertEl = document.getElementById('bar-5m-alert');
      if (!alertEl) return;
      if (!state.reminder5m || !c.timerRunning) {
        alertEl.classList.add('hidden');
        return;
      }
      const elapsedMs = Date.now() - (c.lastVitalTimestamp || Date.now());
      if (elapsedMs > 5 * 60 * 1000) {
        alertEl.classList.remove('hidden');
        const key = c.id + ':' + (c.lastVitalTimestamp || 0);
        if (lastAlarmKey !== key) { // bunyi/getar sekali per interval terlewati
          lastAlarmKey = key;
          soundVitalAlarm();
        }
      } else {
        alertEl.classList.add('hidden');
      }
    }

    function updateTimerUI() {
      const c = getActiveCase();
      const s = getElapsedSeconds(c);
      const hh = String(Math.floor(s / 3600)).padStart(2, '0');
      const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
      const ss = String(s % 60).padStart(2, '0');

      const dTimer = document.getElementById('desktop-anes-timer');
      const mTimer = document.getElementById('mobile-anes-timer');
      if (dTimer) dTimer.textContent = `${hh}:${mm}:${ss}`;
      if (mTimer) mTimer.textContent = `${hh}:${mm}`;

      const dBtn = document.getElementById('desktop-timer-btn');
      const dStatus = document.getElementById('desktop-timer-status');
      const mDot = document.getElementById('mobile-timer-dot');

      if (c.timerRunning) {
        if (dBtn) dBtn.textContent = 'Jeda';
        if (dStatus) dStatus.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span> Aktif`;
        if (mDot) mDot.className = 'w-2 h-2 rounded-full bg-emerald-500 animate-pulse';
      } else if (!(c.timerSeconds > 0)) {
        // Belum pernah dimulai: tampil netral, perawat menekan Mulai saat anestesi benar-benar dimulai
        if (dBtn) dBtn.textContent = 'Mulai';
        if (dStatus) dStatus.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-slate-400"></span> Belum mulai`;
        if (mDot) mDot.className = 'w-2 h-2 rounded-full bg-slate-400';
      } else {
        if (dBtn) dBtn.textContent = 'Lanjut';
        if (dStatus) dStatus.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-amber-500"></span> Jeda`;
        if (mDot) mDot.className = 'w-2 h-2 rounded-full bg-amber-500';
      }
    }

    function toggleAnesTimer() {
      if (!requireActiveCase()) return;
      const c = getActiveCase();
      if (c.timerStartedAt) {
        c.timerSeconds = getElapsedSeconds(c);
        c.timerStartedAt = null;
        c.timerRunning = false;
      } else {
        if (!(c.timerSeconds > 0)) c.lastVitalTimestamp = Date.now(); // mulai pertama: hitung pengingat 5 menit dari sekarang
        c.timerStartedAt = Date.now();
        c.timerRunning = true;
      }
      touchMeta(c);
      saveState();
      updateTimerUI();
      check5MinVitalReminder();
    }

    // =========================================================================
    // HEADER & STICKY CONTEXT BAR REFRESH
    // =========================================================================
    function refreshContextUI() {
      const c = getActiveCase();
      const p = c.patient;
      const activeNurse = getActiveNurseInfo();

      document.getElementById('hdr-patient-name').textContent = !hasActiveCase() ? 'Belum ada pasien aktif' : (p.name || 'Pasien Tanpa Nama');
      document.getElementById('hdr-asa-badge').textContent = !hasActiveCase() ? '—' : (p.asa || 'ASA I');
      document.getElementById('hdr-rm').textContent = `RM: ${p.rm || '-'}`;
      document.getElementById('hdr-proc').textContent = p.procedure || '-';
      document.getElementById('hdr-nurse').textContent = activeNurse.name;
      document.getElementById('hdr-nurse-id').textContent = activeNurse.code;

      const hasAllergy = p.allergy && p.allergy.trim() !== '' && p.allergy.toLowerCase() !== 'tidak ada' && p.allergy !== '-';
      const mAllergy = document.getElementById('hdr-allergy-badge');
      const dAllergy = document.getElementById('desktop-allergy-banner');
      if (hasAllergy) {
        mAllergy.classList.remove('hidden');
        mAllergy.textContent = `ALERGI: ${p.allergy}`;
        dAllergy.classList.remove('hidden');
        document.getElementById('desktop-allergy-text').textContent = p.allergy;
      } else {
        mAllergy.classList.add('hidden');
        dAllergy.classList.add('hidden');
      }

      const lastV = c.vitals[c.vitals.length - 1];
      if (lastV) {
        const mapVal = calcMAP(lastV.sbp, lastV.dbp);
        document.getElementById('bar-bp').textContent = `${lastV.sbp}/${lastV.dbp}`;
        document.getElementById('bar-map').textContent = `(${mapVal})`;
        document.getElementById('bar-hr').textContent = lastV.hr;
        document.getElementById('bar-spo2').textContent = `${lastV.spo2}%`;
        document.getElementById('bar-etco2').textContent = lastV.etco2 || '-';
        document.getElementById('bar-temp').textContent = lastV.temp ? `${lastV.temp}°` : '-';
        document.getElementById('bar-last-time').textContent = lastV.time;

        document.getElementById('card-bp').textContent = `${lastV.sbp}/${lastV.dbp}`;
        document.getElementById('card-map').textContent = mapVal;
        document.getElementById('card-hr').textContent = lastV.hr;
        document.getElementById('card-spo2').textContent = `${lastV.spo2}%`;
        document.getElementById('card-etco2').textContent = lastV.etco2 || '-';
        document.getElementById('card-temp').textContent = lastV.temp ? `${lastV.temp}°C` : '-';
        flagVitals(lastV);
      } else {
        // Belum ada vital: kosongkan tampilan agar nilai pasien sebelumnya tidak terbawa
        ['bar-bp','bar-map','bar-hr','bar-spo2','bar-etco2','bar-temp','card-bp','card-map','card-hr','card-spo2','card-etco2','card-temp'].forEach(id => {
          const el = document.getElementById(id);
          if (el) { el.textContent = '-'; el.style.color = ''; }
        });
        document.getElementById('bar-last-time').textContent = '--:--';
      }

      const fb = calcFluidBalance(c);
      const netStr = (fb.net >= 0 ? '+' : '') + fb.net + ' mL';
      document.getElementById('bar-net-fluid').textContent = netStr;
      document.getElementById('card-net-fluid').textContent = (fb.net >= 0 ? '+' : '') + fb.net;
      document.getElementById('card-in-fluid').textContent = fb.inVol;
      document.getElementById('card-out-fluid').textContent = fb.ebl + fb.urine;

      const totalLogs = c.vitals.length + c.drugs.length + c.fluids.length + c.events.length + (c.pacuHistory?.length || 0) + (c.handovers?.length || 0) + (c.askep?.length || 0);
      document.getElementById('desktop-log-badge').textContent = totalLogs;
      check5MinVitalReminder();
    }

    // Penanda warna sederhana untuk nilai di luar ambang (lihat ALERT_THRESHOLDS). Bukan pengganti alarm monitor.
    function flagVitals(v) {
      const T = ALERT_THRESHOLDS;
      const mapVal = calcMAP(v.sbp, v.dbp);
      const flag = (ids, bad) => ids.forEach(id => {
        const el = document.getElementById(id);
        if (el) el.style.color = bad ? '#f43f5e' : '';
      });
      flag(['bar-map', 'card-map'], typeof mapVal === 'number' && mapVal < T.mapLow);
      flag(['bar-bp', 'card-bp'], Number(v.sbp) < T.sbpLow);
      flag(['bar-hr', 'card-hr'], Number(v.hr) < T.hrLow || Number(v.hr) > T.hrHigh);
      flag(['bar-spo2', 'card-spo2'], Number(v.spo2) < T.spo2Low);
    }

    function calcFluidBalance(c) {
      let inVol = 0, ebl = 0, urine = 0;
      c.fluids.forEach(f => {
        const v = parseNum(f.vol) || 0;
        if (f.dir === 'IN') inVol += v;
        else if (f.dir === 'EBL') ebl += v;
        else if (f.dir === 'URINE') urine += v;
      });
      return { inVol, ebl, urine, net: inVol - (ebl + urine) };
    }

    // =========================================================================
    // PHASE 1 & 2 FORMS SYNC
    // =========================================================================
    function populatePhaseForms() {
      const c = getActiveCase();
      const p = c.patient;

      const spanSel = document.getElementById('inp-pt-span');
      const nurseInp = document.getElementById('inp-pt-nurse');
      spanSel.innerHTML = state.masterStaff.filter(s => s.role === 'span').map(s => `<option value="${esc(s.name)}">${esc(s.name)}</option>`).join('');

      const loggedNurse = getLoggedInNurseInfo();
      if (hasActiveCase() && !(c.handovers && c.handovers.length)) {
        p.nurse = loggedNurse.name;
        p.nurseCode = loggedNurse.code;
      }
      const displayNurseName = p.nurse || loggedNurse.name;
      const displayNurseCode = p.nurseCode || loggedNurse.code;

      document.getElementById('inp-pt-name').value = p.name;
      document.getElementById('inp-pt-rm').value = p.rm;
      document.getElementById('inp-pt-age').value = p.age;
      document.getElementById('inp-pt-weight').value = p.weight;
      document.getElementById('inp-pt-asa').value = p.asa;
      document.getElementById('inp-pt-allergy').value = p.allergy;
      document.getElementById('inp-pt-proc').value = p.procedure;
      { const dx = document.getElementById('inp-pt-dx'), hx = document.getElementById('inp-pt-hx');
        if (dx && document.activeElement !== dx) dx.value = p.diagnosis || '';
        if (hx && document.activeElement !== hx) hx.value = p.history || ''; }
      spanSel.value = p.span;
      document.getElementById('inp-pt-surgeon').value = p.surgeon;
      nurseInp.value = displayNurseCode ? `${displayNurseName} [${displayNurseCode}]` : displayNurseName;

      const checks = [
        { key: 'identitas', label: 'Identitas & Informed Consent' },
        { key: 'puasa', label: 'Puasa & Gigi Palsu Aman' },
        { key: 'mesinObat', label: 'Mesin Anestesi & Obat Siap' },
        { key: 'suctionAirway', label: 'Suction & Airway Teruji' }
      ];
      document.getElementById('signin-checklist-grid').innerHTML = checks.map(ch => {
        const checked = c.signIn[ch.key];
        return `
          <button type="button" onclick="toggleSignInItem('${ch.key}')" class="p-2.5 rounded-xl border text-left text-xs font-bold flex items-center gap-2 transition ${checked ? 'bg-teal-50 dark:bg-teal-950/60 border-teal-400 dark:border-teal-700 text-teal-800 dark:text-teal-200' : 'bg-slate-50 dark:bg-ok-elevated border-slate-200 dark:border-slate-700 text-slate-500'}">
            <span>${checked ? '☑' : '☐'}</span>
            <span>${ch.label}</span>
          </button>
        `;
      }).join('');

      const typeSel = document.getElementById('inp-tech-type');
      const tType = c.technique.type || 'GA - ETT (General Anesthesia)';
      // Jenis teknik yang tidak ada di daftar (data lama) tetap ditampilkan, bukan dikosongkan
      if (![...typeSel.options].some(o => o.value === tType)) typeSel.add(new Option(tType, tType));
      typeSel.value = tType;
      document.getElementById('inp-tech-airway').value = c.technique.airway || '';
      document.getElementById('inp-tech-vent').value = c.technique.vent || '';
      document.getElementById('inp-tech-puncture').value = c.technique.punctureSite || '';
      document.getElementById('inp-tech-needle').value = c.technique.needle || '';
      document.getElementById('inp-tech-regdrug').value = c.technique.regDrug || '';
      document.getElementById('inp-tech-block').value = c.technique.blockLevel || '';
      applyTechProfile(tType);
      renderTechLines();
      document.getElementById('inp-tech-pos').value = c.technique.pos || '';
    }

    function syncPatientForm() {
      if (!requireActiveCase()) return;
      const c = getActiveCase();
      c.patient.name = document.getElementById('inp-pt-name').value;
      c.patient.rm = document.getElementById('inp-pt-rm').value;
      c.patient.age = document.getElementById('inp-pt-age').value;
      c.patient.weight = document.getElementById('inp-pt-weight').value;
      c.patient.asa = document.getElementById('inp-pt-asa').value;
      c.patient.allergy = document.getElementById('inp-pt-allergy').value;
      c.patient.procedure = document.getElementById('inp-pt-proc').value;
      const dxEl = document.getElementById('inp-pt-dx'), hxEl = document.getElementById('inp-pt-hx');
      if (dxEl) c.patient.diagnosis = dxEl.value;
      if (hxEl) c.patient.history = hxEl.value;
      c.patient.span = document.getElementById('inp-pt-span').value;
      c.patient.surgeon = document.getElementById('inp-pt-surgeon').value;
      if (!c.patient.nurse) {
        const loggedNurse = getLoggedInNurseInfo();
        c.patient.nurse = loggedNurse.name;
        c.patient.nurseCode = loggedNurse.code;
      }
      touchMeta(c);
      saveState();
      refreshContextUI();
    }

    function toggleSignInItem(key) {
      if (!requireActiveCase()) return;
      const c = getActiveCase();
      c.signIn[key] = !c.signIn[key];
      logSignInEvent(c, key, c.signIn[key]);
      touchMeta(c);
      saveState();
      populatePhaseForms();
    }

    // ---- Akses Vaskular & Invasif: bisa lebih dari satu item ----
    // Disimpan di technique.linesJson (JSON string, ikut tersinkron) dan diringkas ke technique.line
    // (teks biasa) yang dipakai SBAR dan laporan.
    const TECH_LINE_TYPES = ['IV Line', 'Arteri Line', 'CVC', 'Kateter Urine', 'NGT / OGT', 'Lainnya'];
    const TECH_LINE_MAX = 10;

    function legacyLineToRow(text) {
      const t = text.trim();
      const map = [[/^iv(\s*line)?\b[\s:-]*/i, 'IV Line'], [/^art(eri|erial)?[\s-]*line\b[\s:-]*/i, 'Arteri Line'], [/^cvc\b[\s:-]*/i, 'CVC']];
      for (const [re, type] of map) if (re.test(t)) return { t: type, d: t.replace(re, '') };
      return { t: 'Lainnya', d: t };
    }

    function getTechLines(c) {
      const t = c.technique || {};
      if (typeof t.linesJson === 'string' && t.linesJson) {
        try {
          const arr = JSON.parse(t.linesJson);
          if (Array.isArray(arr)) return arr.slice(0, TECH_LINE_MAX).map(x => ({
            t: TECH_LINE_TYPES.includes(x && x.t) ? x.t : '',
            d: String((x && x.d) ?? '')
          }));
        } catch (e) {}
      }
      // Data lama: satu kolom teks bebas dipecah per koma / titik koma
      return String(t.line || '').split(/\s*[;,\n]\s*/).filter(x => x.trim()).slice(0, TECH_LINE_MAX).map(legacyLineToRow);
    }

    function readTechLinesFromDOM() {
      return [...document.querySelectorAll('#tech-lines-list [data-line-row]')].map(row => ({
        t: row.querySelector('select').value,
        d: row.querySelector('input').value
      }));
    }

    function commitTechLines(rows) {
      const c = getActiveCase();
      c.technique.linesJson = JSON.stringify(rows);
      c.technique.line = rows.filter(r => r.t || r.d.trim()).map(r => `${r.t} ${r.d.trim()}`.trim()).join('; ');
      touchMeta(c);
      saveState();
    }

    function renderTechLines() {
      const list = document.getElementById('tech-lines-list');
      if (!list) return;
      let rows = getTechLines(getActiveCase());
      if (!rows.length) rows = [{ t: '', d: '' }];
      const cls = 'px-2.5 py-2 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-sm';
      list.innerHTML = rows.map((r, i) => `
        <div data-line-row class="flex items-center gap-2">
          <select aria-label="Jenis akses ${i + 1}" onchange="syncTechLines()" class="${cls} w-32 sm:w-40 shrink-0 font-semibold">
            <option value="">Pilih jenis</option>
            ${TECH_LINE_TYPES.map(t => `<option value="${esc(t)}" ${t === r.t ? 'selected' : ''}>${esc(t)}</option>`).join('')}
          </select>
          <input type="text" value="${esc(r.d)}" aria-label="Ukuran dan lokasi akses ${i + 1}" placeholder="Ukuran & lokasi, mis. #18G Tangan Kiri" oninput="syncTechLines()" class="${cls} flex-1 min-w-0">
          <button type="button" onclick="removeTechLine(${i})" aria-label="Hapus akses ${i + 1}" class="shrink-0 w-9 h-9 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-500 hover:text-rose-600 dark:hover:text-rose-400 text-sm font-bold transition">✕</button>
        </div>
      `).join('');
      updateTechLinesCount(rows);
    }

    function updateTechLinesCount(rows) {
      const el = document.getElementById('tech-lines-count');
      if (!el) return;
      const filled = rows.filter(r => r.t || r.d.trim()).length;
      el.textContent = filled ? `${filled} terpasang` : '';
    }

    function syncTechLines() {
      const rows = readTechLinesFromDOM();
      commitTechLines(rows);
      updateTechLinesCount(rows);
    }

    function addTechLine() {
      const rows = readTechLinesFromDOM();
      if (rows.length >= TECH_LINE_MAX) { showToast(`Maksimal ${TECH_LINE_MAX} akses`, 'warn'); return; }
      rows.push({ t: '', d: '' });
      commitTechLines(rows);
      renderTechLines();
      document.querySelector('#tech-lines-list [data-line-row]:last-child select')?.focus();
    }

    function removeTechLine(i) {
      const rows = readTechLinesFromDOM();
      rows.splice(i, 1);
      commitTechLines(rows);
      renderTechLines();
    }

    function syncTechForm() {
      if (!requireActiveCase()) return;
      const c = getActiveCase();
      const v = id => document.getElementById(id).value;
      const prevTech = c.technique.type;
      c.technique.type = v('inp-tech-type');
      if (prevTech && prevTech !== c.technique.type) pushClinicalEvent(c, 'teknik', `Teknik anestesi: ${prevTech} → ${c.technique.type}`);
      c.technique.airway = v('inp-tech-airway');
      c.technique.vent = v('inp-tech-vent');
      c.technique.punctureSite = v('inp-tech-puncture');
      c.technique.needle = v('inp-tech-needle');
      c.technique.regDrug = v('inp-tech-regdrug');
      c.technique.blockLevel = v('inp-tech-block');
      c.technique.pos = v('inp-tech-pos');
      applyTechProfile(c.technique.type);
      touchMeta(c);
      saveState();
    }

    // Label, contoh isian, dan kolom detail menyesuaikan jenis teknik anestesi
    const TECH_PROFILES = {
      'GA - ETT (General Anesthesia)': { kind: 'ga', airway: 'Alat Jalan Napas & Ukuran', airwayPh: 'ETT Kinking No. 7.5, Cuff 20 cmH2O, Batas 21 cm', vent: 'Mode Ventilasi & Gas', ventPh: 'VCV TV 450 mL, RR 12, PEEP 5, Sevoflurane 2%' },
      'GA - LMA': { kind: 'ga', airway: 'LMA (Jenis & Ukuran)', airwayPh: 'LMA Supreme No. 4, Cuff 60 cmH2O', vent: 'Mode Ventilasi & Gas', ventPh: 'PSV / SIMV, Sevoflurane 2%' },
      'GA - TIVA': { kind: 'ga', airway: 'Jalan Napas (ETT / LMA / Sungkup)', airwayPh: 'ETT No. 7.0 atau LMA No. 4', vent: 'Ventilasi & Agen TIVA', ventPh: 'VCV TV 450 mL RR 12; Propofol TCI Ce 3, Remifentanil' },
      'Regional - Spinal (SAB)': { kind: 'reg', airway: 'Oksigenasi', airwayPh: 'Nasal kanul O₂ 3 lpm', vent: 'Respirasi & Sedasi', ventPh: 'Napas spontan, tanpa sedasi', puncture: 'Level Tusukan & Posisi', regDrugPh: 'Bupivacaine 0.5% Heavy 12.5 mg + Fentanyl 25 mcg' },
      'Regional - Epidural': { kind: 'reg', airway: 'Oksigenasi', airwayPh: 'Nasal kanul O₂ 3 lpm', vent: 'Respirasi & Sedasi', ventPh: 'Napas spontan', puncture: 'Level Tusukan & Kedalaman Ruang Epidural', regDrugPh: 'Ropivacaine 0.75% 15 mL / Bupivacaine 0.5% 12 mL' },
      'Combined Spinal-Epidural (CSE)': { kind: 'reg', airway: 'Oksigenasi', airwayPh: 'Nasal kanul O₂ 3 lpm', vent: 'Respirasi & Sedasi', ventPh: 'Napas spontan', puncture: 'Level Tusukan & Kedalaman', regDrugPh: 'Spinal: Bupivacaine 10 mg; Epidural: Ropivacaine 0.2%' },
      'Blok Saraf Perifer (USG Guided)': { kind: 'reg', airway: 'Oksigenasi', airwayPh: 'Nasal kanul O₂ 2 lpm', vent: 'Respirasi & Sedasi', ventPh: 'Napas spontan, sedasi ringan', puncture: 'Jenis / Lokasi Blok', regDrugPh: 'Ropivacaine 0.5% 20 mL / Lidocaine 1.5% 15 mL' },
      'MAC / Sedasi Dalam': { kind: 'mac', airway: 'Oksigenasi & Jalan Napas', airwayPh: 'Nasal kanul O₂ 4 lpm, capnografi (+)', vent: 'Agen Sedasi & Level Sedasi', ventPh: 'Propofol titrasi, RASS -3' }
    };
    function applyTechProfile(type) {
      const pr = TECH_PROFILES[type] || TECH_PROFILES['GA - ETT (General Anesthesia)'];
      const setTxt = (id, t) => { const el = document.getElementById(id); if (el) el.textContent = t; };
      const setPh = (id, t) => { const el = document.getElementById(id); if (el) el.placeholder = t; };
      setTxt('tech-airway-label', pr.airway); setPh('inp-tech-airway', pr.airwayPh);
      setTxt('tech-vent-label', pr.vent); setPh('inp-tech-vent', pr.ventPh);
      setTxt('tech-puncture-label', pr.puncture || 'Level / Lokasi Tusukan');
      if (pr.regDrugPh) setPh('inp-tech-regdrug', pr.regDrugPh);
      document.getElementById('tech-reg-extra').classList.toggle('hidden', pr.kind !== 'reg');
    }
    // Ringkasan teknik untuk laporan
    function techDetailText(c) {
      const t = c.technique || {};
      const pr = TECH_PROFILES[t.type] || {};
      const parts = [];
      if (pr.kind === 'ga') {
        if (t.airway) parts.push(t.airway);
        if (t.vent) parts.push(t.vent);
      } else if (pr.kind === 'reg') {
        if (t.punctureSite) parts.push(t.punctureSite);
        if (t.needle) parts.push(t.needle);
        if (t.regDrug) parts.push('obat ' + t.regDrug);
        if (t.blockLevel) parts.push('blok ' + t.blockLevel);
      } else {
        if (t.airway) parts.push(t.airway);
        if (t.vent) parts.push(t.vent);
      }
      return t.type + (parts.length ? ' (' + parts.join('; ') + ')' : '');
    }

    // =========================================================================
    // MANUAL INPUT SUBMISSIONS WITH AUDIT TRAIL (createdBy + inputAt)
    // =========================================================================
    function copyPreviousVitalsToForm(prefix = 'v') {
      const c = getActiveCase();
      const last = c.vitals[c.vitals.length - 1];
      if (!last) {
        showToast('Belum ada nilai vital sebelumnya', 'error');
        return;
      }
      document.getElementById(`${prefix}-time`).value = nowHHMM();
      document.getElementById(`${prefix}-sbp`).value = last.sbp;
      document.getElementById(`${prefix}-dbp`).value = last.dbp;
      document.getElementById(`${prefix}-hr`).value = last.hr;
      document.getElementById(`${prefix}-spo2`).value = last.spo2;
      document.getElementById(`${prefix}-etco2`).value = last.etco2 || '';
      document.getElementById(`${prefix}-temp`).value = last.temp || '';
      showToast('Nilai vital sebelumnya disalin');
    }

    function submitInlineVital(e) {
      e.preventDefault();
      const ok = addVitalRecord(
        document.getElementById('v-time').value || nowHHMM(),
        document.getElementById('v-sbp').value,
        document.getElementById('v-dbp').value,
        document.getElementById('v-hr').value,
        document.getElementById('v-spo2').value,
        document.getElementById('v-etco2').value,
        document.getElementById('v-temp').value,
        document.getElementById('v-note').value
      );
      if (ok) {
        document.getElementById('v-note').value = '';
        document.getElementById('v-time').value = nowHHMM();
      }
    }

    function addVitalRecord(time, sbp, dbp, hr, spo2, etco2, temp, note) {
      if (!requireActiveCase()) return false;
      const c = getActiveCase();
      const rec = {
        time,
        sbp: parseNum(sbp),
        dbp: parseNum(dbp),
        hr: parseNum(hr),
        spo2: parseNum(spo2),
        etco2: optNum(etco2),
        temp: optNum(temp)
      };
      const err = validateVital(rec);
      if (err) {
        showToast(err, 'error');
        return false;
      }
      const audit = makeAuditMeta();
      c.vitals.push({
        id: makeId('v'),
        ts: Date.now(),
        ...rec,
        note: String(note || '').trim(),
        createdBy: audit.createdBy,
        inputAt: audit.inputAt
      });
      c.vitals.sort(cmpRec);
      c.lastVitalTimestamp = Date.now();
      saveState();
      refreshAllViews();
      showToast(`Vital ${time} dicatat oleh ${audit.createdBy}`);
      return true;
    }

    function fillDrugPreset(name, dose, unit, route, prefix = 'd') {
      document.getElementById(`${prefix}-name`).value = name;
      document.getElementById(`${prefix}-dose`).value = dose;
      document.getElementById(`${prefix}-unit`).value = unit;
      document.getElementById(`${prefix}-route`).value = route;
      document.getElementById(`${prefix}-time`).value = nowHHMM();
    }

    // Pengecekan sederhana (kecocokan teks) antara nama obat dan alergi yang tercatat.
    function checkAllergyConflict(name) {
      const c = getActiveCase();
      const allergy = String(c.patient.allergy || '').toLowerCase().trim();
      if (!allergy || allergy === 'tidak ada' || allergy === '-') return null;
      const drug = String(name || '').toLowerCase().trim();
      const firstWord = drug.split(/\s+/)[0] || '';
      const tokens = allergy.split(/[\/,;()+]|\bdan\b|\batau\b/).map(t => t.trim()).filter(t => t.length >= 4);
      return tokens.find(t => drug.includes(t) || (firstWord.length >= 4 && t.includes(firstWord))) || null;
    }

    function submitInlineDrug(e) {
      e.preventDefault();
      const ok = addDrugRecord(
        document.getElementById('d-time').value || nowHHMM(),
        document.getElementById('d-name').value,
        document.getElementById('d-dose').value,
        document.getElementById('d-unit').value,
        document.getElementById('d-route').value,
        document.getElementById('d-phase').value
      );
      if (ok) {
        document.getElementById('d-name').value = '';
        document.getElementById('d-dose').value = '';
      }
    }

    function addDrugRecord(time, name, dose, unit, route, phase, cat) {
      if (!requireActiveCase()) return false;
      const c = getActiveCase();
      const nm = String(name || '').trim();
      const dz = parseNum(dose);
      if (!TIME_RE.test(time || '')) { showToast('Jam tidak valid (format HH:MM)', 'error'); return false; }
      if (!nm) { showToast('Nama obat wajib diisi', 'error'); return false; }
      if (!Number.isFinite(dz) || dz <= 0) { showToast('Dosis harus berupa angka lebih dari 0', 'error'); return false; }
      const hit = checkAllergyConflict(nm);
      if (hit && !confirm(`⚠ ALERGI TERCATAT: "${c.patient.allergy}".\nObat "${nm}" mungkin terkait (${hit}).\n\nTetap catat obat ini?`)) {
        return false;
      }
      const audit = makeAuditMeta();
      const ph = DRUG_PHASES[phase] ? phase : 'intra';
      c.drugs.push({
        id: makeId('d'),
        ts: Date.now(),
        time,
        name: nm,
        dose: String(dz),
        unit,
        route,
        phase: ph,
        ...(cat ? { cat } : {}),
        createdBy: audit.createdBy,
        inputAt: audit.inputAt
      });
      // Pelumpuh otot dicatat => timer anestesi otomatis berjalan (hanya bila belum pernah dimulai)
      let autoTimer = false;
      if (isMuscleRelaxant(nm) && !c.timerStartedAt && !(c.timerSeconds > 0)) {
        c.timerSeconds = 0;
        c.timerStartedAt = Date.now();
        c.timerRunning = true;
        c.lastVitalTimestamp = Date.now();
        c.events.push({
          id: makeId('e'), ts: Date.now(), time,
          desc: `Timer anestesi mulai otomatis (pelumpuh otot: ${nm})`,
          createdBy: audit.createdBy, inputAt: audit.inputAt
        });
        touchMeta(c);
        autoTimer = true;
      }
      saveState();
      refreshAllViews();
      showToast(autoTimer ? `Obat ${nm} dicatat • Timer anestesi dimulai` : `Obat ${nm} dicatat (${audit.createdBy})`);
      return true;
    }


    // =========================================================================
    // ASUHAN KEPERAWATAN INTRA-ANESTESI — SDKI / SLKI / SIKI (PPNI)
    // =========================================================================
    const ASKEP_EVAL_LABEL = { belum: 'Belum teratasi', sebagian: 'Teratasi sebagian', teratasi: 'Teratasi' };

    const ASKEP_CATALOG = [
      { code: 'D.0001', label: 'Bersihan Jalan Napas Tidak Efektif', type: 'aktual', hint: 'mis. adanya jalan napas buatan, efek agen farmakologis (anestesi), hipersekresi',
        slki: { code: 'L.01001', label: 'Bersihan Jalan Napas', expect: 'meningkat', kriteria: ['Produksi sputum menurun', 'Suara napas tambahan (mengi/ronkhi) menurun', 'Frekuensi napas membaik', 'Pola napas membaik'] },
        siki: [
          { code: 'I.01011', label: 'Manajemen Jalan Napas', tindakan: ['Monitor pola napas, bunyi napas, dan sputum', 'Pertahankan kepatenan jalan napas (head-tilt/chin-lift/jaw-thrust)', 'Lakukan penghisapan (suction) bila sekret meningkat', 'Sediakan suction aktif di dekat meja operasi', 'Berikan oksigen sesuai kebutuhan'] },
          { code: 'I.01014', label: 'Pemantauan Respirasi', tindakan: ['Monitor frekuensi, irama, dan kedalaman napas', 'Monitor SpO₂ dan EtCO₂', 'Auskultasi bunyi napas', 'Monitor tekanan cuff / posisi jalan napas buatan'] }
        ] },
      { code: 'D.0005', label: 'Pola Napas Tidak Efektif', type: 'aktual', hint: 'mis. depresi pusat pernapasan, efek agen farmakologis, hambatan upaya napas',
        slki: { code: 'L.01004', label: 'Pola Napas', expect: 'membaik', kriteria: ['Frekuensi napas membaik', 'Kedalaman napas membaik', 'Penggunaan otot bantu napas menurun', 'Dispnea menurun'] },
        siki: [
          { code: 'I.01014', label: 'Pemantauan Respirasi', tindakan: ['Monitor frekuensi, irama, dan kedalaman napas', 'Monitor SpO₂ dan EtCO₂', 'Monitor adanya sumbatan jalan napas', 'Dokumentasikan hasil pemantauan'] },
          { code: 'I.01011', label: 'Manajemen Jalan Napas', tindakan: ['Pertahankan kepatenan jalan napas', 'Posisikan pasien untuk memaksimalkan ventilasi', 'Berikan oksigen sesuai kebutuhan', 'Kolaborasi bantuan ventilasi bila perlu'] }
        ] },
      { code: 'D.0006', label: 'Risiko Aspirasi', type: 'risiko', hint: 'mis. efek agen farmakologis, penurunan kesadaran, peningkatan residu lambung',
        slki: { code: 'L.01006', label: 'Tingkat Aspirasi', expect: 'menurun', kriteria: ['Tingkat kesadaran meningkat', 'Kemampuan menelan meningkat', 'Dispnea menurun'] },
        siki: [
          { code: 'I.01018', label: 'Pencegahan Aspirasi', tindakan: ['Monitor tingkat kesadaran, refleks batuk/muntah', 'Pastikan status puasa sesuai standar', 'Posisikan sesuai kebutuhan saat induksi dan ekstubasi', 'Siapkan suction aktif'] },
          { code: 'I.01011', label: 'Manajemen Jalan Napas', tindakan: ['Pertahankan kepatenan jalan napas', 'Lakukan suction bila ada sekret/isi lambung', 'Monitor bunyi napas'] }
        ] },
      { code: 'D.0012', label: 'Risiko Perdarahan', type: 'risiko', hint: 'mis. tindakan pembedahan, efek agen farmakologis, gangguan koagulasi',
        slki: { code: 'L.02017', label: 'Tingkat Perdarahan', expect: 'menurun', kriteria: ['Hemoglobin membaik', 'Hematokrit membaik', 'Tekanan darah membaik', 'Denyut nadi membaik'] },
        siki: [
          { code: 'I.02067', label: 'Pencegahan Perdarahan', tindakan: ['Monitor tanda dan gejala perdarahan', 'Monitor Hb/Hct sebelum dan sesudah kehilangan darah', 'Catat volume perdarahan (EBL) secara berkala', 'Kolaborasi pemberian produk darah / obat pengontrol perdarahan bila perlu'] },
          { code: 'I.02060', label: 'Pemantauan Tanda Vital', tindakan: ['Monitor tekanan darah dan nadi berkala', 'Dokumentasikan hasil pemantauan', 'Laporkan ke dokter anestesi bila di luar rentang'] }
        ] },
      { code: 'D.0023', label: 'Hipovolemia', type: 'aktual', hint: 'mis. kehilangan cairan aktif (perdarahan), kekurangan intake cairan',
        slki: { code: 'L.03028', label: 'Status Cairan', expect: 'membaik', kriteria: ['Frekuensi nadi membaik', 'Tekanan darah membaik', 'Turgor kulit membaik', 'Output urine membaik'] },
        siki: [
          { code: 'I.03116', label: 'Manajemen Hipovolemia', tindakan: ['Monitor tanda hipovolemia (nadi meningkat, TD menurun, urine menurun)', 'Berikan cairan intravena sesuai instruksi', 'Hitung kebutuhan cairan dan catat balans', 'Kolaborasi pemberian produk darah bila perlu'] },
          { code: 'I.03098', label: 'Manajemen Cairan', tindakan: ['Monitor status hidrasi dan hemodinamik', 'Catat intake-output dan hitung balans cairan', 'Monitor produksi urine'] }
        ] },
      { code: 'D.0036', label: 'Risiko Ketidakseimbangan Cairan', type: 'risiko', hint: 'mis. prosedur pembedahan mayor, trauma/perdarahan',
        slki: { code: 'L.03020', label: 'Keseimbangan Cairan', expect: 'meningkat', kriteria: ['Haluaran urin meningkat', 'Tekanan darah membaik', 'Frekuensi nadi membaik', 'Turgor kulit membaik'] },
        siki: [
          { code: 'I.03098', label: 'Manajemen Cairan', tindakan: ['Monitor status hidrasi, tekanan darah, dan nadi', 'Catat intake-output dan hitung balans cairan', 'Berikan cairan intravena sesuai kebutuhan', 'Monitor produksi urine'] }
        ] },
      { code: 'D.0141', label: 'Risiko Hipotermia Perioperatif', type: 'risiko', hint: 'mis. prosedur pembedahan, anestesi umum, suhu ruangan rendah',
        slki: { code: 'L.14134', label: 'Termoregulasi', expect: 'membaik', kriteria: ['Menggigil menurun', 'Suhu tubuh membaik', 'Suhu kulit membaik', 'Pucat menurun'] },
        siki: [
          { code: 'I.14507', label: 'Manajemen Hipotermia', tindakan: ['Monitor suhu tubuh berkala', 'Hangatkan pasien (selimut, forced-air warmer)', 'Hangatkan cairan intravena dan irigasi', 'Selimuti area tubuh yang tidak dioperasi'] },
          { code: 'I.14578', label: 'Regulasi Temperatur', tindakan: ['Monitor suhu tubuh pasien', 'Pasang alat pemantau suhu kontinu bila perlu', 'Pertahankan suhu ruang operasi sesuai standar'] }
        ] },
      { code: 'D.0077', label: 'Nyeri Akut', type: 'aktual', hint: 'mis. agen pencedera fisik (prosedur operasi)',
        slki: { code: 'L.08066', label: 'Tingkat Nyeri', expect: 'menurun', kriteria: ['Keluhan nyeri menurun', 'Meringis menurun', 'Gelisah menurun', 'Frekuensi nadi membaik', 'Tekanan darah membaik'] },
        siki: [
          { code: 'I.08238', label: 'Manajemen Nyeri', tindakan: ['Identifikasi lokasi, karakteristik, dan intensitas nyeri', 'Monitor respons hemodinamik terhadap nyeri', 'Kolaborasi pemberian analgesik sesuai instruksi dokter anestesi', 'Fasilitasi posisi nyaman'] }
        ] },
      { code: 'D.0080', label: 'Ansietas', type: 'aktual', hint: 'mis. krisis situasional, kurang terpapar informasi tentang prosedur',
        slki: { code: 'L.09093', label: 'Tingkat Ansietas', expect: 'menurun', kriteria: ['Verbalisasi khawatir menurun', 'Perilaku gelisah menurun', 'Perilaku tegang menurun', 'Frekuensi nadi menurun', 'Tekanan darah menurun'] },
        siki: [
          { code: 'I.09314', label: 'Reduksi Ansietas', tindakan: ['Identifikasi tingkat ansietas', 'Temani pasien saat induksi dan ciptakan suasana terapeutik', 'Jelaskan prosedur dan sensasi yang akan dialami', 'Ajarkan teknik relaksasi bila perlu'] }
        ] },
      { code: 'D.0142', label: 'Risiko Infeksi', type: 'risiko', hint: 'mis. tindakan invasif, prosedur pembedahan',
        slki: { code: 'L.14137', label: 'Tingkat Infeksi', expect: 'menurun', kriteria: ['Kebersihan tangan meningkat', 'Demam menurun', 'Kemerahan menurun', 'Nyeri menurun'] },
        siki: [
          { code: 'I.14539', label: 'Pencegahan Infeksi', tindakan: ['Pertahankan teknik aseptik pada pemasangan akses/alat invasif', 'Cuci tangan sebelum dan sesudah kontak dengan pasien', 'Pastikan antibiotik profilaksis diberikan sesuai indikasi', 'Monitor tanda infeksi lokal pada lokasi akses'] }
        ] },
      { code: 'D.0143', label: 'Risiko Jatuh', type: 'risiko', hint: 'mis. efek anestesi / penurunan kesadaran saat transfer pasien',
        slki: { code: 'L.14138', label: 'Tingkat Jatuh', expect: 'menurun', kriteria: ['Jatuh dari tempat tidur menurun'] },
        siki: [
          { code: 'I.14540', label: 'Pencegahan Jatuh', tindakan: ['Pasang pengaman samping (side rail) dan sabuk pengaman meja operasi', 'Kunci roda brankar/meja operasi saat transfer', 'Libatkan tim saat memindahkan pasien'] }
        ] },
      { code: 'D.0136', label: 'Risiko Cedera', type: 'risiko', hint: 'mis. posisi operasi, tekanan pada titik tumpu, penggunaan diatermi',
        slki: { code: 'L.14136', label: 'Tingkat Cedera', expect: 'menurun', kriteria: ['Kejadian cedera menurun', 'Luka/lecet menurun'] },
        siki: [
          { code: 'I.14537', label: 'Pencegahan Cedera', tindakan: ['Atur posisi pasien dan beri bantalan pada titik tekan', 'Lindungi mata (eye tape / pelumas)', 'Periksa posisi ekstremitas dan akses secara berkala', 'Pasang plat netral diatermi dengan benar'] }
        ] }
    ];

    function askepFillSelect() {
      const sel = document.getElementById('ak-dx');
      if (!sel || sel.options.length) return;
      sel.innerHTML = '<option value="">— Pilih diagnosis —</option>' +
        ASKEP_CATALOG.map((d, i) => `<option value="${i}">${esc(d.code)} • ${esc(d.label)}</option>`).join('') +
        '<option value="custom">Diagnosis lain (isi manual)</option>';
    }

    function askepSelectDx(val) {
      const box = document.getElementById('ak-detail');
      const btn = document.getElementById('ak-submit');
      const cls = 'w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-sm';
      const lbl = 'block text-xs font-semibold text-slate-600 dark:text-slate-400 mb-1';
      if (val === '') { box.innerHTML = ''; btn.classList.add('hidden'); return; }
      btn.classList.remove('hidden');
      document.getElementById('ak-time').value = nowHHMM();

      if (val === 'custom') {
        box.innerHTML = `
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div><label class="${lbl}">Kode SDKI</label><input id="ak-m-dxcode" placeholder="D.0000" class="${cls} font-mono"></div>
            <div class="sm:col-span-2"><label class="${lbl}">Nama diagnosis</label><input id="ak-m-dxlabel" class="${cls}"></div>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div><label class="${lbl}">Berhubungan dengan / faktor risiko</label><input id="ak-etiologi" class="${cls}"></div>
            <div><label class="${lbl}">Tanda & gejala / data pendukung</label><input id="ak-tanda" class="${cls}"></div>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div><label class="${lbl}">Kode SLKI</label><input id="ak-m-slkicode" placeholder="L.00000" class="${cls} font-mono"></div>
            <div class="sm:col-span-2"><label class="${lbl}">Luaran (SLKI) & ekspektasi</label><input id="ak-m-slkilabel" placeholder="mis. Tingkat nyeri menurun" class="${cls}"></div>
          </div>
          <div><label class="${lbl}">Kriteria hasil (satu per baris)</label><textarea id="ak-m-kriteria" rows="2" class="${cls}"></textarea></div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div><label class="${lbl}">Kode SIKI</label><input id="ak-m-sikicode" placeholder="I.00000" class="${cls} font-mono"></div>
            <div class="sm:col-span-2"><label class="${lbl}">Intervensi (SIKI)</label><input id="ak-m-sikilabel" class="${cls}"></div>
          </div>
          <div><label class="${lbl}">Tindakan yang dilakukan (satu per baris)</label><textarea id="ak-m-tindakan" rows="3" class="${cls}"></textarea></div>`;
        return;
      }

      const dx = ASKEP_CATALOG[Number(val)];
      const risk = dx.type === 'risiko';
      box.innerHTML = `
        <div class="p-2.5 rounded-xl bg-cyan-50 dark:bg-cyan-950/30 border border-cyan-200 dark:border-cyan-900/60 text-xs">
          <span class="font-mono font-extrabold text-cyan-800 dark:text-cyan-300">${esc(dx.code)}</span>
          <span class="font-bold">${esc(dx.label)}</span>
          <span class="ml-1 px-1.5 py-0.5 rounded bg-white dark:bg-slate-800 text-[10px] font-bold">${risk ? 'Risiko' : 'Aktual'}</span>
        </div>
        <div class="grid grid-cols-1 ${risk ? '' : 'sm:grid-cols-2'} gap-3">
          <div><label class="${lbl}">${risk ? 'Dibuktikan dengan (faktor risiko)' : 'Berhubungan dengan (penyebab)'}</label>
            <input id="ak-etiologi" placeholder="${esc(dx.hint)}" class="${cls}"></div>
          ${risk ? '' : `<div><label class="${lbl}">Dibuktikan dengan (tanda & gejala)</label><input id="ak-tanda" class="${cls}"></div>`}
        </div>
        <div class="p-3 rounded-xl border border-slate-200 dark:border-slate-700 space-y-2">
          <div class="text-xs font-extrabold">Luaran (SLKI) <span class="font-mono text-teal-700 dark:text-teal-300">${esc(dx.slki.code)}</span> — ${esc(dx.slki.label)} ${esc(dx.slki.expect)}</div>
          <div class="text-[11px] text-slate-500 dark:text-slate-400">Kriteria hasil yang ditargetkan:</div>
          ${dx.slki.kriteria.map((k, i) => `<label class="flex items-start gap-2 text-xs"><input type="checkbox" data-ak-k="${i}" checked class="mt-0.5 w-4 h-4 accent-teal-600"><span>${esc(k)}</span></label>`).join('')}
        </div>
        ${dx.siki.map((si, sIdx) => `
          <div class="p-3 rounded-xl border border-slate-200 dark:border-slate-700 space-y-2">
            <div class="flex items-center justify-between gap-2">
              <div class="text-xs font-extrabold">Intervensi (SIKI) <span class="font-mono text-indigo-700 dark:text-indigo-300">${esc(si.code)}</span> — ${esc(si.label)}</div>
              <button type="button" onclick="askepToggleAll(${sIdx})" class="px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-[10px] font-bold shrink-0">Pilih semua</button>
            </div>
            ${si.tindakan.map((t, tIdx) => `<label class="flex items-start gap-2 text-xs"><input type="checkbox" data-ak-t="${sIdx}:${tIdx}" class="mt-0.5 w-4 h-4 accent-indigo-600"><span>${esc(t)}</span></label>`).join('')}
          </div>`).join('')}`;
    }

    function askepToggleAll(sIdx) {
      const boxes = [...document.querySelectorAll(`#ak-detail input[data-ak-t^="${sIdx}:"]`)];
      const all = boxes.every(b => b.checked);
      boxes.forEach(b => { b.checked = !all; });
    }

    function submitAskep(e) {
      e.preventDefault();
      if (!requireActiveCase()) return;
      const c = getActiveCase();
      const sel = document.getElementById('ak-dx').value;
      const val = id => (document.getElementById(id)?.value || '').trim();
      const time = document.getElementById('ak-time').value || nowHHMM();
      if (!TIME_RE.test(time)) { showToast('Jam tidak valid (format HH:MM)', 'error'); return; }
      if (sel === '') { showToast('Pilih diagnosis keperawatan dulu', 'error'); return; }
      const lines = t => String(t || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean);
      let rec;
      if (sel === 'custom') {
        if (!val('ak-m-dxlabel')) { showToast('Nama diagnosis wajib diisi', 'error'); return; }
        const tind = lines(document.getElementById('ak-m-tindakan').value);
        if (!tind.length) { showToast('Isi minimal satu tindakan keperawatan', 'error'); return; }
        rec = {
          dxCode: val('ak-m-dxcode'), dxLabel: val('ak-m-dxlabel'), dxType: 'manual',
          slkiCode: val('ak-m-slkicode'), slkiLabel: val('ak-m-slkilabel'),
          kriteria: lines(document.getElementById('ak-m-kriteria').value),
          siki: [{ code: val('ak-m-sikicode'), label: val('ak-m-sikilabel'), tindakan: tind }]
        };
      } else {
        const dx = ASKEP_CATALOG[Number(sel)];
        const kriteria = [...document.querySelectorAll('#ak-detail input[data-ak-k]:checked')].map(b => dx.slki.kriteria[Number(b.dataset.akK)]);
        const siki = dx.siki.map((si, sIdx) => ({
          code: si.code, label: si.label,
          tindakan: [...document.querySelectorAll(`#ak-detail input[data-ak-t^="${sIdx}:"]:checked`)].map(b => si.tindakan[Number(b.dataset.akT.split(':')[1])])
        })).filter(x => x.tindakan.length);
        if (!siki.length) { showToast('Pilih minimal satu tindakan keperawatan (SIKI)', 'error'); return; }
        rec = {
          dxCode: dx.code, dxLabel: dx.label, dxType: dx.type,
          slkiCode: dx.slki.code, slkiLabel: `${dx.slki.label} ${dx.slki.expect}`,
          kriteria, siki
        };
      }
      const audit = makeAuditMeta();
      (c.askep = c.askep || []).push({
        id: makeId('ak'), ts: Date.now(), time,
        ...rec,
        etiologi: val('ak-etiologi'), tanda: val('ak-tanda'),
        evaluasi: 'belum', evalNote: '',
        createdBy: audit.createdBy, inputAt: audit.inputAt
      });
      touchMeta(c);
      saveState();
      document.getElementById('ak-dx').value = '';
      askepSelectDx('');
      refreshAllViews();
      showToast(`Asuhan keperawatan dicatat (${audit.createdBy})`);
    }

    function setAskepEval(id, field, value) {
      const c = getActiveCase();
      const r = (c.askep || []).find(x => x.id === id);
      if (!r) return;
      if ((r[field] || '') === value) return;
      r[field] = value;
      const audit = makeAuditMeta();
      r.editedBy = audit.createdBy;
      r.editedAt = audit.inputAt;
      r.updatedAt = Date.now();
      saveState();
      if (field === 'evaluasi') { renderAskep(); showToast('Evaluasi diperbarui: ' + ASKEP_EVAL_LABEL[value]); }
    }

    function renderAskep() {
      askepFillSelect();
      const list = document.getElementById('askep-list');
      if (!list) return;
      const c = getActiveCase();
      const items = (c.askep || []).slice().sort((a, b) => cmpRec(b, a));
      const cnt = document.getElementById('askep-count');
      if (cnt) cnt.textContent = `${items.length} diagnosis`;
      if (!items.length) {
        list.innerHTML = '<div class="py-6 text-center text-xs text-slate-400">Belum ada asuhan keperawatan tercatat untuk pasien ini.</div>';
        return;
      }
      const evalCls = { belum: 'bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-300', sebagian: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300', teratasi: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300' };
      list.innerHTML = items.map(a => `
        <div class="p-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/60 dark:bg-ok-elevated/60 space-y-2">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0">
              <div class="text-xs"><span class="font-mono font-extrabold text-cyan-800 dark:text-cyan-300">${esc(a.dxCode || '-')}</span> <span class="font-extrabold">${esc(a.dxLabel)}</span></div>
              <div class="text-[10px] font-mono text-slate-500 dark:text-slate-400">${esc(a.time)} • ${esc(a.createdBy || '')} (${esc(a.inputAt || '')})${a.editedBy ? ' • evaluasi: ' + esc(a.editedBy) + ' (' + esc(a.editedAt || '') + ')' : ''}</div>
            </div>
            <div class="flex items-center gap-1 shrink-0">
              <span class="px-2 py-0.5 rounded-md text-[10px] font-extrabold ${evalCls[a.evaluasi] || evalCls.belum}">${esc(ASKEP_EVAL_LABEL[a.evaluasi] || ASKEP_EVAL_LABEL.belum)}</span>
              <button onclick="deleteLogItem('askep', '${esc(a.id)}')" class="text-rose-500 font-bold px-1" aria-label="Hapus">✕</button>
            </div>
          </div>
          ${(a.etiologi || a.tanda) ? `<div class="text-[11px] text-slate-600 dark:text-slate-300">${a.etiologi ? `<strong>${a.dxType === 'risiko' ? 'Faktor risiko' : 'Penyebab'}:</strong> ${esc(a.etiologi)}` : ''}${a.tanda ? ` • <strong>Tanda/gejala:</strong> ${esc(a.tanda)}` : ''}</div>` : ''}
          <div class="text-[11px]"><strong>SLKI</strong> <span class="font-mono">${esc(a.slkiCode || '-')}</span> ${esc(a.slkiLabel || '')}
            ${(a.kriteria || []).length ? `<ul class="list-disc pl-4 text-slate-600 dark:text-slate-300">${a.kriteria.map(k => `<li>${esc(k)}</li>`).join('')}</ul>` : ''}</div>
          <div class="text-[11px] space-y-1">${(a.siki || []).map(si => `<div><strong>SIKI</strong> <span class="font-mono">${esc(si.code || '-')}</span> ${esc(si.label || '')}
            <ul class="list-disc pl-4 text-slate-600 dark:text-slate-300">${(si.tindakan || []).map(t => `<li>${esc(t)}</li>`).join('')}</ul></div>`).join('')}</div>
          <div class="flex flex-col sm:flex-row gap-2 pt-1">
            <select onchange="setAskepEval('${esc(a.id)}', 'evaluasi', this.value)" aria-label="Evaluasi" class="px-2.5 py-1.5 rounded-xl bg-white dark:bg-ok-surface border border-slate-200 dark:border-slate-700 text-xs font-bold">
              ${Object.keys(ASKEP_EVAL_LABEL).map(k => `<option value="${k}" ${(a.evaluasi || 'belum') === k ? 'selected' : ''}>Evaluasi: ${ASKEP_EVAL_LABEL[k]}</option>`).join('')}
            </select>
            <input type="text" value="${esc(a.evalNote || '')}" placeholder="Catatan evaluasi (opsional)" onchange="setAskepEval('${esc(a.id)}', 'evalNote', this.value.trim())" class="flex-1 min-w-0 px-2.5 py-1.5 rounded-xl bg-white dark:bg-ok-surface border border-slate-200 dark:border-slate-700 text-xs">
          </div>
        </div>`).join('');
    }

    // =========================================================================
    // ANTIBIOTIK PROFILAKSIS
    // =========================================================================
    function nowHHMMForInput() { return nowHHMM(); }

    function toggleAbxFields() {
      const st = document.getElementById('abx-status').value;
      document.getElementById('abx-given-fields').classList.toggle('hidden', st !== 'given');
      document.getElementById('abx-note-fields').classList.toggle('hidden', st === 'given');
      const n = document.getElementById('abx-note');
      n.placeholder = st === 'none' ? 'Alasan tidak diberikan (wajib)' : (st === 'prior' ? 'Nama, dosis & jam pemberian sebelumnya' : 'Keterangan (opsional)');
    }

    function fillAbxPreset(name, dose, unit) {
      document.getElementById('abx-name').value = name;
      document.getElementById('abx-dose').value = dose;
      document.getElementById('abx-unit').value = unit;
      document.getElementById('abx-time').value = nowHHMM();
    }

    function submitAntibiotic(e) {
      e.preventDefault();
      if (!requireActiveCase()) return;
      const st = document.getElementById('abx-status').value;
      if (st === 'given') {
        const ok = addDrugRecord(
          document.getElementById('abx-time').value || nowHHMM(),
          document.getElementById('abx-name').value,
          document.getElementById('abx-dose').value,
          document.getElementById('abx-unit').value,
          document.getElementById('abx-route').value,
          document.getElementById('abx-phase').value,
          'antibiotik'
        );
        if (ok) { document.getElementById('abx-name').value = ''; document.getElementById('abx-dose').value = ''; }
      } else {
        const label = { prior: 'Sudah diberikan sebelum masuk OK', none: 'Tidak diberikan', na: 'Tidak diindikasikan' }[st];
        const note = document.getElementById('abx-note').value.trim();
        if (st === 'none' && !note) { showToast('Alasan tidak diberikan wajib diisi', 'error'); return; }
        const ok = addEventRecord(document.getElementById('abx-note-time').value || nowHHMM(),
          `Antibiotik profilaksis: ${label}${note ? ' — ' + note : ''}`, 'antibiotik');
        if (ok) document.getElementById('abx-note').value = '';
      }
    }

    function renderAbxCard() {
      const box = document.getElementById('abx-summary');
      const badge = document.getElementById('abx-badge');
      if (!box || !badge) return;
      const c = getActiveCase();
      const given = (c.drugs || []).filter(d => d.cat === 'antibiotik').sort(cmpRec);
      const notes = (c.events || []).filter(e => e.cat === 'antibiotik').sort(cmpRec);
      const incision = (c.events || []).filter(e => e.cat !== 'antibiotik' && /insisi|incision/i.test(e.desc || '')).sort(cmpRec)[0];

      const setBadge = (txt, cls) => { badge.textContent = txt; badge.className = 'px-2 py-0.5 rounded-md text-[10px] font-extrabold ' + cls; };
      if (given.length) setBadge('Diberikan', 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300');
      else if (notes.length) setBadge('Tercatat', 'bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300');
      else setBadge('Belum dicatat', 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300');

      const rows = [];
      given.forEach(d => {
        let timing = '';
        if (incision) {
          const a = recEpoch(d), b = recEpoch(incision);
          if (a !== null && b !== null) {
            const m = Math.round((b - a) / 60000);
            if (m >= 0) timing = `<span class="${m > 60 ? 'text-amber-600 dark:text-amber-400 font-bold' : 'text-emerald-600 dark:text-emerald-400 font-bold'}">${m} menit sebelum insisi${m > 60 ? ' (lebih dari 60 menit)' : ''}</span>`;
            else timing = `<span class="text-amber-600 dark:text-amber-400 font-bold">${-m} menit setelah insisi</span>`;
          }
        } else {
          timing = '<span class="text-slate-400">jam insisi belum tercatat di Kejadian</span>';
        }
        rows.push(`<div class="p-2 rounded-xl bg-fuchsia-50/70 dark:bg-fuchsia-950/30 border border-fuchsia-200/70 dark:border-fuchsia-900/60 text-xs flex items-start justify-between gap-2">
          <div class="min-w-0"><div class="font-bold">${esc(d.name)} ${esc(d.dose)} ${esc(d.unit)} <span class="font-medium text-slate-500">• ${esc(d.route || '')} • ${esc(DRUG_PHASES[d.phase] || '')}</span></div>
          <div class="text-[11px] text-slate-500 dark:text-slate-400"><span class="font-mono">${esc(d.time)}</span> • ${timing}</div></div>
          <button onclick="deleteLogItem('obat', '${esc(d.id)}')" class="text-rose-500 font-bold px-1 shrink-0" aria-label="Hapus">✕</button></div>`);
      });
      notes.forEach(n => {
        rows.push(`<div class="p-2 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-xs flex items-start justify-between gap-2">
          <div class="min-w-0"><span class="font-mono font-bold">${esc(n.time)}</span> ${esc(n.desc)}</div>
          <button onclick="deleteLogItem('kejadian', '${esc(n.id)}')" class="text-rose-500 font-bold px-1 shrink-0" aria-label="Hapus">✕</button></div>`);
      });
      if (!rows.length) rows.push('<div class="text-[11px] text-slate-400">Catat pemberian, atau alasan bila tidak diberikan. Umumnya diberikan ≤ 60 menit sebelum insisi — ikuti protokol RS.</div>');
      box.innerHTML = rows.join('');
    }

    function fillFluidPreset(dir, name, vol, prefix = 'f') {
      document.getElementById(`${prefix}-dir`).value = dir;
      document.getElementById(`${prefix}-name`).value = name;
      document.getElementById(`${prefix}-vol`).value = vol;
      document.getElementById(`${prefix}-time`).value = nowHHMM();
    }

    function submitInlineFluid(e) {
      e.preventDefault();
      const ok = addFluidRecord(
        document.getElementById('f-time').value || nowHHMM(),
        document.getElementById('f-dir').value,
        document.getElementById('f-name').value,
        document.getElementById('f-vol').value
      );
      if (ok) {
        document.getElementById('f-name').value = '';
        document.getElementById('f-vol').value = '';
      }
    }

    function addFluidRecord(time, dir, name, vol) {
      if (!requireActiveCase()) return false;
      const c = getActiveCase();
      const nm = String(name || '').trim();
      const v = parseNum(vol);
      if (!TIME_RE.test(time || '')) { showToast('Jam tidak valid (format HH:MM)', 'error'); return false; }
      if (!['IN', 'EBL', 'URINE'].includes(dir)) { showToast('Jenis cairan tidak valid', 'error'); return false; }
      if (!nm) { showToast('Jenis cairan wajib diisi', 'error'); return false; }
      if (!Number.isFinite(v) || v <= 0 || v > 20000) { showToast('Volume harus angka 1–20000 mL', 'error'); return false; }
      const audit = makeAuditMeta();
      c.fluids.push({
        id: makeId('f'),
        ts: Date.now(),
        time,
        dir,
        name: nm,
        vol: v,
        createdBy: audit.createdBy,
        inputAt: audit.inputAt
      });
      saveState();
      refreshAllViews();
      showToast(`Cairan dicatat (${audit.createdBy})`);
      return true;
    }

    function fillEventPreset(desc, prefix = 'e') {
      document.getElementById(`${prefix}-desc`).value = desc;
      document.getElementById(`${prefix}-time`).value = nowHHMM();
    }

    function submitInlineEvent(e) {
      e.preventDefault();
      const ok = addEventRecord(
        document.getElementById('e-time').value || nowHHMM(),
        document.getElementById('e-desc').value
      );
      if (ok) document.getElementById('e-desc').value = '';
    }

    function addEventRecord(time, desc, cat) {
      if (!requireActiveCase()) return false;
      const c = getActiveCase();
      const d = String(desc || '').trim();
      if (!TIME_RE.test(time || '')) { showToast('Jam tidak valid (format HH:MM)', 'error'); return false; }
      if (!d) { showToast('Uraian kejadian wajib diisi', 'error'); return false; }
      const audit = makeAuditMeta();
      c.events.push({
        id: makeId('e'),
        ts: Date.now(),
        time,
        desc: d,
        ...(cat ? { cat } : {}),
        createdBy: audit.createdBy,
        inputAt: audit.inputAt
      });
      saveState();
      refreshAllViews();
      showToast(`Kejadian dicatat (${audit.createdBy})`);
      return true;
    }

    // =========================================================================
    // SVG HEMODYNAMIC TREND CHART
    // =========================================================================
    function renderSvgChart() {
      const c = getActiveCase();
      const container = document.getElementById('intra-svg-chart-container');
      const vitals = c.vitals.filter(v => [v.sbp, v.dbp, v.hr, v.spo2].every(x => typeof x === 'number' && Number.isFinite(x)));

      if (!vitals || vitals.length === 0) {
        container.innerHTML = `<div class="text-xs text-slate-400 py-8 text-center">Belum ada data vital sign untuk digambar.</div>`;
        return;
      }

      const w = Math.max(540, vitals.length * 76 + 70);
      const h = 210;
      const padL = 42, padR = 24, padT = 18, padB = 32;
      const plotW = w - padL - padR;
      const plotH = h - padT - padB;
      const minVal = 40, maxVal = 200;

      const yScale = val => {
        const clamped = Math.max(minVal, Math.min(maxVal, val));
        return padT + plotH - ((clamped - minVal) / (maxVal - minVal)) * plotH;
      };
      const xScale = idx => {
        if (vitals.length === 1) return padL + plotW / 2;
        return padL + (idx / (vitals.length - 1)) * plotW;
      };

      const gridColor = state.darkMode ? '#1e293b' : '#e2e8f0';
      const textColor = state.darkMode ? '#94a3b8' : '#64748b';

      let gridLines = '';
      [40, 80, 120, 160, 200].forEach(val => {
        const y = yScale(val);
        gridLines += `
          <line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="${gridColor}" stroke-width="1" />
          <text x="${padL - 6}" y="${y + 3}" text-anchor="end" fill="${textColor}" font-size="10" font-family="JetBrains Mono">${val}</text>
        `;
      });

      let hrPoints = [];
      let spo2Points = [];
      let markers = '';

      vitals.forEach((v, i) => {
        const x = xScale(i);
        const ySbp = yScale(v.sbp);
        const yDbp = yScale(v.dbp);
        const yHr = yScale(v.hr);
        const ySpo2 = yScale(v.spo2);

        hrPoints.push(`${x},${yHr}`);
        spo2Points.push(`${x},${ySpo2}`);

        markers += `
          <line x1="${x}" y1="${ySbp}" x2="${x}" y2="${yDbp}" stroke="#f43f5e" stroke-width="1.8" stroke-dasharray="2,2" />
          <polygon points="${x - 5},${ySbp - 4} ${x + 5},${ySbp - 4} ${x},${ySbp + 3}" fill="#f43f5e" />
          <polygon points="${x - 5},${yDbp + 4} ${x + 5},${yDbp + 4} ${x},${yDbp - 3}" fill="#f43f5e" />
          <circle cx="${x}" cy="${yHr}" r="4" fill="#10b981" />
          <text x="${x}" y="${h - 10}" text-anchor="middle" fill="${textColor}" font-size="10" font-family="JetBrains Mono">${esc(v.time)}</text>
        `;
      });

      const hrLine = hrPoints.length > 1 ? `<polyline fill="none" stroke="#10b981" stroke-width="2" points="${hrPoints.join(' ')}" />` : '';
      const spo2Line = spo2Points.length > 1 ? `<polyline fill="none" stroke="#0ea5e9" stroke-width="1.5" stroke-dasharray="4,3" points="${spo2Points.join(' ')}" />` : '';

      container.innerHTML = `
        <svg viewBox="0 0 ${w} ${h}" class="w-full h-52 select-none">
          ${gridLines}
          ${spo2Line}
          ${hrLine}
          ${markers}
        </svg>
      `;
    }

    function renderMiniLog() {
      const c = getActiveCase();
      const all = buildUnifiedTimeline(c).slice(0, 5);
      const container = document.getElementById('intra-mini-log');
      if (all.length === 0) {
        container.innerHTML = `<div class="py-4 text-center text-xs text-slate-400">Belum ada catatan pada kasus ini.</div>`;
        return;
      }
      container.innerHTML = all.map(item => `
        <div class="py-2 flex items-center justify-between gap-2 text-xs">
          <div class="flex items-center gap-2 min-w-0">
            <span class="font-mono font-bold text-slate-500 dark:text-slate-400 tabular-nums shrink-0">${esc(item.time)}</span>
            <span class="px-1.5 py-0.5 rounded text-[10px] font-bold shrink-0 ${item.badgeClass}">${esc(item.badge)}</span>
            <span class="font-medium text-slate-800 dark:text-slate-200 truncate">${esc(item.title)}</span>
          </div>
          <span class="text-[10px] text-slate-400 shrink-0 tabular-nums font-mono">${esc(item.createdBy)} • ${esc(item.inputAt)}</span>
        </div>
      `).join('');
    }

    // =========================================================================
    // MENU 2: PACU (SBAR + ALDRETE / STEWARD / BROMAGE)
    // =========================================================================
    const PACU_SCALES = {
      aldrete: {
        name: 'Modified Aldrete Score',
        targetText: 'Layak pindah ruangan bila skor ≥ 9',
        isReady: score => score >= 9,
        criteria: [
          { id: 'act', label: 'Aktivitas Motorik', opts: [{ v: 2, t: '2 — Gerak 4 ekstremitas' }, { v: 1, t: '1 — Gerak 2 ekstremitas' }, { v: 0, t: '0 — Tidak bergerak' }] },
          { id: 'resp', label: 'Respirasi', opts: [{ v: 2, t: '2 — Napas dalam & batuk bebas' }, { v: 1, t: '1 — Dispnea / napas dangkal' }, { v: 0, t: '0 — Apnea' }] },
          { id: 'circ', label: 'Sirkulasi (TD)', opts: [{ v: 2, t: '2 — TD ± 20% pra-anestesi' }, { v: 1, t: '1 — TD ± 20–50% pra-anestesi' }, { v: 0, t: '0 — TD > 50% pra-anestesi' }] },
          { id: 'cons', label: 'Kesadaran', opts: [{ v: 2, t: '2 — Sadar penuh' }, { v: 1, t: '1 — Bangun bila dipanggil' }, { v: 0, t: '0 — Tidak ada respons' }] },
          { id: 'spo2', label: 'Saturasi O₂', opts: [{ v: 2, t: '2 — SpO₂ > 92% udara ruang' }, { v: 1, t: '1 — Butuh O₂ agar SpO₂ > 90%' }, { v: 0, t: '0 — SpO₂ < 90% dengan O₂' }] }
        ]
      },
      steward: {
        name: 'Steward Score (Pediatrik)',
        targetText: 'Layak pindah ruangan bila skor ≥ 5',
        isReady: score => score >= 5,
        criteria: [
          { id: 'cons', label: 'Kesadaran', opts: [{ v: 2, t: '2 — Bangun / menangis aktif' }, { v: 1, t: '1 — Bereaksi terhadap rangsang' }, { v: 0, t: '0 — Tidak bereaksi' }] },
          { id: 'air', label: 'Jalan Napas', opts: [{ v: 2, t: '2 — Batuk / menangis atas perintah' }, { v: 1, t: '1 — Pertahankan jalan napas baik' }, { v: 0, t: '0 — Perlu bantuan jalan napas' }] },
          { id: 'mov', label: 'Gerakan Motorik', opts: [{ v: 2, t: '2 — Gerak bertujuan' }, { v: 1, t: '1 — Gerak tanpa tujuan' }, { v: 0, t: '0 — Tidak bergerak' }] }
        ]
      },
      bromage: {
        name: 'Bromage Score (Spinal/Epidural)',
        targetText: 'Layak pindah ruangan bila skor ≤ 2',
        isReady: score => score <= 2,
        criteria: [
          { id: 'block', label: 'Derajat Blok Motorik Ekstremitas Bawah', opts: [
            { v: 0, t: '0 — Gerakan penuh tungkai, lutut & pergelangan kaki (Blok 0%)' },
            { v: 1, t: '1 — Tidak mampu ekstensi tungkai penuh, lutut masih menekuk (Blok 33%)' },
            { v: 2, t: '2 — Tidak mampu menekuk lutut, hanya gerak pergelangan kaki (Blok 66%)' },
            { v: 3, t: '3 — Tidak mampu menggerakkan kaki maupun lutut sama sekali (Blok 100%)' }
          ]}
        ]
      }
    };

    function renderPacuTab() {
      const c = getActiveCase();
      const lastV = c.vitals[c.vitals.length - 1];
      const fb = calcFluidBalance(c);

      document.getElementById('pacu-summary-headline').textContent = `${c.patient.name} (${c.patient.rm}) • ${c.patient.procedure} • ${c.technique.type}`;
      document.getElementById('pacu-summary-vitals').textContent = lastV
        ? `Vital Terakhir (${lastV.time}): TD ${lastV.sbp}/${lastV.dbp} mmHg • Nadi ${lastV.hr} x/mnt • SpO₂ ${lastV.spo2}% • Net Cairan: ${fb.net >= 0 ? '+' : ''}${fb.net} mL`
        : 'Belum ada vital sign intra-op.';

      document.getElementById('sbar-s').value = c.sbar.s || '';
      document.getElementById('sbar-b').value = c.sbar.b || '';
      document.getElementById('sbar-a').value = c.sbar.a || '';
      document.getElementById('sbar-r').value = c.sbar.r || '';

      renderPacuScorer();
      renderPacuHistory();
    }

    function saveSBAR() {
      const c = getActiveCase();
      c.sbar.s = document.getElementById('sbar-s').value;
      c.sbar.b = document.getElementById('sbar-b').value;
      c.sbar.a = document.getElementById('sbar-a').value;
      c.sbar.r = document.getElementById('sbar-r').value;
      touchMeta(c);
      saveState();
    }

    function renderPacuScorer() {
      const key = document.getElementById('pacu-scale-select').value;
      const scale = PACU_SCALES[key];
      const container = document.getElementById('pacu-criteria-container');

      container.innerHTML = scale.criteria.map(cr => `
        <div>
          <label class="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">${cr.label}</label>
          <select onchange="recalcPacuScore()" class="pacu-crit-select w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-xs font-medium">
            ${cr.opts.map(o => `<option value="${o.v}">${o.t}</option>`).join('')}
          </select>
        </div>
      `).join('');

      recalcPacuScore();
    }

    function recalcPacuScore() {
      const key = document.getElementById('pacu-scale-select').value;
      const scale = PACU_SCALES[key];
      let total = 0;
      document.querySelectorAll('.pacu-crit-select').forEach(sel => {
        total += parseInt(sel.value, 10) || 0;
      });
      document.getElementById('pacu-current-score').textContent = total;
      const ready = scale.isReady(total);
      document.getElementById('pacu-score-interpretation').textContent = ready
        ? `✓ Memenuhi syarat pindah ruangan (${scale.targetText})`
        : `⚠ Observasi lanjutan (${scale.targetText})`;
    }

    function savePacuScoreEntry() {
      const c = getActiveCase();
      const key = document.getElementById('pacu-scale-select').value;
      const scale = PACU_SCALES[key];
      let total = 0;
      document.querySelectorAll('.pacu-crit-select').forEach(sel => total += parseInt(sel.value, 10) || 0);
      const ready = scale.isReady(total);
      const audit = makeAuditMeta();

      c.pacuHistory.unshift({
        id: makeId('pacu'),
        ts: Date.now(),
        time: nowHHMM(),
        scaleName: scale.name,
        score: total,
        ready,
        createdBy: audit.createdBy,
        inputAt: audit.inputAt
      });
      saveState();
      renderPacuHistory();
      refreshContextUI();
      showToast(`Skor ${scale.name}: ${total} dicatat (${audit.createdBy})`);
    }

    function renderPacuHistory() {
      const c = getActiveCase();
      const list = document.getElementById('pacu-history-list');
      const badge = document.getElementById('pacu-clearance-badge');

      if (!c.pacuHistory || c.pacuHistory.length === 0) {
        list.innerHTML = `<div class="p-3 text-xs text-slate-400 text-center">Belum ada penilaian serial PACU.</div>`;
        badge.className = 'px-3 py-1.5 rounded-xl text-xs font-extrabold bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300 border border-amber-300 dark:border-amber-800';
        badge.textContent = 'Belum Dinilai di PACU';
        return;
      }

      const latest = c.pacuHistory[0];
      if (latest.ready) {
        badge.className = 'px-3 py-1.5 rounded-xl text-xs font-extrabold bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800';
        badge.textContent = `✓ Layak Pindah Ruangan (${latest.scaleName}: ${latest.score})`;
      } else {
        badge.className = 'px-3 py-1.5 rounded-xl text-xs font-extrabold bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-300 border border-rose-300 dark:border-rose-800';
        badge.textContent = `⚠ Masih Pemulihan (${latest.scaleName}: ${latest.score})`;
      }

      list.innerHTML = c.pacuHistory.map(h => `
        <div class="p-2.5 flex items-center justify-between gap-2 text-xs bg-white dark:bg-ok-surface">
          <div>
            <div>
              <span class="font-mono font-bold mr-2 tabular-nums">${esc(h.time)}</span>
              <span class="font-semibold">${esc(h.scaleName)}</span>
            </div>
            <div class="text-[10px] font-mono text-slate-400">Oleh: ${esc(h.createdBy || c.patient.nurse)} • Input: ${esc(h.inputAt || h.time)}</div>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <span class="font-mono font-extrabold px-2 py-0.5 rounded ${h.ready ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300' : 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'}">Skor: ${esc(h.score)}</span>
          </div>
        </div>
      `).join('');
    }

    // =========================================================================
    // MENU 3: LOG & AUDIT TIMELINE (WITH createdBy + inputAt + riwayat revisi)
    // =========================================================================
    function buildUnifiedTimeline(c) {
      const items = [];
      const push = (rec, type, badge, badgeClass, title, meta) => {
        const edited = rec.editedBy ? `Diedit: ${rec.editedBy} (${rec.editedAt || ''})` : '';
        items.push({
          id: rec.id, type, rec,
          time: String(rec.time || ''),
          badge, badgeClass, title,
          meta: [meta, edited].filter(Boolean).join(' • '),
          createdBy: String(rec.createdBy || c.patient.nurse || ''),
          inputAt: String(rec.inputAt || rec.time || '')
        });
      };

      c.vitals.forEach(v => push(v, 'vital', 'Vital', 'bg-teal-100 text-teal-800 dark:bg-teal-950 dark:text-teal-300',
        `TD ${v.sbp}/${v.dbp} (MAP ${calcMAP(v.sbp, v.dbp)}) • HR ${v.hr} • SpO₂ ${v.spo2}%`,
        [(v.etco2 === '' || v.etco2 == null) ? '' : `EtCO₂ ${v.etco2}`, (v.temp === '' || v.temp == null) ? '' : `${v.temp}°C`, v.note].filter(Boolean).join(' • ')));

      c.drugs.forEach(d => push(d, 'obat', d.cat === 'antibiotik' ? 'Antibiotik' : 'Obat',
        d.cat === 'antibiotik' ? 'bg-fuchsia-100 text-fuchsia-800 dark:bg-fuchsia-950 dark:text-fuchsia-300' : 'bg-indigo-100 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-300',
        `${d.name} ${d.dose} ${d.unit}`,
        [d.phase ? (DRUG_PHASES[d.phase] || d.phase) : '', d.cat === 'antibiotik' ? 'Profilaksis' : '', d.route || ''].filter(Boolean).join(' • ')));

      (c.askep || []).forEach(a => push(a, 'askep', 'Askep', 'bg-cyan-100 text-cyan-800 dark:bg-cyan-950 dark:text-cyan-300',
        `${a.dxCode || ''} ${a.dxLabel || ''}`.trim(),
        `SLKI ${a.slkiCode || '-'} • ${(a.siki || []).map(x => x.code).filter(Boolean).join(', ') || 'SIKI -'} • ${ASKEP_EVAL_LABEL[a.evaluasi] || 'Belum dievaluasi'}`));

      c.fluids.forEach(f => {
        const prefix = f.dir === 'IN' ? '+' : '-';
        const lbl = f.dir === 'IN' ? 'Input' : (f.dir === 'EBL' ? 'EBL' : 'Urine');
        push(f, 'cairan', lbl,
          f.dir === 'IN' ? 'bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300' : 'bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-300',
          `${f.name}: ${prefix}${f.vol} mL`, 'Fluid Balance');
      });

      c.events.forEach(e => { const eb = eventBadge(e); push(e, 'kejadian', eb[0], eb[1], String(e.desc || ''), eb[2]); });

      (c.pacuHistory || []).forEach(p => push(p, 'pacu', 'PACU', 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
        `${p.scaleName}: Skor ${p.score} (${p.ready ? 'Layak Pindah' : 'Observasi'})`, 'Skor Pemulihan'));

      (c.handovers || []).forEach(h => push(h, 'operan', 'Operan ID', 'bg-purple-100 text-purple-800 dark:bg-purple-950 dark:text-purple-300',
        `${hoLabel(h)}: ${h.from} → ${hoToText(h)}`, h.note || 'Verifikasi Barcode ID'));

      return items.sort((a, b) => cmpRec(b.rec, a.rec) || b.inputAt.localeCompare(a.inputAt));
    }

    function setLogFilter(filter) {
      currentLogFilter = filter;
      renderAuditTimeline();
    }

    const AUDIT_CAT_LABEL = { vitals: 'Vital', drugs: 'Obat', fluids: 'Cairan', events: 'Kejadian', handovers: 'Operan', pacuHistory: 'PACU', askep: 'Askep',
      pasien: 'Pasien', teknik: 'Teknik', signin: 'Sign-In', timer: 'Timer', laporan: 'Laporan', akun: 'Akun', sistem: 'Sistem' };

    function renderActivityLog() {
      const list = document.getElementById('activity-log-list');
      if (!list) return;
      const scope = (document.getElementById('act-scope') || {}).value || 'case';
      const caseId = hasActiveCase() ? state.activeCaseId : null;
      let rows = auditLog.filter(a => scope === 'all' || (caseId && a.caseId === caseId));
      const total = rows.length;
      rows = rows.slice().sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, 150);
      const cnt = document.getElementById('activity-log-count');
      if (cnt) cnt.textContent = total ? `${total} aktivitas tercatat${total > 150 ? ' (150 terbaru ditampilkan; CSV memuat semuanya)' : ''}.` : '';
      if (!rows.length) {
        list.innerHTML = '<div class="py-6 text-center text-xs text-slate-400">Belum ada aktivitas tercatat.</div>';
        return;
      }
      const dot = { tambah: 'bg-emerald-500', ubah: 'bg-amber-500', hapus: 'bg-rose-500', sistem: 'bg-slate-400' };
      list.innerHTML = rows.map(a => `
        <div class="p-2.5 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200/70 dark:border-slate-700/60 text-xs">
          <div class="flex flex-wrap items-center gap-1.5 mb-0.5">
            <span class="w-2 h-2 rounded-full ${dot[a.action] || 'bg-slate-400'}"></span>
            <span class="font-mono font-bold tabular-nums text-slate-700 dark:text-slate-200">${esc(a.time)}</span>
            <span class="text-[10px] text-slate-400">${esc(a.date)}</span>
            <span class="px-1.5 py-0.5 rounded bg-slate-200 dark:bg-slate-800 text-[10px] font-bold">${esc(AUDIT_CAT_LABEL[a.cat] || a.cat)}</span>
            ${scope === 'all' && a.patient ? `<span class="text-[10px] text-slate-500 truncate">${esc(a.patient)} • RM ${esc(a.rm)}</span>` : ''}
          </div>
          <div class="font-medium text-slate-900 dark:text-white break-words">${esc(a.detail)}</div>
          <div class="text-[10px] font-mono text-slate-500 dark:text-slate-400 mt-0.5">Oleh: ${esc(a.nurse || '-')}${a.user ? ' • akun ' + esc(a.user) : ''}</div>
        </div>`).join('');
    }

    function exportAuditCSV() {
      const scope = (document.getElementById('act-scope') || {}).value || 'case';
      const caseId = hasActiveCase() ? state.activeCaseId : null;
      const rows = auditLog.filter(a => scope === 'all' || (caseId && a.caseId === caseId));
      if (!rows.length) { showToast('Belum ada aktivitas untuk diunduh', 'warn'); return; }
      const data = [['Tanggal', 'Jam', 'Pasien', 'No. RM', 'Kategori', 'Aksi', 'Uraian', 'Perawat', 'Akun'],
        ...rows.map(a => [a.date, a.time, a.patient, a.rm, a.cat, a.action, a.detail, a.nurse, a.user])];
      const csv = '\ufeff' + data.map(r => r.map(csvCell).join(',')).join('\r\n');
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `INTRA-OBS_JejakAudit_${scope === 'all' ? 'semua' : 'pasien'}_${Date.now()}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      logAudit('laporan', 'ubah', 'Jejak audit aktivitas diunduh (CSV)');
    }

    function renderAuditTimeline() {
      renderActivityLog();
      const c = getActiveCase();
      const fb = calcFluidBalance(c);
      document.getElementById('audit-fluid-in').textContent = `${fb.inVol} mL`;
      document.getElementById('audit-fluid-ebl').textContent = `${fb.ebl} mL`;
      document.getElementById('audit-fluid-urine').textContent = `${fb.urine} mL`;
      document.getElementById('audit-fluid-net').textContent = `${fb.net >= 0 ? '+' : ''}${fb.net} mL`;

      document.querySelectorAll('.log-filter-btn').forEach(btn => {
        const active = btn.dataset.lfilter === currentLogFilter;
        btn.className = active
          ? 'log-filter-btn px-3 py-1.5 rounded-xl text-xs font-extrabold bg-teal-600 text-white whitespace-nowrap transition'
          : 'log-filter-btn px-3 py-1.5 rounded-xl text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap transition';
      });

      const q = (document.getElementById('log-search-input').value || '').toLowerCase();
      let items = buildUnifiedTimeline(c);
      if (currentLogFilter !== 'all') items = items.filter(i => i.type === currentLogFilter);
      if (q) {
        items = items.filter(i =>
          String(i.title).toLowerCase().includes(q) ||
          String(i.meta).toLowerCase().includes(q) ||
          String(i.createdBy).toLowerCase().includes(q)
        );
      }

      const container = document.getElementById('audit-timeline-list');
      if (items.length === 0) {
        container.innerHTML = `<div class="py-8 text-center text-xs text-slate-400">Tidak ada catatan yang sesuai filter.</div>`;
        return;
      }

      container.innerHTML = items.map(item => `
        <div class="p-3 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200/80 dark:border-slate-700/70 flex items-center justify-between gap-3">
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-1.5 mb-0.5">
              <span class="font-mono text-xs font-extrabold text-slate-700 dark:text-slate-200 tabular-nums">${esc(item.time)}</span>
              <span class="px-2 py-0.5 rounded-md text-[10px] font-bold ${item.badgeClass}">${esc(item.badge)}</span>
              ${item.meta ? `<span class="text-[11px] text-slate-500 dark:text-slate-400 truncate">${esc(item.meta)}</span>` : ''}
            </div>
            <div class="text-xs sm:text-sm font-semibold text-slate-900 dark:text-white">${esc(item.title)}</div>
            <div class="text-[10px] font-mono text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
              Pencatat: <strong class="text-slate-700 dark:text-slate-300">${esc(item.createdBy)}</strong> • Input Aktual: <strong>${esc(item.inputAt)}</strong>
            </div>
          </div>
          <div class="flex items-center gap-1 shrink-0">
            ${item.type === 'vital' ? `<button onclick="openEditLogModal('vital', '${esc(item.id)}')" class="px-2 py-1 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px] font-bold text-slate-600 dark:text-slate-300 hover:text-teal-600">Edit</button>` : ''}
            <button onclick="deleteLogItem('${esc(item.type)}', '${esc(item.id)}')" class="px-2 py-1 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px] font-bold text-rose-600 hover:bg-rose-50">Hapus</button>
          </div>
        </div>
      `).join('');
    }

    const LOG_COLLECTIONS = { vital: 'vitals', obat: 'drugs', cairan: 'fluids', kejadian: 'events', pacu: 'pacuHistory', operan: 'handovers', askep: 'askep' };

    // Hapus = tombstone (soft delete): entri keluar dari tampilan tetapi tetap tercatat untuk audit
    // dan tidak muncul kembali setelah sinkronisasi.
    function deleteLogItem(type, id) {
      const c = getActiveCase();
      const key = LOG_COLLECTIONS[type];
      if (!key) return;
      const item = c[key].find(x => x.id === id);
      if (!item) return;
      if (!confirm('Hapus entri ini?\n\nEntri tidak tampil lagi, tetapi tetap tercatat sebagai "dihapus" di jejak audit (CSV).')) return;
      const audit = makeAuditMeta();
      c.tombstones = c.tombstones || {};
      c.tombstones[id] = { type, by: audit.createdBy, at: audit.inputAt, ts: Date.now(), item: JSON.parse(JSON.stringify(item)) };
      c[key] = c[key].filter(x => x.id !== id);
      if (key === 'vitals') {
        const last = c.vitals[c.vitals.length - 1];
        if (!last) c.lastVitalTimestamp = Date.now();
      }
      saveState();
      refreshAllViews();
      showToast('Entri dihapus (tercatat di jejak audit)');
    }

    function openEditLogModal(type, id) {
      const c = getActiveCase();
      if (type === 'vital') {
        const v = c.vitals.find(x => x.id === id);
        if (!v) return;
        const inputCls = 'w-full px-2.5 py-1.5 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-300 dark:border-slate-700 text-xs font-mono';
        openModal('Edit Vital Sign (Revisi Audit)', `
          <form onsubmit="saveEditedVital(event, '${esc(id)}')" class="space-y-2.5">
            <div class="text-[11px] text-slate-500 dark:text-slate-400">Pencatat asli dipertahankan. Nilai lama disimpan di riwayat revisi.</div>
            <div class="grid grid-cols-3 gap-2">
              <div><label class="text-[11px] font-bold">Jam Klinis</label><input type="time" id="ev-time" value="${esc(v.time)}" class="${inputCls}"></div>
              <div><label class="text-[11px] font-bold">Sistolik</label><input type="text" inputmode="decimal" id="ev-sbp" value="${esc(v.sbp)}" class="${inputCls}"></div>
              <div><label class="text-[11px] font-bold">Diastolik</label><input type="text" inputmode="decimal" id="ev-dbp" value="${esc(v.dbp)}" class="${inputCls}"></div>
            </div>
            <div class="grid grid-cols-4 gap-2">
              <div><label class="text-[11px] font-bold">HR</label><input type="text" inputmode="decimal" id="ev-hr" value="${esc(v.hr)}" class="${inputCls}"></div>
              <div><label class="text-[11px] font-bold">SpO₂</label><input type="text" inputmode="decimal" id="ev-spo2" value="${esc(v.spo2)}" class="${inputCls}"></div>
              <div><label class="text-[11px] font-bold">EtCO₂</label><input type="text" inputmode="decimal" id="ev-etco2" value="${esc(v.etco2)}" class="${inputCls}"></div>
              <div><label class="text-[11px] font-bold">Suhu</label><input type="text" inputmode="decimal" id="ev-temp" value="${esc(v.temp)}" class="${inputCls}"></div>
            </div>
            <input type="text" id="ev-note" value="${esc(v.note || '')}" placeholder="Catatan" class="w-full px-3 py-1.5 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-300 dark:border-slate-700 text-xs">
            <button type="submit" class="w-full py-2 rounded-xl bg-teal-600 text-white text-xs font-bold">Simpan Perubahan</button>
          </form>
        `);
      }
    }

    function saveEditedVital(e, id) {
      e.preventDefault();
      const c = getActiveCase();
      const v = c.vitals.find(x => x.id === id);
      if (!v) { closeModal(); return; }
      const next = {
        time: document.getElementById('ev-time').value,
        sbp: parseNum(document.getElementById('ev-sbp').value),
        dbp: parseNum(document.getElementById('ev-dbp').value),
        hr: parseNum(document.getElementById('ev-hr').value),
        spo2: parseNum(document.getElementById('ev-spo2').value),
        etco2: optNum(document.getElementById('ev-etco2').value),
        temp: optNum(document.getElementById('ev-temp').value)
      };
      const err = validateVital(next);
      if (err) { showToast(err, 'error'); return; }
      const audit = makeAuditMeta();
      v.edits = toArray(v.edits);
      v.edits.push({
        by: audit.createdBy, at: audit.inputAt, ts: Date.now(),
        prev: { time: v.time, sbp: v.sbp, dbp: v.dbp, hr: v.hr, spo2: v.spo2, etco2: v.etco2, temp: v.temp, note: v.note || '' }
      });
      Object.assign(v, next);
      v.note = document.getElementById('ev-note').value.trim();
      v.editedBy = audit.createdBy;   // createdBy & inputAt asli TIDAK ditimpa
      v.editedAt = audit.inputAt;
      v.updatedAt = Date.now();
      c.vitals.sort(cmpRec);
      saveState();
      closeModal();
      refreshAllViews();
      showToast('Vital sign diperbarui (revisi tercatat)');
    }

    // =========================================================================
    // MENU 4: LAPORAN, SIGNATURE CANVAS, BARCODE ID TTD, PRINT AUDIT & MASTER
    // =========================================================================
    function switchLaporanSubTab(sub) {
      document.getElementById('laporan-sub-preview').classList.toggle('hidden', sub !== 'preview');
      document.getElementById('laporan-sub-master').classList.toggle('hidden', sub !== 'master');

      document.querySelectorAll('.lsub-btn').forEach(btn => {
        const active = btn.dataset.lsub === sub;
        btn.className = active
          ? 'lsub-btn px-4 py-2 rounded-xl text-xs font-extrabold bg-teal-600 text-white shadow-xs transition'
          : 'lsub-btn px-4 py-2 rounded-xl text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition';
      });

      if (sub === 'master') renderMasterDataLists();
    }

    function renderLaporanTab() {
      switchLaporanSubTab('preview');
      const c = getActiveCase();
      const p = c.patient;
      const fb = calcFluidBalance(c);
      const activeNurse = getActiveNurseInfo();

      const checks = [
        { ok: Boolean(p.name && p.rm), label: 'Identitas & No. RM Pasien' },
        { ok: c.vitals.length >= 2, label: `Observasi Vital Sign (${c.vitals.length} titik)` },
        { ok: Boolean(c.sbar.s), label: 'Formulir SBAR Serah Terima PACU' },
        { ok: Boolean(c.signatureDataUrl), label: 'Pengesahan TTD / Barcode ID Perawat' }
      ];
      document.getElementById('doc-completeness-list').innerHTML = checks.map(ch => `
        <div class="flex items-center justify-between p-2 rounded-xl bg-slate-50 dark:bg-ok-elevated">
          <span>${ch.label}</span>
          <span class="font-bold ${ch.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}">${ch.ok ? '✓ Lengkap' : 'Belum'}</span>
        </div>
      `).join('');

      document.getElementById('pr-unit-code').textContent = fbConfig.unitCode || 'OK-01';
      document.getElementById('pr-date').textContent = `Tanggal: ${c.date}`;
      document.getElementById('pr-rm').textContent = `RM: ${p.rm}`;
      document.getElementById('pr-asa').textContent = p.asa;
      document.getElementById('pr-name').textContent = p.name;
      document.getElementById('pr-age-wt').textContent = `${p.age} / ${p.weight} kg`;
      document.getElementById('pr-proc').textContent = p.procedure;
      document.getElementById('pr-allergy').textContent = p.allergy;
      document.getElementById('pr-span').textContent = p.span;
      document.getElementById('pr-surgeon').textContent = p.surgeon;
      document.getElementById('pr-nurse').textContent = `${activeNurse.name} (${activeNurse.code})`;
      document.getElementById('pr-tech').textContent = techDetailText(c);

      const medsEvents = [
        ...c.drugs.map(d => ({ rec: d, html: `<li><strong>[${esc(d.time)}] ${d.cat === 'antibiotik' ? 'Antibiotik profilaksis' : 'Obat'}${d.phase ? ' (' + esc(DRUG_PHASES[d.phase] || d.phase) + ')' : ''}:</strong> ${esc(d.name)} ${esc(d.dose)} ${esc(d.unit)} (${esc(d.route)}) <span class="text-[10px] font-mono text-slate-500">— ${esc(d.createdBy || activeNurse.name)} (${esc(d.inputAt || d.time)})</span></li>` })),
        ...(c.askep || []).map(a => ({ rec: a, html: `<li><strong>[${esc(a.time)}] Askep:</strong> ${esc(a.dxCode || '')} ${esc(a.dxLabel || '')} — SLKI ${esc(a.slkiCode || '-')}; SIKI ${esc((a.siki || []).map(x => x.code).join(', ') || '-')}; ${esc(ASKEP_EVAL_LABEL[a.evaluasi] || 'Belum dievaluasi')} <span class="text-[10px] font-mono text-slate-500">— ${esc(a.createdBy || activeNurse.name)} (${esc(a.inputAt || a.time)})</span></li>` })),
        ...c.events.map(e => ({ rec: e, html: `<li><strong>[${esc(e.time)}] Kejadian:</strong> ${esc(e.desc)} <span class="text-[10px] font-mono text-slate-500">— ${esc(e.createdBy || activeNurse.name)} (${esc(e.inputAt || e.time)})</span></li>` })),
        ...(c.handovers || []).map(h => ({ rec: h, html: `<li><strong>[${esc(h.time)}] ${esc(hoLabel(h))}:</strong> ${esc(h.from)} → ${esc(hoToText(h))} ${h.note ? '(' + esc(h.note) + ')' : ''} <span class="text-[10px] font-mono text-slate-500">@ ${esc(h.inputAt || h.time)}</span></li>` }))
      ].sort((a, b) => cmpRec(a.rec, b.rec)).map(x => x.html);

      document.getElementById('pr-vitals-tbody').innerHTML = c.vitals.map(v => `
        <tr>
          <td class="p-1.5 border-r border-slate-300 font-mono font-bold">${esc(v.time)}</td>
          <td class="p-1.5 border-r border-slate-300 font-mono">${esc(v.sbp)}/${esc(v.dbp)}</td>
          <td class="p-1.5 border-r border-slate-300 font-mono">${esc(calcMAP(v.sbp, v.dbp))}</td>
          <td class="p-1.5 border-r border-slate-300 font-mono">${esc(v.hr)}</td>
          <td class="p-1.5 border-r border-slate-300 font-mono">${esc(v.spo2)}%</td>
          <td class="p-1.5 border-r border-slate-300 font-mono">${esc(v.etco2 === '' || v.etco2 == null ? '-' : v.etco2)}</td>
          <td class="p-1.5 border-r border-slate-300 font-mono">${esc(v.temp === '' || v.temp == null ? '-' : v.temp)}</td>
          <td class="p-1.5">${v.note ? esc(v.note) + ' • ' : ''}<span class="text-[10px] font-mono text-slate-500">[${esc(v.createdBy || activeNurse.name)} @ ${esc(v.inputAt || v.time)}]${v.editedBy ? ' • rev. ' + esc(v.editedBy) + ' @ ' + esc(v.editedAt || '') : ''}</span></td>
        </tr>
      `).join('');

      document.getElementById('pr-meds-events-list').innerHTML = medsEvents.length ? medsEvents.join('') : '<li>Tidak ada catatan medikasi/kejadian.</li>';

      const latestPacu = c.pacuHistory[0];
      document.getElementById('pr-balance-pacu').innerHTML = `
        <div><strong>Input Cairan:</strong> ${fb.inVol} mL</div>
        <div><strong>Perdarahan (EBL):</strong> ${fb.ebl} mL | <strong>Urine:</strong> ${fb.urine} mL</div>
        <div><strong>Net Fluid Balance:</strong> ${fb.net >= 0 ? '+' : ''}${fb.net} mL</div>
        <div class="pt-1 border-t border-slate-200 mt-1"><strong>Skor PACU Terakhir:</strong> ${latestPacu ? `${esc(latestPacu.scaleName)} = ${esc(latestPacu.score)} (${esc(latestPacu.time)}, oleh ${esc(latestPacu.createdBy || activeNurse.name)})` : 'Belum dinilai'}</div>
      `;

      document.getElementById('pr-sig-span').textContent = p.span;
      document.getElementById('pr-sig-nurse').textContent = `${activeNurse.name} (${activeNurse.code})`;
      document.getElementById('pr-sig-audit').textContent = c.signatureMeta
        ? `Disahkan: ${c.signatureMeta.createdBy} • ${c.signatureMeta.inputAt}`
        : '';

      const sigRender = document.getElementById('pr-sig-render');
      if (c.signatureDataUrl && /^data:image\/(png|svg\+xml)/.test(c.signatureDataUrl)) {
        sigRender.innerHTML = `<img src="${esc(c.signatureDataUrl)}" alt="TTD Digital" class="h-12 object-contain" />`;
      } else {
        sigRender.innerHTML = `<span class="text-[11px] italic text-slate-400">Belum ditandatangani</span>`;
      }
    }

    // =========================================================================
    // FINALISASI: PDF 2 halaman -> Google Drive -> tandai final -> hapus dari perangkat
    // =========================================================================
    const DRIVE_ENDPOINT = 'GANTI_DENGAN_WEB_APP_URL';
    const DRIVE_FOLDER_ID = 'GANTI_DENGAN_FOLDER_ID';
    const DRIVE_TOKEN = 'GANTI_TOKEN_RAHASIA';
    const PENDING_KEY = 'pendingUploads';
    const FINAL_KEY = 'intra_obs_finalized_v1';

    // Daftar kasus final di perangkat ini (mencegah kasus muncul lagi dari cloud)
    let finalizedMap = (function () {
      try { const o = JSON.parse(localStorage.getItem(FINAL_KEY) || '{}'); return o && typeof o === 'object' ? o : {}; }
      catch (e) { return {}; }
    })();
    function saveFinalized() {
      try { localStorage.setItem(FINAL_KEY, JSON.stringify(finalizedMap)); } catch (e) {}
      idbSet('finalized', JSON.stringify(finalizedMap));
    }
    async function restoreFinalizedFromIdb() {
      try {
        const raw = await idbGet('finalized');
        if (!raw) return;
        const o = JSON.parse(raw);
        if (o && typeof o === 'object') { finalizedMap = { ...o, ...finalizedMap }; saveFinalized(); }
      } catch (e) {}
    }
    function isFinalizedCase(id) { return !!finalizedMap[id]; }

    // ---- antrean upload (IndexedDB, satu kunci berisi array) ----
    async function getPending() {
      try { return JSON.parse((await idbGet(PENDING_KEY)) || '[]'); } catch (e) { return []; }
    }
    async function setPending(arr) { return idbSet(PENDING_KEY, JSON.stringify(arr)); }

    // ---- penanda final di cloud: units/{unit}/finalized/{caseId} (data kasus TIDAK dihapus) ----
    function fbBase() {
      return {
        base: fbConfig.databaseURL.replace(/\/+$/, ''),
        unit: encodeURIComponent((fbConfig.unitCode || 'OK-01').trim())
      };
    }
    function fbReady() {
      return fbConfig.enabled && fbConfig.databaseURL && /^https:\/\//i.test(fbConfig.databaseURL) && authSession && navigator.onLine;
    }
    async function markFinalizedInCloud(id) {
      const { base, unit } = fbBase();
      const q = await getFirebaseAuthQuery();
      const r = await fetch(`${base}/units/${unit}/finalized/${encodeURIComponent(id)}.json${q}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ finalized: true, at: Date.now(), driveFileId: (finalizedMap[id] || {}).fileId || '' })
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      if (finalizedMap[id]) { finalizedMap[id].cloud = true; saveFinalized(); }
    }
    async function flushFinalizeMarks() {
      if (!fbReady()) return;
      for (const id of Object.keys(finalizedMap)) {
        if (finalizedMap[id].cloud) continue;
        try { await markFinalizedInCloud(id); } catch (e) {}
      }
    }
    async function fetchCloudFinalizedIds() {
      try {
        const keys = await cloudGetJson('finalized', 'shallow=true');
        return new Set(Object.keys(keys && typeof keys === 'object' ? keys : {}));
      } catch (e) { return new Set(); }
    }

    // ---- PDF: halaman 1 = lembar observasi, halaman 2 = lembar timbang terima (SBAR) ----
    function buildHandoverPage(c) {
      const p = c.patient || {};
      const sb = c.sbar || {};
      const lastPacu = (c.pacuHistory || [])[0];
      const hos = c.handovers || [];
      const lastHo = hos[hos.length - 1] || {};
      const cell = 'border:1px solid #334155;padding:6px 8px;vertical-align:top;';
      const sbarRow = (k, label, val) => `<tr>
        <td style="${cell}width:150px;font-weight:800;background:#f1f5f9">${k}<br><span style="font-weight:600;font-size:10px">${label}</span></td>
        <td style="${cell}white-space:pre-wrap;min-height:48px">${esc(val || '-')}</td></tr>`;
      const hoRows = hos.map(h => `<tr><td style="${cell}">${esc(h.time)}</td><td style="${cell}">${esc(h.from)}</td>
        <td style="${cell}">${esc(hoToText(h))}</td><td style="${cell}"><b>${esc(hoLabel(h))}</b> ${esc(h.note || '')}</td></tr>`).join('')
        || `<tr><td style="${cell}" colspan="4">Belum ada riwayat operan</td></tr>`;
      return `<div class="pdf-break" style="width:1050px;padding:16px 20px;box-sizing:border-box;font-size:12px;color:#0f172a;background:#fff;font-family:Arial,sans-serif">
        <div style="border-bottom:2px solid #0f172a;padding-bottom:6px;margin-bottom:8px">
          <div style="font-size:10px;font-weight:700;letter-spacing:.1em">REKAM MEDIS ANESTESI &amp; PEMULIHAN</div>
          <div style="font-size:18px;font-weight:800">LEMBAR TIMBANG TERIMA PASIEN (SBAR)</div>
          <div style="font-size:11px">Instalasi Bedah Sentral • Unit ${esc((fbConfig.unitCode || 'OK-01'))} • Tanggal ${esc(c.date || todayLabel())}</div>
        </div>
        <table style="width:100%;border-collapse:collapse;margin-bottom:8px"><tr>
          <td style="${cell}"><b>Nama</b><br>${esc(p.name || '-')}</td>
          <td style="${cell}"><b>No. RM</b><br>${esc(p.rm || '-')}</td>
          <td style="${cell}"><b>Umur / BB</b><br>${esc(p.age || '-')} / ${esc(p.weight || '-')} kg</td>
          <td style="${cell}"><b>ASA</b><br>${esc(p.asa || '-')}</td>
          <td style="${cell}"><b>Alergi</b><br>${esc(p.allergy || '-')}</td>
          <td style="${cell}"><b>Tindakan</b><br>${esc(p.procedure || '-')}</td></tr></table>
        <table style="width:100%;border-collapse:collapse;margin-bottom:8px">
          ${sbarRow('S', 'Situation', sb.s)}${sbarRow('B', 'Background', sb.b)}
          ${sbarRow('A', 'Assessment', sb.a)}${sbarRow('R', 'Recommendation', sb.r)}</table>
        <div style="margin-bottom:8px"><b>Skor pemulihan terakhir:</b> ${lastPacu ? esc(lastPacu.scaleName + ': skor ' + lastPacu.score + (lastPacu.time ? ' (jam ' + lastPacu.time + ')' : '')) : '-'}</div>
        <div style="font-weight:800;margin-bottom:4px">Riwayat Operan</div>
        <table style="width:100%;border-collapse:collapse;margin-bottom:12px">
          <tr style="background:#f1f5f9"><th style="${cell}width:70px">Jam</th><th style="${cell}">Dari</th><th style="${cell}">Kepada (ID)</th><th style="${cell}">Catatan</th></tr>${hoRows}</table>
        <table style="width:100%;border-collapse:collapse"><tr>
          <td style="${cell}width:50%;height:90px"><b>Yang menyerahkan</b><br><br><br>${esc(lastHo.from || '')}</td>
          <td style="${cell}height:90px"><b>Yang menerima</b><br><br><br>${esc(lastHo.to || '')} ${esc(lastHo.toCode || '')}</td></tr></table>
      </div>`;
    }

    async function generateCasePdf(c) {
      renderLaporanTab(); // pastikan lembar sesuai data terbaru
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;left:-99999px;top:0;width:1050px;background:#fff';
      host.innerHTML = '<div style="width:1050px;background:#fff">' + document.getElementById('print-sheet').outerHTML + '</div>' + buildHandoverPage(c);
      document.body.appendChild(host);
      try {
        return await html2pdf().set({
          margin: 8,
          image: { type: 'jpeg', quality: 0.92 },
          html2canvas: { scale: 1.5, useCORS: true, onclone: d => d.documentElement.classList.remove('dark') },
          jsPDF: { unit: 'mm', format: 'a4', orientation: 'landscape' },
          pagebreak: { mode: ['css'], before: '.pdf-break' }
        }).from(host).outputPdf('blob');
      } finally { host.remove(); }
    }

    function blobToBase64(blob) {
      return new Promise((res, rej) => {
        const fr = new FileReader();
        fr.onload = () => res(String(fr.result).split(',')[1]);
        fr.onerror = () => rej(fr.error);
        fr.readAsDataURL(blob);
      });
    }

    async function uploadToDrive(item) {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 60000);
      try {
        // text/plain menghindari preflight CORS pada Apps Script
        const r = await fetch(DRIVE_ENDPOINT, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify({ token: DRIVE_TOKEN, folderId: DRIVE_FOLDER_ID, fileName: item.fileName,
            mimeType: 'application/pdf', data: item.pdfBase64 }),
          signal: ctrl.signal
        });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const j = await r.json();
        if (!j.fileId) throw new Error(j.error || 'Tidak ada fileId');
        return j.fileId;
      } finally { clearTimeout(t); }
    }

    // Hapus kasus dari perangkat (cloud TIDAK dihapus). Jejak audit tidak disentuh.
    function purgeCase(caseId) {
      state.cases = state.cases.filter(c => c.id !== caseId);
      if (state.activeCaseId === caseId) state.activeCaseId = null;
      saveState(false);   // auditDiff mencatat "Kasus dihapus dari perangkat"
      flushIdbMirror();
      refreshAllViews();
      switchMainTab('intraop');
    }

    // Salinan penuh kasus disimpan di IndexedDB SEBELUM dihapus; terbaca-ulang untuk verifikasi.
    async function snapshotBeforePurge(caseId, fileId) {
      const cs = state.cases.find(c => c.id === caseId);
      if (!cs) return true;
      try {
        const rec = JSON.stringify({ caseId, at: Date.now(), fileId, deviceId: getDeviceId(), case: JSON.parse(JSON.stringify(cs)) });
        const key = 'purged:' + caseId;
        if (!(await idbSet(key, rec))) return false;
        const back = await idbGet(key);
        if (typeof back !== 'string' || back !== rec) return false;
        let idx = [];
        try { idx = JSON.parse((await idbGet('purged-index')) || '[]'); } catch (e) {}
        idx = idx.filter(x => x.caseId !== caseId);
        idx.push({ caseId, at: Date.now(), fileId, rm: String((cs.patient && cs.patient.rm) || '') });
        return await idbSet('purged-index', JSON.stringify(idx));
      } catch (e) { return false; }
    }

    async function listPurgedCases() {
      try { return JSON.parse((await idbGet('purged-index')) || '[]'); } catch (e) { return []; }
    }

    async function restorePurgedCase(caseId) {
      if (!isSafeId(caseId)) return;
      if (state.cases.some(c => c.id === caseId)) return showToast('Kasus sudah ada di perangkat', 'warn');
      let rec = null;
      try { rec = JSON.parse(await idbGet('purged:' + caseId)); } catch (e) {}
      if (!rec || !rec.case) return showToast('Cadangan kasus tidak ditemukan', 'error');
      const restored = normalizeCase(rec.case);
      state.cases.push(restored);
      logAudit('laporan', 'ubah', `Kasus dipulihkan dari cadangan lokal (PDF Drive: ${rec.fileId || '-'})`, restored);
      saveState(false);
      refreshAllViews();
      closeModal();
      showToast('Kasus dipulihkan ke perangkat');
    }

    // Tinjauan konflik & pemulihan (Pengaturan Data)
    function updateIntegrityButton() {
      const b = document.getElementById('btn-integrity'); if (!b) return;
      const n = (hasActiveCase() ? getActiveCase().conflicts || [] : []).filter(x => !x.resolved).length;
      b.textContent = n ? `Tinjau Konflik Data (${n})` : 'Integritas Data & Pemulihan';
      b.classList.toggle('bg-amber-500', n > 0); b.classList.toggle('text-white', n > 0);
    }
    function markConflictReviewed(id) {
      const c = getActiveCase(); const x = (c.conflicts || []).find(k => k.id === id); if (!x) return;
      x.resolved = true; x.resolvedAt = Date.now(); x.resolvedBy = getDeviceId();
      logAudit('sistem', 'ubah', `Konflik ${x.group}.${x.field} ditandai ditinjau`, c);
      saveState(false); openIntegrityModal();
    }
    async function openIntegrityModal() {
      const c = hasActiveCase() ? getActiveCase() : null;
      const list = c ? (c.conflicts || []).filter(x => !x.resolved) : [];
      const purged = await listPurgedCases();
      const fmt = t => new Date(t).toLocaleString('id-ID');
      const conf = list.length ? list.map(x => `
        <div class="rounded-xl border border-amber-300 p-3 text-xs space-y-1">
          <div class="font-bold">${esc(x.group)} › ${esc(x.field)} <span class="font-normal">• ${fmt(x.detectedAt)}</span></div>
          <div>Nilai di perangkat ini sebelumnya: <b>${esc(x.localValue || '(kosong)')}</b></div>
          <div>Nilai dari perangkat ${esc(x.remoteDevice)}: <b>${esc(x.remoteValue || '(kosong)')}</b></div>
          <div>Yang berlaku sekarang: <b>${x.winner === 'remote' ? 'nilai dari perangkat lain' : 'nilai perangkat ini'}</b> (berdasarkan waktu terbaru). Edit manual di formulir jika perlu.</div>
          <button type="button" onclick="markConflictReviewed('${esc(x.id)}')" class="mt-1 px-3 py-2 min-h-[44px] rounded-lg bg-slate-800 text-white font-bold">Tandai sudah ditinjau</button>
        </div>`).join('') : '<p class="text-xs text-slate-500">Tidak ada konflik yang menunggu tinjauan.</p>';
      const rest = purged.length ? purged.map(x => `
        <div class="rounded-xl border p-3 text-xs flex items-center justify-between gap-2">
          <div><div class="font-mono">${esc(x.caseId)}</div><div>RM ${esc(x.rm || '-')} • dihapus ${fmt(x.at)}</div></div>
          <button type="button" onclick="restorePurgedCase('${esc(x.caseId)}')" class="px-3 py-2 min-h-[44px] rounded-lg bg-teal-600 text-white font-bold">Pulihkan</button>
        </div>`).join('') : '<p class="text-xs text-slate-500">Tidak ada cadangan kasus yang dihapus.</p>';
      openModal('Integritas Data & Pemulihan', `<div class="space-y-3"><h4 class="text-xs font-bold uppercase">Konflik sinkronisasi</h4>${conf}<h4 class="text-xs font-bold uppercase pt-2">Cadangan kasus final (di perangkat ini)</h4>${rest}</div>`);
    }

    async function processPending(item) {
      const fileId = await uploadToDrive(item);          // throw bila gagal -> data lokal aman
      await setPending((await getPending()).filter(p => p.caseId !== item.caseId));
      finalizedMap[item.caseId] = { at: Date.now(), fileId, cloud: false };
      saveFinalized();                                   // tandai final SEBELUM purge
      const cs = state.cases.find(c => c.id === item.caseId) || null;
      logAudit('laporan', 'ubah', `Laporan final: PDF terunggah ke Drive (${fileId}), kasus dihapus dari perangkat`, cs);
      const snapOk = await snapshotBeforePurge(item.caseId, fileId);
      if (snapOk) purgeCase(item.caseId);
      else {
        logAudit('laporan', 'ubah', 'Cadangan pengaman gagal: kasus TIDAK dihapus dari perangkat (PDF sudah terunggah)', cs);
        showToast('PDF terunggah, tetapi cadangan lokal gagal. Kasus tidak dihapus.', 'warn');
      }
      markFinalizedInCloud(item.caseId).catch(() => {}); // best effort; diulang oleh flushFinalizeMarks
      return fileId;
    }

    let uploadBusy = false;
    async function runPending() {
      if (uploadBusy) return;
      uploadBusy = true;
      try {
        if (navigator.onLine) {
          for (const item of await getPending()) {
            try { await processPending(item); } catch (e) { console.error(e); }
          }
        }
      } finally { uploadBusy = false; }
      const left = (await getPending()).length;
      const b = document.getElementById('btn-retry-upload');
      if (b) b.hidden = left === 0;
      return left;
    }

    async function finalizeAndUpload() {
      if (!hasActiveCase()) return showToast('Pilih kasus dulu', 'warn');
      if (DRIVE_ENDPOINT.indexOf('GANTI_') === 0) return showToast('Endpoint Google Drive belum diisi', 'error');
      const c = getActiveCase();
      if (!c.signatureDataUrl && !confirm('Lembar belum ditandatangani. Tetap finalisasi?')) return;
      if (!confirm('Finalisasi kasus ini?\n\nPDF diunggah ke Google Drive, lalu data kasus dihapus dari perangkat setelah upload berhasil.')) return;

      showToast('Membuat PDF...');
      let blob;
      try { blob = await generateCasePdf(c); }
      catch (e) { console.error(e); return showToast('Gagal membuat PDF. Data tidak diubah.', 'error'); }

      const tag = String(c.patient.rm || c.id).replace(/[^\w-]/g, '');
      const name = `PACU_${tag}_${new Date().toISOString().slice(0, 10)}.pdf`;
      const a = document.createElement('a');             // unduh lokal cepat
      a.href = URL.createObjectURL(blob); a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);

      // sinkron terakhir ke cloud (salinan cloud tetap ada)
      try { await syncActiveCaseToFirebase(false); } catch (e) {}

      const q = (await getPending()).filter(p => p.caseId !== c.id);
      q.push({ caseId: c.id, fileName: name, pdfBase64: await blobToBase64(blob), createdAt: Date.now() });
      if (!(await setPending(q))) return showToast('Gagal menyimpan antrean. Data lokal tetap aman.', 'error');

      if (!navigator.onLine) {
        document.getElementById('btn-retry-upload').hidden = false;
        return showToast('Offline: PDF antre, data lokal TIDAK dihapus', 'warn');
      }
      showToast('Mengunggah ke Google Drive...');
      await runPending();
      if ((await getPending()).some(p => p.caseId === c.id)) {
        document.getElementById('btn-retry-upload').hidden = false;
        showToast('Upload gagal. Data lokal TIDAK dihapus. Tekan "Coba Unggah Ulang".', 'error');
      } else {
        showToast('Tersimpan di Drive. Data lokal dibersihkan.');
      }
    }
    window.addEventListener('online', () => { runPending(); flushFinalizeMarks(); });

    function handlePrintSheet() {
      const c = getActiveCase();
      const audit = makeAuditMeta();
      c.events.push({
        id: makeId('e'),
        ts: Date.now(),
        time: nowHHMM(),
        desc: 'Cetak / Ekspor Lembar Observasi Anestesi',
        createdBy: audit.createdBy,
        inputAt: audit.inputAt
      });
      saveState();
      renderLaporanTab();
      refreshContextUI();
      logAudit('laporan', 'ubah', 'Laporan dicetak');
      window.print();
    }

    // Signature Canvas Logic
    let isDrawingSig = false;
    function initSignatureCanvas() {
      const canvas = document.getElementById('sig-canvas');
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      ctx.lineWidth = 2.2;
      ctx.lineCap = 'round';
      ctx.strokeStyle = '#0f766e';

      const getPos = e => {
        const rect = canvas.getBoundingClientRect();
        const clientX = e.touches ? e.touches[0].clientX : e.clientX;
        const clientY = e.touches ? e.touches[0].clientY : e.clientY;
        return {
          x: (clientX - rect.left) * (canvas.width / rect.width),
          y: (clientY - rect.top) * (canvas.height / rect.height)
        };
      };

      const start = e => { isDrawingSig = true; const p = getPos(e); ctx.beginPath(); ctx.moveTo(p.x, p.y); };
      const move = e => { if (!isDrawingSig) return; e.preventDefault(); const p = getPos(e); ctx.lineTo(p.x, p.y); ctx.stroke(); };
      const end = () => { isDrawingSig = false; };

      canvas.addEventListener('mousedown', start);
      canvas.addEventListener('mousemove', move);
      window.addEventListener('mouseup', end);
      canvas.addEventListener('touchstart', start, { passive: false });
      canvas.addEventListener('touchmove', move, { passive: false });
      canvas.addEventListener('touchend', end);
    }

    function clearSignatureCanvas() {
      const canvas = document.getElementById('sig-canvas');
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }

    function applyCanvasSignature() {
      const canvas = document.getElementById('sig-canvas');
      const px = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      let drawn = false;
      for (let i = 3; i < px.length; i += 4) { if (px[i] !== 0) { drawn = true; break; } }
      if (!drawn) {
        showToast('Goreskan tanda tangan pada kanvas terlebih dahulu', 'error');
        return;
      }
      openSignConfirmModal('canvas');
    }

    function generateBarcodeIdSignature() {
      openSignConfirmModal('barcode');
    }

    // Pengesahan butuh konfirmasi Kode ID perawat bertugas (pengaman dari salah tekan / orang lain).
    // Catatan: ini kontrol di sisi aplikasi, bukan tanda tangan elektronik tersertifikasi.
    function openSignConfirmModal(kind) {
      const nurse = getActiveNurseInfo();
      openModal('Konfirmasi Pengesahan Digital', `
        <form onsubmit="confirmSignature(event, '${kind === 'canvas' ? 'canvas' : 'barcode'}')" class="space-y-3">
          <div class="text-xs">Pengesahan atas nama <strong>${esc(nurse.name)}</strong>. Ketik Kode ID perawat bertugas untuk melanjutkan.</div>
          <input type="password" id="sign-confirm-code" autocomplete="off" required autofocus placeholder="Kode ID perawat" class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-300 dark:border-slate-700 text-xs font-mono uppercase">
          <button type="submit" class="w-full py-2.5 rounded-xl bg-teal-600 text-white text-xs font-bold">Sahkan</button>
        </form>
      `);
    }

    function confirmSignature(e, kind) {
      e.preventDefault();
      const nurse = getActiveNurseInfo();
      const code = document.getElementById('sign-confirm-code').value.trim().toUpperCase();
      if (code !== String(nurse.code).toUpperCase()) {
        showToast('Kode ID tidak sesuai dengan perawat bertugas', 'error');
        return;
      }
      closeModal();
      if (kind === 'canvas') commitCanvasSignature();
      else commitBarcodeSignature();
    }

    function commitCanvasSignature() {
      const canvas = document.getElementById('sig-canvas');
      const c = getActiveCase();
      const audit = makeAuditMeta();
      c.signatureDataUrl = canvas.toDataURL('image/png');
      c.signatureMeta = audit;
      touchMeta(c);
      saveState();
      renderLaporanTab();
      showToast(`TTD kanvas disahkan oleh ${audit.createdBy}`);
    }

    function commitBarcodeSignature() {
      const c = getActiveCase();
      const activeNurse = getActiveNurseInfo();
      const audit = makeAuditMeta();
      const svg = `
        <svg xmlns="http://www.w3.org/2000/svg" width="240" height="58" viewBox="0 0 240 58">
          <rect width="240" height="58" rx="6" fill="#f8fafc" stroke="#0f172a" stroke-width="1"/>
          <g fill="#0f172a">
            <rect x="10" y="8" width="3" height="30"/><rect x="16" y="8" width="1.5" height="30"/><rect x="21" y="8" width="4" height="30"/>
            <rect x="28" y="8" width="2" height="30"/><rect x="33" y="8" width="3.5" height="30"/><rect x="40" y="8" width="1.5" height="30"/>
            <rect x="45" y="8" width="4" height="30"/><rect x="52" y="8" width="2" height="30"/><rect x="57" y="8" width="3" height="30"/>
          </g>
          <text x="68" y="19" font-family="sans-serif" font-size="8.5" font-weight="bold" fill="#0f766e">TTD DIGITAL - ID TERCATAT</text>
          <text x="68" y="31" font-family="monospace" font-size="8.5" font-weight="bold" fill="#0f172a">${esc(activeNurse.code)} • ${esc(activeNurse.name)}</text>
          <text x="68" y="43" font-family="monospace" font-size="8" fill="#475569">RM:${esc(c.patient.rm)} • ${esc(audit.inputAt)}</text>
        </svg>
      `;
      c.signatureDataUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
      c.signatureMeta = audit;
      touchMeta(c);
      saveState();
      renderLaporanTab();
      showToast(`TTD digital (${activeNurse.code}) disematkan`);
    }

    function csvCell(v) {
      let s = String(v ?? '');
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // cegah injeksi formula di Excel
      return `"${s.replace(/"/g, '""')}"`;
    }

    function exportCaseCSV() {
      const c = getActiveCase();
      const activeNurse = getActiveNurseInfo();
      const val = x => (x === '' || x == null ? '-' : x);
      const rows = [
        ['Jam Klinis', 'Waktu Input Aktual (inputAt)', 'Pencatat (createdBy)', 'Kategori', 'Parameter / Deskripsi', 'Detail / Nilai'],
        ...c.vitals.map(v => [v.time, v.inputAt || v.time, v.createdBy || activeNurse.name, 'Vital Sign',
          `TD ${v.sbp}/${v.dbp} | MAP ${calcMAP(v.sbp, v.dbp)} | HR ${v.hr} | SpO2 ${v.spo2}% | EtCO2 ${val(v.etco2)} | Suhu ${val(v.temp)}`, v.note || '']),
        ...c.vitals.flatMap(v => toArray(v.edits).map(ed => [v.time, ed.at, ed.by, 'Revisi Vital Sign',
          `Nilai sebelum revisi: TD ${ed.prev?.sbp}/${ed.prev?.dbp} | HR ${ed.prev?.hr} | SpO2 ${ed.prev?.spo2}% | jam ${ed.prev?.time}`, `id ${v.id}`])),
        ...c.drugs.map(d => [d.time, d.inputAt || d.time, d.createdBy || activeNurse.name, d.cat === 'antibiotik' ? 'Antibiotik Profilaksis' : 'Obat', `${d.name} ${d.dose} ${d.unit}`, [d.phase ? (DRUG_PHASES[d.phase] || d.phase) : '', d.route].filter(Boolean).join(' | ')]),
        ...(c.askep || []).map(a => [a.time, a.inputAt || a.time, a.createdBy || activeNurse.name, 'Asuhan Keperawatan',
          `${a.dxCode || ''} ${a.dxLabel || ''} | b.d/d.d: ${a.etiologi || '-'} | SLKI ${a.slkiCode || ''} ${a.slkiLabel || ''}`,
          `SIKI: ${(a.siki || []).map(x => `${x.code} ${x.label} [${(x.tindakan || []).join('; ')}]`).join(' || ')} | Evaluasi: ${ASKEP_EVAL_LABEL[a.evaluasi] || 'Belum dievaluasi'}${a.evalNote ? ' - ' + a.evalNote : ''}`]),
        ...auditLog.filter(a => a.caseId === c.id).map(a => [a.time, `${a.date} ${a.time}`, a.nurse, `Aktivitas (${a.cat}/${a.action})`, a.detail, a.user || '']),
        ...c.fluids.map(f => [f.time, f.inputAt || f.time, f.createdBy || activeNurse.name, `Cairan (${f.dir})`, f.name, `${f.vol} mL`]),
        ...c.events.map(e => [e.time, e.inputAt || e.time, e.createdBy || activeNurse.name, 'Kejadian', e.desc, '']),
        ...(c.pacuHistory || []).map(p => [p.time, p.inputAt || p.time, p.createdBy || activeNurse.name, 'Skor PACU', `${p.scaleName}: ${p.score}`, p.ready ? 'Layak Pindah' : 'Observasi']),
        ...(c.handovers || []).map(h => [h.time, h.inputAt || h.time, h.createdBy || h.to, hoLabel(h), `${h.from} -> ${hoToText(h)}`, h.note || '']),
        ...Object.entries(c.tombstones || {}).map(([id, t]) => [t.item?.time || '', t.at || '', t.by || '', `DIHAPUS (${t.type})`,
          t.item ? JSON.stringify(t.item) : id, `dihapus oleh ${t.by || '-'}`])
      ];
      const csvContent = '\ufeff' + rows.map(r => r.map(csvCell).join(',')).join('\r\n');
      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const safe = s => String(s || '').replace(/[^\w\-]+/g, '_');
      a.href = url;
      a.download = `INTRA-OBS_${safe(c.patient.rm)}_${safe(c.patient.name)}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      logAudit('laporan', 'ubah', 'Rekap CSV & jejak audit diunduh');
      showToast('File CSV & Jejak Audit diunduh');
    }

    // Master Data Management
    function renderMasterDataLists() {
      document.getElementById('master-cases-list').innerHTML = state.cases.map(cs => `
        <div class="p-2.5 rounded-xl border ${cs.id === state.activeCaseId ? 'border-teal-500 bg-teal-50/50 dark:bg-teal-950/40' : 'border-slate-200 dark:border-slate-700'} flex items-center justify-between gap-2 text-xs">
          <div class="min-w-0">
            <div class="font-bold truncate">${esc(cs.patient.name)}</div>
            <div class="text-[11px] text-slate-500 tabular-nums">RM: ${esc(cs.patient.rm)} • ${esc(cs.patient.asa)}</div>
          </div>
          <button onclick="selectActiveCase('${esc(cs.id)}')" class="px-2.5 py-1 rounded-lg bg-slate-900 dark:bg-slate-700 text-white text-[11px] font-bold shrink-0">
            ${cs.id === state.activeCaseId ? 'Aktif' : 'Pilih'}
          </button>
        </div>
      `).join('') || '<div class="py-3 text-center text-xs text-slate-400">Belum ada pasien tersimpan.</div>';

      document.getElementById('master-staff-list').innerHTML = state.masterStaff.map(st => `
        <div class="p-2 rounded-xl bg-slate-50 dark:bg-ok-elevated flex items-center justify-between gap-2 text-xs">
          <div class="min-w-0">
            <div class="flex items-center gap-1.5">
              <span class="px-1.5 py-0.5 rounded text-[10px] font-bold ${st.role === 'span' ? 'bg-indigo-100 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-300' : 'bg-teal-100 text-teal-800 dark:bg-teal-950 dark:text-teal-300'}">${st.role === 'span' ? 'Sp.An' : 'Perawat'}</span>
              <span class="font-mono text-[11px] font-extrabold text-amber-700 dark:text-amber-300">${esc(st.code)}</span>
            </div>
            <div class="font-medium truncate mt-0.5">${esc(st.name)}</div>
            ${st.email ? `<div class="text-[10px] text-slate-500 dark:text-slate-400 truncate">${esc(st.email)}</div>` : ''}
          </div>
          <button onclick="removeMasterStaff('${esc(st.id)}')" class="text-rose-500 font-bold px-1.5 shrink-0">✕</button>
        </div>
      `).join('');
    }

    function addMasterStaff(e) {
      e.preventDefault();
      const role = document.getElementById('mst-role').value;
      const code = document.getElementById('mst-code').value.trim().toUpperCase();
      const name = document.getElementById('mst-name').value.trim();
      const email = (document.getElementById('mst-email')?.value || '').trim().toLowerCase();
      if (!name || !code) return;
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        showToast('Format email tidak valid', 'error');
        return;
      }
      if (state.masterStaff.some(s => s.code.toUpperCase() === code)) {
        showToast(`Kode ID ${code} sudah terdaftar`, 'error');
        return;
      }
      const staffRec = { id: 'st-' + Date.now(), role, code, name };
      if (email) staffRec.email = email;
      state.masterStaff.push(staffRec);
      document.getElementById('mst-code').value = '';
      document.getElementById('mst-name').value = '';
      if (document.getElementById('mst-email')) document.getElementById('mst-email').value = '';
      saveState(false);
      renderMasterDataLists();
      populatePhaseForms();
      showToast(`Staf ${name} (${code}) ditambahkan`);
    }

    function removeMasterStaff(id) {
      if (!confirm('Hapus staf ini dari master data?')) return;
      state.masterStaff = state.masterStaff.filter(s => s.id !== id);
      saveState(false);
      renderMasterDataLists();
      populatePhaseForms();
    }

    function selectActiveCase(caseId) {
      state.activeCaseId = caseId;
      saveState(false);
      refreshAllViews();
      showToast(`Beralih ke pasien ${getActiveCase().patient.name}`);
    }

    function pauseCaseTimer(c) {
      if (c && c.timerStartedAt) {
        c.timerSeconds = getElapsedSeconds(c);
        c.timerStartedAt = null;
        c.timerRunning = false;
        touchMeta(c);
      }
    }

    function openNewPatientModal() {
      const prev = getActiveCase();
      const prevRunning = !!(prev && prev.timerStartedAt);
      const cls = 'w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-sm';
      const lbl = 'block text-xs font-semibold text-slate-600 dark:text-slate-400 mb-1';
      const asaOpts = ['ASA I', 'ASA II', 'ASA III', 'ASA IV', 'ASA V', 'ASA I E', 'ASA II E', 'ASA III E']
        .map(a => `<option value="${a}">${a}</option>`).join('');
      let prevBlock = '';
      if (prevRunning) {
        const sec = getElapsedSeconds(prev);
        const dur = `${String(Math.floor(sec / 3600)).padStart(2, '0')}:${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}`;
        prevBlock = `
          <label class="flex items-start gap-2 p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-[11px] text-amber-900 dark:text-amber-200 cursor-pointer">
            <input type="checkbox" id="np-stop-prev" checked class="mt-0.5 w-4 h-4 accent-teal-600">
            <span>Hentikan timer anestesi <strong>${esc(prev.patient.name)}</strong> (sudah berjalan ${dur}). Hilangkan centang bila pasien itu masih dalam tindakan.</span>
          </label>`;
      }
      openModal('Pasien Baru', `
        <form onsubmit="submitNewPatient(event)" class="space-y-3">
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label class="${lbl}" for="np-name">Nama pasien</label>
              <input type="text" id="np-name" required autocomplete="off" placeholder="Tn. / Ny. ..." class="${cls}">
            </div>
            <div>
              <label class="${lbl}" for="np-rm">No. RM</label>
              <input type="text" id="np-rm" required autocomplete="off" placeholder="12-34-56" class="${cls} font-mono">
            </div>
          </div>
          <div class="grid grid-cols-3 gap-3">
            <div>
              <label class="${lbl}" for="np-age">Umur</label>
              <input type="text" id="np-age" inputmode="numeric" autocomplete="off" placeholder="40" class="${cls}">
            </div>
            <div>
              <label class="${lbl}" for="np-weight">BB (kg)</label>
              <input type="text" id="np-weight" inputmode="decimal" autocomplete="off" placeholder="60" class="${cls}">
            </div>
            <div>
              <label class="${lbl}" for="np-asa">ASA</label>
              <select id="np-asa" class="${cls} font-bold">${asaOpts}</select>
            </div>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label class="${lbl}" for="np-proc">Tindakan pembedahan</label>
              <input type="text" id="np-proc" autocomplete="off" placeholder="Opsional, bisa diisi nanti" class="${cls}">
            </div>
            <div>
              <label class="${lbl} !text-rose-600 dark:!text-rose-400" for="np-allergy">Riwayat alergi</label>
              <input type="text" id="np-allergy" autocomplete="off" placeholder="Tidak Ada / nama obat" class="${cls}">
            </div>
          </div>
          ${prevBlock}
          <div class="text-[11px] text-slate-500 dark:text-slate-400">Timer durasi anestesi pasien baru belum berjalan. Tekan <strong>Mulai</strong> saat anestesi dimulai.</div>
          <button type="submit" class="w-full py-2.5 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-extrabold transition">Buat pasien baru</button>
        </form>
      `);
      setTimeout(() => document.getElementById('np-name')?.focus(), 50);
    }

    function submitNewPatient(e) {
      e.preventDefault();
      const v = id => (document.getElementById(id)?.value || '').trim();
      const name = v('np-name');
      const rm = v('np-rm');
      if (!name || !rm) { showToast('Nama dan No. RM wajib diisi', 'error'); return; }
      const dupCases = findLocalCasesByRm(rm);
      if (dupCases.length) {
        const d = dupCases[0];
        if (confirm(`No. RM ${rm} sudah tercatat atas nama ${d.patient.name} (${d.date}).\n\nOK = buka kasus yang sudah ada\nBatal = kembali dan periksa No. RM`)) {
          closeModal();
          selectActiveCase(d.id);
        }
        return;
      }
      const age = v('np-age');
      const stopPrev = !!document.getElementById('np-stop-prev')?.checked;
      closeModal();
      createNewCase({
        name, rm,
        age: /^\d+$/.test(age) ? age + ' th' : age,
        weight: v('np-weight'),
        asa: v('np-asa'),
        allergy: v('np-allergy'),
        procedure: v('np-proc')
      }, { stopPrev });
    }

    function createNewCase(f = {}, opts = {}) {
      if (opts.stopPrev) pauseCaseTimer(getActiveCase());
      const id = 'case-' + Date.now();
      ensureLoggedInNurseStaff();
      const defaultNurse = getLoggedInNurseInfo();
      const audit = { createdBy: defaultNurse.name, inputAt: nowHHMMSS() };
      state.cases.unshift({
        id,
        date: todayLabel(),
        // Timer TIDAK jalan otomatis: dimulai manual lewat tombol Mulai saat anestesi dimulai
        timerSeconds: 0,
        timerRunning: false,
        timerStartedAt: null,
        tombstones: {},
        metaUpdatedAt: Date.now(),
        patient: {
          name: f.name || 'Pasien Baru OK',
          rm: f.rm || String(Math.floor(100000 + Math.random() * 900000)),
          age: f.age || '-',
          weight: f.weight || '-',
          asa: f.asa || 'ASA I',
          allergy: f.allergy || 'Tidak Ada',
          procedure: f.procedure || 'Tindakan Bedah',
          span: state.masterStaff.find(s => s.role === 'span')?.name || 'dr. Sp.An',
          surgeon: 'dr. Operator',
          nurse: defaultNurse.name,
          nurseCode: defaultNurse.code
        },
        signIn: { identitas: true, puasa: true, mesinObat: true, suctionAirway: true },
        technique: { type: 'GA - ETT (General Anesthesia)', airway: '', vent: '', line: '', linesJson: '', pos: '' },
        vitals: [], // sengaja kosong: tidak ada nilai karangan, perawat mencatat vital pertama secara manual
        drugs: [],
        fluids: [],
        events: [{ id: 'e-' + Date.now(), ts: Date.now(), time: nowHHMM(), desc: 'Pasien masuk kamar operasi', ...audit }],
        handovers: [],
        askep: [],
        sbar: { s: '', b: '', a: '', r: '' },
        pacuHistory: [],
        signatureDataUrl: null,
        signatureMeta: null,
        lastVitalTimestamp: Date.now()
      });
      state.activeCaseId = id;
      saveState();
      refreshAllViews();
      switchMainTab('intraop');
      setIntraPhase('identitas');
      showToast('Pasien baru dibuat. Catat vital pertama dan mulai timer.');
    }

    function resetDemoData() {
      if (!confirm('Hapus SEMUA data pasien di perangkat ini?\n\nJejak audit aktivitas tetap tersimpan. Ekspor CSV dulu bila perlu.')) return;
      logAudit('sistem', 'hapus', 'Seluruh data pasien di perangkat dihapus (reset)', null);
      localStorage.removeItem(STORAGE_KEY);
      state = normalizeState(JSON.parse(JSON.stringify(DEFAULT_STATE)));
      auditShadow = {};
      saveState(false);
      refreshAllViews();
      switchMainTab('intraop');
      showToast('Semua data pasien dihapus. Halaman awal kosong.');
    }

    // =========================================================================
    // DRAWER, ONE-HANDED BOTTOM SHEET & MODALS (OPERAN ID + BARCODE SCAN)
    // =========================================================================
    function openDrawer() {
      const list = document.getElementById('drawer-cases-list');
      list.innerHTML = state.cases.map(cs => `
        <button onclick="selectActiveCase('${esc(cs.id)}'); closeDrawer()" class="w-full p-2.5 rounded-xl border text-left transition ${cs.id === state.activeCaseId ? 'border-teal-500 bg-teal-50 dark:bg-teal-950/60' : 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-ok-elevated'}">
          <div class="flex items-center justify-between">
            <span class="text-xs font-extrabold">${esc(cs.patient.name)}</span>
            <span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-200 dark:bg-slate-800">${esc(cs.patient.asa)}</span>
          </div>
          <div class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">RM: ${esc(cs.patient.rm)} • ${esc(cs.patient.procedure)}</div>
        </button>
      `).join('') || '<div class="py-4 text-center text-xs text-slate-400">Belum ada pasien. Tekan "Pasien Baru".</div>';
      document.getElementById('nav-drawer-overlay').classList.remove('hidden');
    }

    function closeDrawer() {
      document.getElementById('nav-drawer-overlay').classList.add('hidden');
    }

    function openQuickSheet(type) {
      if (!requireActiveCase()) return;
      const titleEl = document.getElementById('sheet-title');
      const bodyEl = document.getElementById('sheet-body');
      const now = nowHHMM();

      if (type === 'vital') {
        titleEl.textContent = 'Input Cepat Vital Sign';
        bodyEl.innerHTML = `
          <div class="flex justify-end mb-2">
            <button type="button" onclick="copyPreviousVitalsToForm('sv')" class="px-3 py-1.5 rounded-xl bg-teal-50 dark:bg-teal-950 text-teal-700 dark:text-teal-300 border border-teal-200 dark:border-teal-800 text-xs font-bold">
              Salin Nilai Sebelumnya
            </button>
          </div>
          <form onsubmit="handleSheetVital(event)" class="space-y-3">
            <div class="grid grid-cols-3 gap-2">
              <div><label class="text-[11px] font-bold text-slate-500">Jam</label><input type="time" id="sv-time" value="${now}" required class="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-sm font-mono font-bold"></div>
              <div><label class="text-[11px] font-bold text-rose-500">Sistolik</label><input type="text" inputmode="decimal" id="sv-sbp" placeholder="120" required class="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-sm font-mono font-bold"></div>
              <div><label class="text-[11px] font-bold text-rose-500">Diastolik</label><input type="text" inputmode="decimal" id="sv-dbp" placeholder="80" required class="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-sm font-mono font-bold"></div>
            </div>
            <div class="grid grid-cols-4 gap-2">
              <div><label class="text-[11px] font-bold text-emerald-500">HR</label><input type="text" inputmode="decimal" id="sv-hr" placeholder="78" required class="w-full px-2.5 py-2.5 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-sm font-mono font-bold"></div>
              <div><label class="text-[11px] font-bold text-sky-500">SpO₂</label><input type="text" inputmode="decimal" id="sv-spo2" placeholder="99" required class="w-full px-2.5 py-2.5 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-sm font-mono font-bold"></div>
              <div><label class="text-[11px] font-bold text-amber-500">EtCO₂</label><input type="text" inputmode="decimal" id="sv-etco2" placeholder="35" class="w-full px-2.5 py-2.5 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-sm font-mono font-bold"></div>
              <div><label class="text-[11px] font-bold text-purple-500">Suhu</label><input type="text" inputmode="decimal" id="sv-temp" placeholder="36,5" class="w-full px-2.5 py-2.5 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-sm font-mono font-bold"></div>
            </div>
            <input type="text" id="sv-note" placeholder="Catatan singkat (opsional)" class="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-xs">
            <button type="submit" class="w-full py-3 rounded-xl bg-teal-600 text-white text-sm font-extrabold shadow-md">Simpan Vital Sign</button>
          </form>
        `;
      } else if (type === 'obat') {
        titleEl.textContent = 'Input Cepat Obat Anestesi';
        bodyEl.innerHTML = `
          <div class="flex flex-wrap gap-1.5 mb-2.5">
            <button type="button" onclick="fillDrugPreset('Propofol', '100', 'mg', 'IV Bolus', 'sd')" class="px-2.5 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-xs font-semibold">Propofol 100mg</button>
            <button type="button" onclick="fillDrugPreset('Fentanyl', '50', 'mcg', 'IV Bolus', 'sd')" class="px-2.5 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-xs font-semibold">Fentanyl 50mcg</button>
            <button type="button" onclick="fillDrugPreset('Ephedrine', '10', 'mg', 'IV Bolus', 'sd')" class="px-2.5 py-1.5 rounded-xl bg-rose-50 dark:bg-rose-950 text-rose-700 dark:text-rose-300 text-xs font-semibold">Ephedrine 10mg</button>
            <button type="button" onclick="fillDrugPreset('Atropine', '0.5', 'mg', 'IV Bolus', 'sd')" class="px-2.5 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-xs font-semibold">Atropine 0.5mg</button>
          </div>
          <form onsubmit="handleSheetDrug(event)" class="space-y-3">
            <input type="text" id="sd-name" placeholder="Nama Obat" required class="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-sm font-semibold">
            <div class="grid grid-cols-3 gap-2">
              <input type="text" inputmode="decimal" id="sd-dose" placeholder="Dosis" required class="px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-sm font-mono font-bold">
              <select id="sd-unit" class="px-2.5 py-2.5 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-xs font-bold"><option>mg</option><option>mcg</option><option>mL</option><option>gram</option></select>
              <input type="time" id="sd-time" value="${now}" class="px-2.5 py-2.5 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-xs font-mono">
            </div>
            <select id="sd-phase" aria-label="Fase pemberian obat" class="w-full px-3 py-2.5 rounded-xl bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800 text-xs font-bold text-indigo-800 dark:text-indigo-200">
              <option value="pre">Fase: Pre-op</option>
              <option value="induksi">Fase: Induksi</option>
              <option value="intra" selected>Fase: Intra-op</option>
              <option value="post">Fase: Post-op</option>
            </select>
            <select id="sd-route" class="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-xs font-semibold">
              <option value="IV Bolus">IV Bolus</option>
              <option value="Syringe Pump">Syringe Pump</option>
              <option value="Intratekal">Intratekal</option>
            </select>
            <button type="submit" class="w-full py-3 rounded-xl bg-indigo-600 text-white text-sm font-extrabold">Catat Obat</button>
          </form>
        `;
      } else if (type === 'cairan') {
        titleEl.textContent = 'Input Cepat Cairan / Balance';
        bodyEl.innerHTML = `
          <div class="flex flex-wrap gap-1.5 mb-2.5">
            <button type="button" onclick="fillFluidPreset('IN', 'Ringer Laktat (RL)', '500', 'sf')" class="px-2.5 py-1.5 rounded-xl bg-sky-50 dark:bg-sky-950 text-sky-700 dark:text-sky-300 text-xs font-bold">+ RL 500mL</button>
            <button type="button" onclick="fillFluidPreset('IN', 'NaCl 0.9%', '500', 'sf')" class="px-2.5 py-1.5 rounded-xl bg-sky-50 dark:bg-sky-950 text-sky-700 dark:text-sky-300 text-xs font-bold">+ NaCl 500mL</button>
            <button type="button" onclick="fillFluidPreset('EBL', 'Perdarahan (EBL)', '100', 'sf')" class="px-2.5 py-1.5 rounded-xl bg-rose-50 dark:bg-rose-950 text-rose-700 dark:text-rose-300 text-xs font-bold">- EBL 100mL</button>
            <button type="button" onclick="fillFluidPreset('URINE', 'Urine Output', '100', 'sf')" class="px-2.5 py-1.5 rounded-xl bg-amber-50 dark:bg-amber-950 text-amber-700 dark:text-amber-300 text-xs font-bold">- Urine 100mL</button>
          </div>
          <form onsubmit="handleSheetFluid(event)" class="space-y-3">
            <select id="sf-dir" class="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-sm font-bold">
              <option value="IN">Input Cairan (+)</option>
              <option value="EBL">Perdarahan / EBL (-)</option>
              <option value="URINE">Urine Output (-)</option>
            </select>
            <div class="grid grid-cols-3 gap-2">
              <input type="text" id="sf-name" placeholder="Jenis Cairan" required class="col-span-2 px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-sm">
              <input type="text" inputmode="decimal" id="sf-vol" placeholder="mL" required class="px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-sm font-mono font-bold">
            </div>
            <input type="time" id="sf-time" value="${now}" class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-xs font-mono">
            <button type="submit" class="w-full py-3 rounded-xl bg-sky-600 text-white text-sm font-extrabold">Simpan Cairan</button>
          </form>
        `;
      } else {
        titleEl.textContent = 'Catat Kejadian Klinis';
        bodyEl.innerHTML = `
          <div class="flex flex-wrap gap-1.5 mb-2.5">
            <button type="button" onclick="fillEventPreset('Induksi Anestesi dimulai', 'se')" class="px-2.5 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-xs font-semibold">Induksi</button>
            <button type="button" onclick="fillEventPreset('Intubasi ETT berhasil', 'se')" class="px-2.5 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-xs font-semibold">Intubasi</button>
            <button type="button" onclick="fillEventPreset('Insisi pembedahan', 'se')" class="px-2.5 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-xs font-semibold">Insisi</button>
            <button type="button" onclick="fillEventPreset('Ekstubasi sadar, napas spontan', 'se')" class="px-2.5 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-xs font-semibold">Ekstubasi</button>
          </div>
          <form onsubmit="handleSheetEvent(event)" class="space-y-3">
            <input type="time" id="se-time" value="${now}" class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-xs font-mono">
            <input type="text" id="se-desc" placeholder="Uraian kejadian..." required class="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-200 dark:border-slate-700 text-sm">
            <button type="submit" class="w-full py-3 rounded-xl bg-amber-600 text-white text-sm font-extrabold">Catat Kejadian</button>
          </form>
        `;
      }

      document.getElementById('bottom-sheet-overlay').classList.remove('hidden');
    }

    function closeQuickSheet() {
      document.getElementById('bottom-sheet-overlay').classList.add('hidden');
    }

    function handleSheetVital(e) {
      e.preventDefault();
      const ok = addVitalRecord(
        document.getElementById('sv-time').value,
        document.getElementById('sv-sbp').value,
        document.getElementById('sv-dbp').value,
        document.getElementById('sv-hr').value,
        document.getElementById('sv-spo2').value,
        document.getElementById('sv-etco2').value,
        document.getElementById('sv-temp').value,
        document.getElementById('sv-note').value
      );
      if (ok) closeQuickSheet();
    }

    function handleSheetDrug(e) {
      e.preventDefault();
      const ok = addDrugRecord(
        document.getElementById('sd-time').value,
        document.getElementById('sd-name').value,
        document.getElementById('sd-dose').value,
        document.getElementById('sd-unit').value,
        document.getElementById('sd-route').value,
        document.getElementById('sd-phase').value
      );
      if (ok) closeQuickSheet();
    }

    function handleSheetFluid(e) {
      e.preventDefault();
      const ok = addFluidRecord(
        document.getElementById('sf-time').value,
        document.getElementById('sf-dir').value,
        document.getElementById('sf-name').value,
        document.getElementById('sf-vol').value
      );
      if (ok) closeQuickSheet();
    }

    function handleSheetEvent(e) {
      e.preventDefault();
      const ok = addEventRecord(
        document.getElementById('se-time').value,
        document.getElementById('se-desc').value
      );
      if (ok) closeQuickSheet();
    }

    // Generic Modals & Camera BarcodeDetector Helper
    function stopBarcodeCamera() {
      if (barcodeScanRaf) {
        cancelAnimationFrame(barcodeScanRaf);
        barcodeScanRaf = null;
      }
      if (activeCameraStream) {
        activeCameraStream.getTracks().forEach(t => t.stop());
        activeCameraStream = null;
      }
      activeCameraOwner = null;
      document.querySelectorAll('video.home-cam').forEach(v => {
        try { v.pause(); } catch (e) {}
        v.srcObject = null;
        v.classList.add('hidden');
      });
    }

    function openModal(title, html) {
      stopBarcodeCamera();
      document.getElementById('modal-title').textContent = title;
      document.getElementById('modal-body').innerHTML = html;
      document.getElementById('modal-overlay').classList.remove('hidden');
    }

    function closeModal() {
      stopBarcodeCamera();
      document.getElementById('modal-overlay').classList.add('hidden');
    }

    // opts (opsional): { videoId, statusId, owner } — dipakai halaman awal agar tidak bentrok dengan elemen di modal
    async function startCameraBarcodeScanner(targetInputId, onDetectedCallback, opts = {}) {
      const videoEl = document.getElementById(opts.videoId || 'barcode-video-preview');
      const statusEl = document.getElementById(opts.statusId || 'barcode-cam-status');
      if (!videoEl) return;
      const setStatus = msg => {
        if (!statusEl) return;
        statusEl.textContent = msg;
        statusEl.classList.remove('hidden');
      };

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setStatus('Kamera tidak tersedia — gunakan scanner eksternal, ketik, atau tempel kode.');
        return;
      }
      if (!('BarcodeDetector' in window)) {
        // Tanpa BarcodeDetector kamera tidak bisa membaca kode: jangan nyalakan kamera sia-sia
        setStatus('Browser ini belum mendukung pemindaian kamera — gunakan scanner eksternal, ketik, atau tempel kode.');
        return;
      }

      try {
        activeCameraStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'environment' }
        });
        activeCameraOwner = opts.owner || 'modal';
        videoEl.srcObject = activeCameraStream;
        videoEl.classList.remove('hidden');
        await videoEl.play();

        if ('BarcodeDetector' in window) {
          const detector = new window.BarcodeDetector({
            formats: ['code_128', 'code_39', 'ean_13', 'qr_code', 'codabar']
          });
          setStatus('Arahkan barcode ke bingkai kamera...');

          const scanLoop = async () => {
            if (!activeCameraStream) return;
            try {
              const codes = await detector.detect(videoEl);
              if (codes && codes.length > 0 && codes[0].rawValue) {
                const rawVal = codes[0].rawValue.trim();
                const inp = document.getElementById(targetInputId);
                if (inp) inp.value = rawVal;
                stopBarcodeCamera();
                if (onDetectedCallback) onDetectedCallback(rawVal);
                return;
              }
            } catch (err) {}
            barcodeScanRaf = requestAnimationFrame(scanLoop);
          };
          scanLoop();
        }
      } catch (err) {
        stopBarcodeCamera();
        setStatus('Izin kamera ditolak atau kamera tidak bisa dibuka — ketik atau tempel kode.');
      }
    }

    function openBarcodeModal() {
      openModal('Scan Barcode Gelang Pasien / No. RM', `
        <div class="space-y-3">
          <div class="p-3 rounded-xl bg-slate-900 text-center border border-slate-700 space-y-2">
            <video id="barcode-video-preview" playsinline muted class="hidden w-full h-36 object-cover rounded-lg bg-black"></video>
            <div id="barcode-cam-status" class="text-[11px] text-slate-300">Gunakan kamera, USB/Bluetooth scanner, atau ketik No. RM manual:</div>
            <button type="button" onclick="startCameraBarcodeScanner('barcode-rm-input', () => lookupRMValue())" class="px-3 py-1.5 rounded-lg bg-sky-600 text-white text-xs font-bold">
              📷 Aktifkan Kamera Scan
            </button>
          </div>
          <form onsubmit="handleBarcodeLookup(event)" class="flex gap-2">
            <input type="text" id="barcode-rm-input" placeholder="No. RM (mis. 14-09-22)" required autofocus class="flex-1 px-3 py-2 rounded-xl bg-slate-50 dark:bg-ok-elevated border border-slate-300 dark:border-slate-700 text-xs font-mono">
            <button type="submit" class="px-4 py-2 rounded-xl bg-teal-600 text-white text-xs font-bold">Cari / Muat</button>
          </form>
        </div>
      `);
    }

    function lookupRMValue() {
      const rm = document.getElementById('barcode-rm-input').value.trim();
      const found = state.cases.find(c => c.patient.rm === rm);
      if (found) {
        selectActiveCase(found.id);
        closeModal();
      } else {
        showToast(`RM ${rm} tidak ditemukan di daftar aktif`, 'error');
      }
    }

    function handleBarcodeLookup(e) {
      e.preventDefault();
      lookupRMValue();
    }

    function openCaseSwitcherModal() {
      openModal('Pilih Pasien / Kasus Aktif', `
        <div class="space-y-2">
          ${state.cases.map(cs => `
            <button onclick="selectActiveCase('${esc(cs.id)}'); closeModal()" class="w-full p-3 rounded-xl border text-left flex items-center justify-between ${cs.id === state.activeCaseId ? 'border-teal-500 bg-teal-50 dark:bg-teal-950/60' : 'border-slate-200 dark:border-slate-700'}">
              <div>
                <div class="text-xs font-extrabold">${esc(cs.patient.name)} (${esc(cs.patient.asa)})</div>
                <div class="text-[11px] text-slate-500 tabular-nums">RM: ${esc(cs.patient.rm)} • ${esc(cs.patient.procedure)}</div>
              </div>
              <span class="text-xs font-bold text-teal-600">${cs.id === state.activeCaseId ? 'Aktif' : 'Buka →'}</span>
            </button>
          `).join('')}
          <button onclick="openNewPatientModal()" class="w-full py-2.5 rounded-xl bg-teal-600 text-white text-xs font-bold mt-2">+ Pasien Baru</button>
        </div>
      `);
    }

    // =========================================================================
    // OPERAN ID PERAWAT ANESTESI (SCAN BARCODE ID UNIK + FALLBACK MANUAL)
    // =========================================================================
    // =========================================================================
    // MASTER REFRESH & INITIALIZATION
    // =========================================================================
    // =========================================================================
    // HALAMAN AWAL: sapaan, input pasien baru (scan / manual), terima pasien
    // =========================================================================
    const ASA_OPTIONS = ['ASA I', 'ASA II', 'ASA III', 'ASA IV', 'ASA V', 'ASA I E', 'ASA II E', 'ASA III E'];
    let homePane = 'new';
    let homeDupConfirmedKey = null;
    let homeCloudCache = [];
    let homeCloudBusy = false;
    let homeReceiveBusy = false;
    let homeWasShown = false;

    // ---------- Identitas pengguna & sapaan ----------
    function titleCaseName(str) {
      return String(str || '').split(/\s+/).filter(Boolean)
        .map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
    }
    function emailPrefixName(email) {
      const prefix = String(email || '').split('@')[0];
      const cleaned = prefix.replace(/[._\-+]+/g, ' ').replace(/\d+$/, '').replace(/\s+/g, ' ').trim();
      return titleCaseName(cleaned) || 'Perawat';
    }
    // "Ns. Dimas Suryo, S.Kep" -> "Dimas Suryo"
    function stripStaffTitle(name) {
      return String(name || '').split(',')[0].replace(/^\s*(ns\.?|ners)\s+/i, '').trim();
    }
    function findStaffForAccount(email) {
      const e = String(email || '').trim().toLowerCase();
      if (!e) return null;
      const nurses = (state.masterStaff || []).filter(st => st.role === 'nurse');
      const byEmail = nurses.find(st => String(st.email || '').trim().toLowerCase() === e);
      if (byEmail) return byEmail;
      // Cadangan: prefix email sama persis dengan kode ID atau nama (tanpa gelar), mis. dimas.suryo@ -> Ns. Dimas Suryo
      const norm = x => String(x || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
      const np = norm(e.split('@')[0]);
      if (!np) return null;
      return nurses.find(st => norm(st.code) === np || norm(stripStaffTitle(st.name)) === np) || null;
    }
    function getCurrentNurseIdentity() {
      const email = authSession ? authSession.email : '';
      const staff = findStaffForAccount(email);
      return { email, staff, name: staff ? staff.name : emailPrefixName(email), code: staff ? staff.code : '' };
    }
    function getAccountDisplayName() {
      const id = getCurrentNurseIdentity();
      return id.staff ? (stripStaffTitle(id.staff.name) || id.staff.name) : id.name;
    }
    function buildGreeting() {
      return `Hai Ners ${getAccountDisplayName()}, mau bius siapa hari ini?`;
    }
    function updateHomeGreeting() {
      const t = document.getElementById('home-greeting-text');
      if (!t) return;
      t.textContent = authSession ? buildGreeting() : 'Mau bius siapa hari ini?';
      const sub = document.getElementById('home-greeting-sub');
      if (sub) sub.textContent = [authSession ? authSession.email : '', 'Unit ' + (fbConfig.unitCode || 'OK-01'), todayLabel()].filter(Boolean).join(' • ');
    }

    // ---------- Util umum ----------
    const normRm = v => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
    function findLocalCasesByRm(rm) {
      const k = normRm(rm);
      if (!k) return [];
      return state.cases.filter(c => normRm(c.patient && c.patient.rm) === k);
    }
    function caseIdDate(id) {
      const m = /^case-(\d{10,13})$/.exec(String(id || ''));
      if (!m) return null;
      const d = new Date(Number(m[1]));
      return isNaN(d.getTime()) ? null : d;
    }
    function fmtDateTimeShort(d) {
      return `${String(d.getDate()).padStart(2, '0')} ${BULAN_ID[d.getMonth()]} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    }
    function setFeedback(id, type, text) {
      const el = document.getElementById(id);
      if (!el) return;
      if (!text) { el.className = 'hidden'; el.textContent = ''; return; }
      const tone = {
        ok: 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-300 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200',
        err: 'bg-rose-50 dark:bg-rose-950/40 border-rose-300 dark:border-rose-800 text-rose-800 dark:text-rose-200',
        warn: 'bg-amber-50 dark:bg-amber-950/40 border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200',
        info: 'bg-slate-50 dark:bg-ok-elevated border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
      }[type] || '';
      el.className = 'p-2.5 rounded-xl border text-[11px] font-semibold leading-relaxed ' + tone;
      el.textContent = text;
    }
    function flashField(el) {
      el.classList.remove('scan-flash');
      void el.offsetWidth;
      el.classList.add('scan-flash');
      setTimeout(() => el.classList.remove('scan-flash'), 1500);
    }

    // ---------- Parsing barcode identitas ----------
    function normalizeAsa(v) {
      const m = String(v ?? '').toUpperCase().match(/\b(?:ASA\s*)?(IV|V|I{1,3}|[1-5])\s*-?\s*(E)?\b/);
      if (!m) return '';
      const roman = { '1': 'I', '2': 'II', '3': 'III', '4': 'IV', '5': 'V' }[m[1]] || m[1];
      const out = `ASA ${roman}${m[2] ? ' E' : ''}`;
      return ASA_OPTIONS.includes(out) ? out : '';
    }
    function normalizeAge(v) {
      const s = String(v ?? '').trim();
      if (/^\d+$/.test(s)) return s;
      const m = s.match(/^(\d+)\s*(?:th|thn|tahun|yo|y)\.?$/i);
      return m ? m[1] : s;
    }
    function normalizeWeight(v) {
      return String(v ?? '').replace(/kg/i, '').replace(',', '.').trim();
    }
    function isPlausibleRm(rm) {
      return /^[A-Za-z0-9][A-Za-z0-9\-./]{1,29}$/.test(rm) && /\d/.test(rm);
    }
    // Hasil: { rm, name, age, weight, asa, procedure, allergy, format: 'rm' | 'pipe' | 'json' } atau null
    function parsePatientBarcode(raw) {
      const text = String(raw ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
      if (!text) return null;
      const make = (o, format) => {
        const rm = String(o.rm ?? '').trim();
        if (!isPlausibleRm(rm)) return null;
        const allergy = Array.isArray(o.allergy) ? o.allergy.join(', ') : String(o.allergy ?? '').trim();
        return {
          rm,
          name: String(o.name ?? '').trim(),
          age: normalizeAge(o.age),
          weight: normalizeWeight(o.weight),
          asa: normalizeAsa(o.asa),
          procedure: String(o.procedure ?? '').trim(),
          allergy,
          format
        };
      };
      if (text[0] === '{') {
        let obj = null;
        try { obj = JSON.parse(text); } catch (e) { return null; }
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
        const low = {};
        Object.keys(obj).forEach(k => { low[k.toLowerCase()] = obj[k]; });
        const pick = (...keys) => { for (const k of keys) if (low[k] !== undefined && low[k] !== null) return low[k]; return ''; };
        return make({
          rm: pick('rm', 'no_rm', 'norm', 'mrn'),
          name: pick('nama', 'name'),
          age: pick('umur', 'age'),
          weight: pick('bb', 'berat', 'berat_badan', 'weight'),
          asa: pick('asa'),
          procedure: pick('tindakan', 'prosedur', 'procedure'),
          allergy: pick('alergi', 'allergy', 'allergies')
        }, 'json');
      }
      if (text.includes('|')) {
        const f = text.split('|').map(x => x.trim());
        return make({ rm: f[0], name: f[1], age: f[2], weight: f[3], asa: f[4], procedure: f[5], allergy: f[6] }, 'pipe');
      }
      return make({ rm: text }, 'rm');
    }

    // ---------- Panel & kamera ----------
    function setHomePane(p) {
      homePane = p === 'receive' ? 'receive' : 'new';
      [['new', 'home-pane-new', 'home-seg-new'], ['receive', 'home-pane-receive', 'home-seg-receive']].forEach(([k, paneId, segId]) => {
        const on = homePane === k;
        document.getElementById(paneId)?.classList.toggle('hidden', !on);
        const seg = document.getElementById(segId);
        if (seg) {
          seg.setAttribute('aria-selected', on ? 'true' : 'false');
          seg.className = 'py-2 rounded-lg text-xs font-extrabold transition ' +
            (on ? 'bg-white dark:bg-ok-surface text-teal-700 dark:text-teal-300 shadow-xs' : 'text-slate-500 dark:text-slate-400');
        }
      });
      // Di ponsel hanya satu panel terlihat: matikan kamera panel yang disembunyikan
      if (window.innerWidth < 768 && activeCameraOwner && activeCameraOwner !== 'home-' + homePane && String(activeCameraOwner).indexOf('home') === 0) {
        stopBarcodeCamera();
      }
    }

    function toggleHomeCamera(kind) {
      const owner = 'home-' + kind;
      if (activeCameraStream && activeCameraOwner === owner) {
        stopBarcodeCamera();
        const st = document.getElementById(`home-${kind}-cam-status`);
        if (st) st.classList.add('hidden');
        return;
      }
      stopBarcodeCamera();
      const isNew = kind === 'new';
      startCameraBarcodeScanner(
        isNew ? 'hn-scan' : 'rc-scan',
        raw => (isNew ? handleHomeScan(raw) : handleReceiveScan(raw, 'kamera')),
        { videoId: `home-${kind}-video`, statusId: `home-${kind}-cam-status`, owner }
      );
    }

    function homeScanPaste(e, kind) {
      // Beri waktu browser menempel ke kolom, lalu proses otomatis
      const input = e.target;
      setTimeout(() => {
        const val = input.value;
        if (!val.trim()) return;
        if (kind === 'new') handleHomeScan(val);
        else handleReceiveScan(val, 'tempel');
      }, 0);
    }

    function focusHomeScanIfDesktop() {
      if (appLocked || !authVerified) return;
      if (!(window.matchMedia && window.matchMedia('(pointer: fine)').matches)) return; // ponsel: jangan paksa keyboard
      if (!document.getElementById('modal-overlay').classList.contains('hidden')) return;
      setTimeout(() => {
        const a = document.getElementById('hn-scan');
        const b = document.getElementById('rc-scan');
        (a && a.offsetParent !== null ? a : b)?.focus();
      }, 80);
    }

    // ---------- PASIEN BARU: scan -> isi form, duplikasi RM, simpan ----------
    function resetHomeNewForm() {
      ['hn-name', 'hn-rm', 'hn-age', 'hn-weight', 'hn-proc', 'hn-allergy'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
      });
      const asa = document.getElementById('hn-asa');
      if (asa) asa.value = 'ASA I';
      homeDupConfirmedKey = null;
      renderHomeDup();
    }

    function fillHomeNewForm(p) {
      resetHomeNewForm(); // scan = pasien baru: jangan campur dengan isian pasien sebelumnya
      [['hn-name', p.name], ['hn-rm', p.rm], ['hn-age', p.age], ['hn-weight', p.weight], ['hn-asa', p.asa], ['hn-proc', p.procedure], ['hn-allergy', p.allergy]]
        .forEach(([id, val]) => {
          if (!val) return;
          const el = document.getElementById(id);
          if (!el) return;
          el.value = val;
          flashField(el);
        });
    }

    function submitHomeScan(e) {
      e.preventDefault();
      const val = document.getElementById('hn-scan').value;
      if (!val.trim()) return;
      handleHomeScan(val);
    }

    function handleHomeScan(raw) {
      const p = parsePatientBarcode(raw);
      if (!p) {
        setFeedback('hn-scan-feedback', 'err', 'Barcode tidak dikenali. Gunakan No. RM saja, RM|Nama|Umur|BB|ASA|Tindakan|Alergi, atau JSON dengan kunci rm.');
        return false;
      }
      fillHomeNewForm(p);
      const input = document.getElementById('hn-scan');
      if (input) input.value = '';
      const label = { rm: 'No. RM saja', pipe: 'format lengkap (pipa)', json: 'format lengkap (JSON)' }[p.format];
      const bits = [p.name, 'RM ' + p.rm, p.age ? p.age + (/^\d+$/.test(p.age) ? ' th' : '') : ''].filter(Boolean);
      setFeedback('hn-scan-feedback', 'ok',
        `✓ Terbaca (${label}): ${bits.join(' • ')}. ` + (p.format === 'rm' ? 'Lengkapi nama dan data lain di bawah.' : 'Periksa lalu tekan Buat pasien baru.'));
      renderHomeDup();
      if (!p.name) document.getElementById('hn-name')?.focus();
      return true;
    }

    function renderHomeDup() {
      const box = document.getElementById('hn-dup');
      if (!box) return;
      const rm = (document.getElementById('hn-rm')?.value || '').trim();
      const dups = rm ? findLocalCasesByRm(rm) : [];
      if (!dups.length) { box.className = 'hidden'; box.innerHTML = ''; return; }
      const d = dups[0];
      const confirmed = homeDupConfirmedKey === normRm(rm);
      box.className = 'p-3 rounded-xl border text-xs space-y-2 ' + (confirmed
        ? 'bg-slate-50 dark:bg-ok-elevated border-slate-300 dark:border-slate-600'
        : 'bg-amber-50 dark:bg-amber-950/40 border-amber-400 dark:border-amber-700');
      box.innerHTML = `
        <div class="font-extrabold ${confirmed ? 'text-slate-700 dark:text-slate-200' : 'text-amber-900 dark:text-amber-200'}">
          ${confirmed ? 'Duplikasi dikonfirmasi — kasus baru dengan No. RM yang sama akan dibuat.' : '⚠ No. RM ini sudah tercatat di perangkat.'}
        </div>
        <div class="text-slate-600 dark:text-slate-300">
          ${esc(d.patient.name)} • RM ${esc(d.patient.rm)} • ${esc(d.patient.asa)}${d.patient.procedure ? ' • ' + esc(d.patient.procedure) : ''} • ${esc(d.date)}${dups.length > 1 ? ` (+${dups.length - 1} kasus lain)` : ''}
        </div>
        <div class="flex flex-wrap gap-2">
          <button type="button" data-id="${esc(d.id)}" onclick="selectActiveCase(this.dataset.id)" class="px-3 min-h-9 rounded-lg bg-teal-600 text-white text-xs font-extrabold">Buka kasus yang ada</button>
          ${confirmed ? '' : '<button type="button" onclick="confirmHomeDup()" class="px-3 min-h-9 rounded-lg bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-600 text-xs font-bold">Tetap buat kasus baru</button>'}
        </div>`;
    }

    function confirmHomeDup() {
      const rm = (document.getElementById('hn-rm')?.value || '').trim();
      homeDupConfirmedKey = normRm(rm);
      renderHomeDup();
    }

    function submitHomeNewPatient(e) {
      e.preventDefault();
      const v = id => (document.getElementById(id)?.value || '').trim();
      const name = v('hn-name');
      const rm = v('hn-rm');
      if (!name || !rm) { showToast('Nama dan No. RM wajib diisi', 'error'); return; }
      if (findLocalCasesByRm(rm).length && homeDupConfirmedKey !== normRm(rm)) {
        renderHomeDup();
        document.getElementById('hn-dup')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        showToast(`No. RM ${rm} sudah ada. Buka kasus yang ada atau konfirmasi duplikasi.`, 'error');
        return;
      }
      const weight = normalizeWeight(v('hn-weight'));
      if (weight && !/^\d+(\.\d+)?$/.test(weight)) { showToast('BB harus berupa angka (kg)', 'error'); return; }
      const age = normalizeAge(v('hn-age'));
      createNewCase({
        name, rm,
        age: /^\d+$/.test(age) ? age + ' th' : age,
        weight,
        asa: v('hn-asa'),
        allergy: v('hn-allergy'),
        procedure: v('hn-proc')
      });
      resetHomeNewForm();
      setFeedback('hn-scan-feedback', null);
    }

    // ---------- TERIMA PASIEN: pencarian lokal -> cloud, catat handover, buka observasi ----------
    function extractReceiveKey(raw) {
      const s = String(raw ?? '').replace(/[\r\n\t]+/g, ' ').trim();
      if (!s) return '';
      if (/^case-/i.test(s) && isSafeId(s)) return s;
      const p = parsePatientBarcode(s);
      if (p && p.rm) return p.rm;
      return '';
    }
    function findLocalCaseByKey(key) {
      const byId = state.cases.find(c => c.id === key);
      if (byId) return byId;
      const k = normRm(key);
      if (!k) return null;
      return state.cases.find(c => normRm(c.patient && c.patient.rm) === k) || null; // state.cases: terbaru di depan
    }

    function cloudSyncAvailable() {
      const unit = (fbConfig.unitCode || 'OK-01').trim();
      if (!fbConfig.enabled || !fbConfig.databaseURL) return { ok: false, msg: 'Sinkronisasi unit nonaktif. Aktifkan di Firebase Sync & Unit untuk mencari di cloud.' };
      if (!/^https:\/\//i.test(fbConfig.databaseURL)) return { ok: false, msg: 'Database URL harus diawali https://' };
      if (!authSession) return { ok: false, msg: 'Belum masuk akun. Masuk dulu untuk memakai sinkronisasi unit.' };
      if (!navigator.onLine) return { ok: false, msg: 'Perangkat sedang offline, cloud unit ' + unit + ' tidak bisa diakses.' };
      return { ok: true, unit };
    }
    function cloudErrorText(e) {
      const m = String((e && e.message) || e);
      if (m === 'AUTH_HTTP') return 'Ditolak Firebase (401/403): periksa login akun, Rules, dan Kode Unit.';
      if (m === 'NETWORK') return 'Gagal terhubung ke Firebase. Periksa koneksi internet.';
      if (m === 'AUTH_NO_SESSION') return 'Sesi login tidak tersedia. Silakan masuk ulang.';
      return 'Gagal mengambil data unit (' + m + ').';
    }
    async function cloudGetJson(path, extraQuery) {
      const base = fbConfig.databaseURL.replace(/\/+$/, '');
      const unit = encodeURIComponent((fbConfig.unitCode || 'OK-01').trim());
      const authQuery = await getFirebaseAuthQuery();
      const q = [authQuery.replace(/^\?/, ''), extraQuery].filter(Boolean).join('&');
      let res;
      try { res = await fetch(`${base}/units/${unit}/${path}.json${q ? '?' + q : ''}`); } catch (e) { throw new Error('NETWORK'); }
      if (res.status === 401 || res.status === 403) throw new Error('AUTH_HTTP');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }
    // Ringkasan kasus unit (maks. 30 terbaru): hanya kunci + data pasien, tanpa mengunduh seluruh rekam vital
    async function fetchCloudSummaries() {
      const keys = await cloudGetJson('cases', 'shallow=true');
      const fin = await fetchCloudFinalizedIds();
      const ids = Object.keys(keys && typeof keys === 'object' ? keys : {}).filter(isSafeId)
        .filter(id => !fin.has(id) && !isFinalizedCase(id)).sort().reverse().slice(0, 30);
      if (!ids.length) return [];
      const rows = await Promise.all(ids.map(async id => {
        try {
          const p = await cloudGetJson('cases/' + encodeURIComponent(id) + '/patient');
          return p && typeof p === 'object' ? { id, patient: p } : null;
        } catch (e) { return e && e.message === 'AUTH_HTTP' ? 'AUTH' : null; }
      }));
      if (rows.includes('AUTH')) throw new Error('AUTH_HTTP');
      const list = rows.filter(r => r && r !== 'AUTH');
      if (!list.length) throw new Error('data pasien tidak terbaca');
      return list;
    }
    async function findCloudCase(key) {
      if (/^case-/i.test(key) && isSafeId(key)) {
        if (isFinalizedCase(key)) return null;
        if ((await fetchCloudFinalizedIds()).has(key)) return null;
        const remote = await cloudGetJson('cases/' + encodeURIComponent(key));
        if (remote && typeof remote === 'object') return { id: key, remote };
      }
      const k = normRm(key);
      const list = await fetchCloudSummaries();
      homeCloudCache = list;
      const hit = list.find(r => normRm(r.patient && r.patient.rm) === k);
      if (!hit) return null;
      const remote = await cloudGetJson('cases/' + encodeURIComponent(hit.id));
      return remote && typeof remote === 'object' ? { id: hit.id, remote } : null;
    }

    function buildCaseFromRemote(id, r) {
      const strMap = o => {
        const out = {};
        if (o && typeof o === 'object') Object.keys(o).forEach(f => { out[f] = String(o[f] ?? ''); });
        return out;
      };
      const tomb = {};
      const rt = r.tombstones && typeof r.tombstones === 'object' ? r.tombstones : {};
      Object.keys(rt).forEach(k => {
        if (!isSafeId(k)) return;
        const t = sanitizeTombstone(rt[k]);
        if (t) tomb[k] = t;
      });
      const signIn = {};
      if (r.signIn && typeof r.signIn === 'object') Object.keys(r.signIn).forEach(f => { signIn[f] = !!r.signIn[f]; });
      const hasSig = typeof r.signatureDataUrl === 'string' && /^data:image\/(png|svg\+xml)/.test(r.signatureDataUrl);
      const startedAt = typeof r.timerStartedAt === 'number' && r.timerStartedAt ? r.timerStartedAt : null;
      return normalizeCase({
        id,
        date: String(r.date || todayLabel()),
        timerSeconds: Number(r.timerSeconds) || 0,
        timerRunning: !!startedAt,
        timerStartedAt: startedAt,
        tombstones: tomb,
        metaUpdatedAt: Number(r.metaUpdatedAt) || 0,
        metaUpdatedBy: typeof r.metaUpdatedBy === 'string' ? r.metaUpdatedBy.slice(0, 40) : '',
        metaSyncedAt: Number(r.metaUpdatedAt) || 0,
        patient: { name: '', rm: '', age: '-', weight: '-', asa: 'ASA I', allergy: 'Tidak Ada', procedure: '', diagnosis: '', history: '', span: '', surgeon: '', nurse: '', nurseCode: '', ...strMap(r.patient) },
        technique: { type: 'GA - ETT (General Anesthesia)', airway: '', vent: '', line: '', linesJson: '', pos: '', ...strMap(r.technique) },
        signIn,
        sbar: { s: '', b: '', a: '', r: '', ...strMap(r.sbar) },
        vitals: r.vitals, drugs: r.drugs, fluids: r.fluids, events: r.events,
        handovers: r.handovers, askep: r.askep, pacuHistory: r.pacuHistory,
        signatureDataUrl: hasSig ? r.signatureDataUrl : null,
        signatureMeta: hasSig && r.signatureMeta && typeof r.signatureMeta === 'object' ? r.signatureMeta : null
      });
    }

    // Catat serah terima ke riwayat kasus (ikut tersinkron), jadikan kasus aktif, lalu buka halaman observasi
    function receiveCase(c, meta) {
      const me = getCurrentNurseIdentity();
      const unit = (fbConfig.unitCode || 'OK-01').trim();
      if (meta.imported) {
        state.cases.unshift(c);
        auditShadow[c.id] = auditSnapCase(c); // supaya tidak tercatat sebagai "pasien baru dibuat"
        logAudit('pasien', 'terima', `Pasien diimpor dari cloud unit ${unit}: ${c.patient.name} (RM ${c.patient.rm})`, c);
      }
      const prevName = String(c.patient.nurse || '').trim();
      const prevCode = String(c.patient.nurseCode || '').trim();
      const sourceLabel = meta.source === 'cloud' ? `cloud unit ${unit}` : 'penyimpanan lokal perangkat';
      c.handovers = c.handovers || [];
      c.handovers.push({
        id: makeId('ho'),
        ts: Date.now(),
        time: nowHHMM(),
        from: prevName || '-',
        fromCode: prevCode,
        to: me.name,
        toCode: me.code,
        note: `Terima pasien via ${meta.via || 'scan'} • sumber: ${sourceLabel} • RM ${c.patient.rm} • ${c.id}`,
        kind: 'terima',
        source: meta.source,
        via: meta.via || 'scan',
        rm: String(c.patient.rm || ''),
        caseRef: c.id,
        receivedByEmail: me.email,
        createdBy: me.name,
        inputAt: nowHHMMSS()
      });
      c.patient.nurse = me.name;
      c.patient.nurseCode = me.code;
      touchMeta(c);
      state.activeCaseId = c.id;
      saveState();
      refreshAllViews();
      switchMainTab('intraop');
      setIntraPhase('monitoring');
      showToast(`Pasien ${c.patient.name} diterima (${meta.source === 'cloud' ? 'cloud' : 'lokal'}). Observasi dibuka.`);
    }

    function setReceiveBusy(on) {
      const b = document.getElementById('rc-scan-btn');
      if (b) { b.disabled = on; b.textContent = on ? 'Mencari...' : 'Terima'; }
    }

    function submitReceiveScan(e) {
      e.preventDefault();
      const val = document.getElementById('rc-scan').value;
      if (!val.trim()) return;
      handleReceiveScan(val, 'scanner/ketik');
    }

    async function handleReceiveScan(raw, via = 'scan') {
      if (homeReceiveBusy) return;
      const key = extractReceiveKey(raw);
      if (!key) {
        setFeedback('rc-feedback', 'err', 'Kode tidak dikenali. Gunakan No. RM, ID kasus, atau barcode identitas lengkap.');
        return;
      }
      homeReceiveBusy = true;
      setReceiveBusy(true);
      const input = document.getElementById('rc-scan');
      try {
        const local = findLocalCaseByKey(key);
        if (local) {
          if (input) input.value = '';
          setFeedback('rc-feedback', null);
          receiveCase(local, { source: 'lokal', via });
          return;
        }
        const avail = cloudSyncAvailable();
        if (!avail.ok) {
          setFeedback('rc-feedback', 'warn', `"${key}" tidak ada di perangkat ini. ${avail.msg}`);
          return;
        }
        setFeedback('rc-feedback', 'info', `Tidak ada di perangkat, mencari di unit ${avail.unit}...`);
        const found = await findCloudCase(key);
        if (!found) {
          setFeedback('rc-feedback', 'warn', `"${key}" tidak ditemukan di perangkat maupun unit ${avail.unit}.`);
          return;
        }
        if (input) input.value = '';
        setFeedback('rc-feedback', null);
        const existing = state.cases.find(c => c.id === found.id);
        if (existing) {
          mergeRemoteCase(existing, found.remote);
          refreshAuditShadow();
          receiveCase(existing, { source: 'cloud', via });
        } else {
          receiveCase(buildCaseFromRemote(found.id, found.remote), { source: 'cloud', via, imported: true });
        }
      } catch (err) {
        setFeedback('rc-feedback', 'err', cloudErrorText(err));
      } finally {
        homeReceiveBusy = false;
        setReceiveBusy(false);
      }
    }

    // ---------- Daftar pasien tersimpan (perangkat) ----------
    function caseStatusInfo(c) {
      if (c.signatureDataUrl) return { label: 'Disahkan', cls: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300' };
      if (c.timerStartedAt) return { label: 'Berjalan', cls: 'bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300' };
      if ((c.pacuHistory || []).length) return { label: 'PACU', cls: 'bg-purple-100 text-purple-800 dark:bg-purple-950 dark:text-purple-300' };
      if ((c.timerSeconds || 0) > 0) return { label: 'Dijeda', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300' };
      return { label: 'Baru', cls: 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300' };
    }

    function renderEmptyCaseList() {
      const el = document.getElementById('empty-case-list');
      if (!el) return;
      const cnt = document.getElementById('rc-local-count');
      if (cnt) cnt.textContent = state.cases.length + ' pasien';
      if (!state.cases.length) {
        el.innerHTML = '<div class="text-center text-[11px] text-slate-400 py-2">Belum ada pasien tersimpan di perangkat ini.</div>';
        return;
      }
      el.innerHTML = state.cases.map(cs => {
        const st = caseStatusInfo(cs);
        const d = caseIdDate(cs.id);
        return `
          <button type="button" data-id="${esc(cs.id)}" onclick="selectActiveCase(this.dataset.id)" class="w-full p-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-ok-elevated text-left hover:border-teal-500 transition">
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs font-extrabold truncate">${esc(cs.patient.name)}</span>
              <span class="flex items-center gap-1 shrink-0">
                <span class="text-[10px] font-bold px-1.5 py-0.5 rounded ${st.cls}">${st.label}</span>
                <span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-200 dark:bg-slate-800">${esc(cs.patient.asa)}</span>
              </span>
            </div>
            <div class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums truncate">RM: ${esc(cs.patient.rm)} • ${esc(cs.patient.procedure)} • ${esc(cs.date)}${d ? ' ' + esc(String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')) : ''}</div>
          </button>`;
      }).join('');
    }

    // ---------- Cek Unit Cloud ----------
    function setCloudStatus(type, text) {
      setFeedback('rc-cloud-status', type, text);
    }

    function renderCloudList() {
      const el = document.getElementById('rc-cloud-list');
      if (!el) return;
      el.innerHTML = homeCloudCache.map(s => {
        const p = s.patient || {};
        const onDevice = state.cases.some(c => c.id === s.id);
        const d = caseIdDate(s.id);
        return `
          <div class="p-2.5 rounded-xl border border-indigo-200 dark:border-indigo-900 bg-indigo-50/50 dark:bg-indigo-950/20 flex items-center justify-between gap-2">
            <div class="min-w-0">
              <div class="flex items-center gap-1.5">
                <span class="text-xs font-extrabold truncate">${esc(p.name || '(tanpa nama)')}</span>
                ${onDevice ? '<span class="text-[9px] font-bold px-1 py-0.5 rounded bg-slate-200 dark:bg-slate-800 shrink-0">Di perangkat</span>' : ''}
              </div>
              <div class="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums truncate">RM: ${esc(p.rm || '-')} • ${esc(p.asa || '-')}${p.procedure ? ' • ' + esc(p.procedure) : ''}${d ? ' • ' + esc(fmtDateTimeShort(d)) : ''}</div>
            </div>
            <button type="button" data-id="${esc(s.id)}" onclick="receiveCloudItem(this.dataset.id)" class="shrink-0 px-3 min-h-9 rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-xs font-extrabold">Terima</button>
          </div>`;
      }).join('');
    }

    async function checkUnitCloud() {
      if (homeCloudBusy) return;
      const btn = document.getElementById('rc-cloud-btn');
      const avail = cloudSyncAvailable();
      if (!avail.ok) {
        homeCloudCache = [];
        renderCloudList();
        setCloudStatus('warn', avail.msg);
        return;
      }
      homeCloudBusy = true;
      if (btn) { btn.disabled = true; btn.textContent = '⏳ Memeriksa unit ' + avail.unit + '...'; }
      setCloudStatus('info', 'Mengambil daftar pasien dari unit ' + avail.unit + '...');
      try {
        homeCloudCache = await fetchCloudSummaries();
        renderCloudList();
        if (!homeCloudCache.length) setCloudStatus('info', `Belum ada pasien di unit ${avail.unit}.`);
        else setCloudStatus('ok', `${homeCloudCache.length} pasien di unit ${avail.unit} (diperbarui ${nowHHMM()}). Ketuk Terima untuk membuka.`);
      } catch (err) {
        homeCloudCache = [];
        renderCloudList();
        setCloudStatus('err', cloudErrorText(err));
      } finally {
        homeCloudBusy = false;
        if (btn) { btn.disabled = false; btn.textContent = '☁️ Cek Unit Cloud'; }
      }
    }

    async function receiveCloudItem(id) {
      if (homeReceiveBusy || !isSafeId(id)) return;
      const avail = cloudSyncAvailable();
      if (!avail.ok) { setCloudStatus('warn', avail.msg); return; }
      homeReceiveBusy = true;
      setCloudStatus('info', 'Mengambil data pasien dari cloud...');
      try {
        const remote = await cloudGetJson('cases/' + encodeURIComponent(id));
        if (!remote || typeof remote !== 'object') {
          setCloudStatus('err', 'Kasus ini tidak lagi tersedia di cloud. Segarkan daftar.');
          return;
        }
        setCloudStatus('info', null);
        const existing = state.cases.find(c => c.id === id);
        if (existing) {
          mergeRemoteCase(existing, remote);
          refreshAuditShadow();
          receiveCase(existing, { source: 'cloud', via: 'daftar cloud' });
        } else {
          receiveCase(buildCaseFromRemote(id, remote), { source: 'cloud', via: 'daftar cloud', imported: true });
        }
      } catch (err) {
        setCloudStatus('err', cloudErrorText(err));
      } finally {
        homeReceiveBusy = false;
      }
    }

    function applyEmptyState() {
      setTimeout(updateQuickBar, 0);
      const gated = ['home', 'intraop', 'pacu', 'log'];
      const show = !hasActiveCase() && gated.includes(state.activeTab);
      const es = document.getElementById('empty-case-state');
      if (es) es.classList.toggle('hidden', !show);
      gated.forEach(t => {
        const v = document.getElementById('view-' + t);
        if (!v) return;
        if (show) v.classList.add('hidden');
        else v.classList.toggle('hidden', t !== state.activeTab);
      });
      if (show) {
        renderEmptyCaseList();
        updateHomeGreeting();
        if (!homeWasShown) {
          homeWasShown = true;
          setHomePane(homePane);
          focusHomeScanIfDesktop();
        }
      } else {
        homeWasShown = false;
        if (activeCameraOwner && String(activeCameraOwner).indexOf('home') === 0) stopBarcodeCamera();
      }
    }

    function refreshAllViews() {
      refreshContextUI();
      populatePhaseForms();
      renderSvgChart();
      renderMiniLog();
      renderAbxCard();
      renderAskep();
      updateTimerUI();
      updateSyncStatusUI();
      if (state.activeTab === 'home') renderHomeDashboard();
      if (state.activeTab === 'pacu') { renderPacuTab(); renderOperanCard(); }
      if (state.activeTab === 'log') renderAuditTimeline();
      if (state.activeTab === 'laporan') renderLaporanTab();
      applyEmptyState();
    }

    window.addEventListener('DOMContentLoaded', () => {
      initAuthGate();
      applyTheme();
      updateLockStatusUI();
      // PIN saat reload diaktifkan oleh onSessionVerified() setelah sesi login terverifikasi (lihat initAuthGate)

      // Kunci otomatis setelah idle (reset tiap ada interaksi), dan saat ditinggal cukup lama di background
      ['pointerdown', 'keydown', 'touchstart'].forEach(evt => {
        document.addEventListener(evt, () => { if (!appLocked) resetIdleLockTimer(); }, { passive: true });
      });
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
          hiddenSinceTs = Date.now();
        } else {
          const thresholdMs = Math.max(1, Number(lockCfg.idleMinutes) || 5) * 60000;
          if (lockCfg.enabled && lockCfg.pinHash && hiddenSinceTs && (Date.now() - hiddenSinceTs) >= thresholdMs) {
            lockAppNow();
          }
          hiddenSinceTs = null;
          if (!appLocked) resetIdleLockTimer();
        }
      });
      resetIdleLockTimer();

      const remEl = document.getElementById('set-reminder-5m');
      if (remEl) remEl.checked = state.reminder5m !== false;

      const now = nowHHMM();
      ['v-time', 'd-time', 'f-time', 'e-time'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = now;
      });
      switchQuickEntryTab('obat');
      setIntraPhase(state.intraPhase || 'monitoring');
      switchMainTab(state.activeTab || 'home');
      refreshAllViews();
      initSignatureCanvas();
      document.addEventListener('pointerdown', unlockAudio, { once: true });

      // Offline-first: cache aplikasi + CDN lewat service worker (hanya di https / localhost)
      if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
        navigator.serviceWorker.register('./sw.js').catch(() => {});
      }

      // Penyimpanan lokal tahan lama: minta storage persisten, pulihkan dari cadangan IndexedDB, simpan saat ditutup
      requestPersistentStorage();
      restoreFromIdb();
      restoreFinalizedFromIdb().then(() => { runPending(); flushFinalizeMarks(); });
      window.addEventListener('pagehide', () => {
        try { persistState(); persistAuditLog(); } catch (e) {}
        flushIdbMirror();
      });
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) { try { persistState(); persistAuditLog(); } catch (e) {} }
      });

      // Tarik perubahan perangkat lain secara berkala
      setInterval(() => {
        if (fbConfig.enabled && fbConfig.databaseURL && navigator.onLine && !document.hidden) {
          syncActiveCaseToFirebase(false, { refresh: true });
        }
      }, 15000);
      if (fbConfig.enabled && fbConfig.databaseURL) syncActiveCaseToFirebase(false, { refresh: true });
    });
  
