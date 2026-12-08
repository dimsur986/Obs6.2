"""Uji runtime tahap 3 (SBAR & Handover Center). Jalankan: python3 tests/runtime_stage3.py"""
import threading,http.server,socketserver,functools,os,sys,json
from playwright.sync_api import sync_playwright
root=os.path.join(os.path.dirname(os.path.abspath(__file__)),'..')
socketserver.TCPServer.allow_reuse_address=True
H=functools.partial(http.server.SimpleHTTPRequestHandler,directory=root);H.log_message=lambda *a:None
srv=socketserver.TCPServer(('127.0.0.1',8401),H);threading.Thread(target=srv.serve_forever,daemon=True).start()
JS="""async()=>{
 const R={};const T=m=>{};
 const c=normalizeCase(makeEmptyCase());c.patient.name='Pasien Uji';c.patient.rm='RM-77';c.patient.nurse='Ns. Rina, S.Kep';c.patient.nurseCode='ANEST-001';
 state.cases.push(c);state.activeCaseId=c.id;
 // SBAR tanpa data: tidak boleh ada instruksi karangan
 c.sbar.r='Catatan dokter: lanjut O2 sesuai instruksi dr. X';
 autoFillSBAR();
 R.sbar1={noFab:!/nasal kanul|3 lpm|tiap 15 menit/.test(c.sbar.r),na:/Belum tersedia/.test(c.sbar.a),manualKept:c.sbar.r.includes('lanjut O2 sesuai instruksi dr. X'),hasHead:c.sbar.r.startsWith('[OTOMATIS')};
 autoFillSBAR();  // idempoten: catatan manual tidak menggandakan
 R.sbar2={manualOnce:(c.sbar.r.match(/lanjut O2/g)||[]).length===1,headOnce:(c.sbar.r.match(/OTOMATIS/g)||[]).length===1};
 // data nyata
 c.vitals.push({id:makeId('v'),ts:1,time:'08:00',sbp:'120',dbp:'80',hr:'70',spo2:'99',rr:'14',etco2:'',temp:''},{id:makeId('v'),ts:2,time:'08:05',sbp:'100',dbp:'60',hr:'88',spo2:'97',rr:'14',etco2:'',temp:''});
 autoFillSBAR();R.sbar3=/100\\/60/.test(c.sbar.a)&&/120 → 100/.test(c.sbar.a);
 // Operan: serah
 openHandoverModal();document.getElementById('ho-note').value='Masalah aktif: tidak ada';
 submitHandover({preventDefault(){}});
 let st=getHandoverState(c);
 R.serah={status:st.status,nurseUnchanged:c.patient.nurseCode==='ANEST-001',hasSummary:/SITUASI/.test(st.out.summary),n:c.handovers.length};
 const sum0=st.out.summary;
 // duplikasi serah saat pending diblok
 openHandoverModal(); R.pendingModal=document.getElementById('modal-body').innerText.includes('Konfirmasi Penerimaan');
 // penerima = penyerah diblok
 document.getElementById('ho-scan-code').value='ANEST-001';acceptHandover('diterima');R.selfBlocked=c.handovers.length===1;
 // tanpa checklist diblok
 document.getElementById('ho-scan-code').value='ANEST-002';acceptHandover('diterima');R.noChecklistBlocked=c.handovers.length===1&&c.patient.nurseCode==='ANEST-001';
 // klarifikasi tanpa catatan diblok, dengan catatan diterima & tanggung jawab belum pindah
 acceptHandover('klarifikasi');R.klarNoteBlocked=c.handovers.length===1;
 document.getElementById('ho-note').value='Dosis fentanyl terakhir?';acceptHandover('klarifikasi');
 R.klar={status:getHandoverState(c).status,nurseUnchanged:c.patient.nurseCode==='ANEST-001',n:c.handovers.length};
 // penerimaan setelah klarifikasi
 openHandoverModal();document.getElementById('ho-scan-code').value='ANEST-002';
 HO_CHECKLIST.forEach(([k])=>document.getElementById('ho-chk-'+k).checked=true);
 acceptHandover('diterima');st=getHandoverState(c);
 R.accept={status:st.status,nurse:c.patient.nurseCode,n:c.handovers.length,summaryIntact:c.handovers[0].summary===sum0,noteKept:c.handovers.some(h=>h.note==='Dosis fentanyl terakhir?'),allIds:new Set(c.handovers.map(h=>h.id)).size===c.handovers.length};
 // timeline/CSV/PDF helper tidak error
 const tl=buildUnifiedTimeline(c).filter(x=>x.type==='operan');R.timeline=tl.length===3&&tl.every(x=>x.title&&!/undefined/.test(x.title));
 R.label=hoLabel(c.handovers[2]);
 return R;}"""
with sync_playwright() as p:
    b=p.chromium.launch();pg=b.new_page();errs=[];pg.on('pageerror',lambda e:errs.append(str(e)))
    def route(r):
        u=r.request.url
        if '127.0.0.1' in u: return r.continue_()
        if 'tailwind' in u: return r.fulfill(body='window.tailwind={};',content_type='application/javascript')
        if 'html2pdf' in u: return r.fulfill(body='window.html2pdf=function(){};',content_type='application/javascript')
        r.fulfill(body='',content_type='text/css')
    pg.route('**/*',route);pg.goto('http://127.0.0.1:8401/index.html');pg.wait_for_timeout(1200)
    R=pg.evaluate(JS);b.close()
print(json.dumps(R,ensure_ascii=False));print('pageerror:',errs)
ok=[all(R['sbar1'].values()),all(R['sbar2'].values()),R['sbar3'] is True,
 R['serah']=={'status':'menunggu','nurseUnchanged':True,'hasSummary':True,'n':1},R['pendingModal'],R['selfBlocked'],R['noChecklistBlocked'],R['klarNoteBlocked'],
 R['klar']=={'status':'klarifikasi','nurseUnchanged':True,'n':2},
 R['accept']=={'status':'diterima','nurse':'ANEST-002','n':3,'summaryIntact':True,'noteKept':True,'allIds':True},R['timeline'] is True,not errs]
for i,e in enumerate(ok,1): print('PASS' if e else 'FAIL',i)
sys.exit(0 if all(ok) else 1)
