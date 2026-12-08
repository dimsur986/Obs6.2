"""Uji runtime tahap 3b (diagnosis, instruksi, admisi PACU, event Sign-In/teknik). Jalankan: python3 tests/runtime_stage3.py"""
import threading,http.server,socketserver,functools,os,sys,json
from playwright.sync_api import sync_playwright
root=os.path.join(os.path.dirname(os.path.abspath(__file__)),'..')
socketserver.TCPServer.allow_reuse_address=True
H=functools.partial(http.server.SimpleHTTPRequestHandler,directory=root);H.log_message=lambda *a:None
srv=socketserver.TCPServer(('127.0.0.1',8402),H);threading.Thread(target=srv.serve_forever,daemon=True).start()
JS="""async()=>{
 const R={};
 const c=normalizeCase(makeEmptyCase());c.patient.name='Uji 3b';c.patient.rm='RM-3B';c.patient.nurse='Ns. Rina, S.Kep';c.patient.nurseCode='ANEST-001';
 state.cases.push(c);state.activeCaseId=c.id;
 populatePhaseForms();
 // diagnosis & riwayat lewat form
 document.getElementById('inp-pt-dx').value='Kolelitiasis';document.getElementById('inp-pt-hx').value='Hipertensi terkontrol';syncPatientForm();
 autoFillSBAR();
 R.dx={saved:c.patient.diagnosis==='Kolelitiasis'&&c.patient.history==='Hipertensi terkontrol',inS:c.sbar.s.includes('Kolelitiasis'),inB:c.sbar.b.includes('Hipertensi terkontrol')};
 R.noOrderNA=/Instruksi dokter yang telah diverifikasi: Belum tersedia/.test(c.sbar.r);
 // instruksi: tanpa verifikasi diblok
 openOrderModal();
 document.getElementById('ord-by').value=state.masterStaff.find(s=>s.role==='span').name;document.getElementById('ord-text').value='Lanjutkan O2 2 lpm';document.getElementById('ord-time').value='07:00';
 submitOrder({preventDefault(){}});R.orderBlocked=!c.events.some(e=>e.kind==='instruksi');
 document.getElementById('ord-verified').checked=true;submitOrder({preventDefault(){}});
 const o=c.events.find(e=>e.kind==='instruksi');
 R.order={ok:!!o&&o.verified===true&&o.time==='07:00',entryDiffers:!!o&&o.inputAt!=='07:00',by:!!o&&!!o.orderedBy};
 autoFillSBAR();R.sbarOrder=c.sbar.r.includes('Lanjutkan O2 2 lpm')&&!/Belum tersedia — catat/.test(c.sbar.r.split('Instruksi dokter terverifikasi')[0]||'');
 // sign-in event
 toggleSignInItem('identitas');toggleSignInItem('identitas');
 const si=c.events.filter(e=>e.kind==='signin');
 R.signin={n:si.length,first:si[0]&&si[0].checked===true,second:si[1]&&si[1].checked===false,text:/Identitas/.test(si[0].desc)};
 // teknik
 const sel=document.getElementById('inp-tech-type');const prev=sel.value;sel.value=[...sel.options].find(x=>x.value!==prev).value;syncTechForm();
 R.tech=c.events.some(e=>e.kind==='teknik'&&e.desc.includes(prev));
 // admisi PACU
 openPacuAdmissionModal();document.getElementById('adm-cond').value='';submitPacuAdmission({preventDefault(){}});R.admBlocked=!c.events.some(e=>e.kind==='pacu_admisi');
 document.getElementById('adm-cond').value='Sadar, napas spontan';document.getElementById('adm-time').value='09:10';
 document.getElementById('adm-chk-id').checked=true;submitPacuAdmission({preventDefault(){}});
 const ad=c.events.find(e=>e.kind==='pacu_admisi');
 R.adm={ok:!!ad&&ad.time==='09:10'&&ad.verificationComplete===false&&ad.handoverStatus==='none',n:c.events.filter(e=>e.kind==='pacu_admisi').length};
 openPacuAdmissionModal();R.admOnce=c.events.filter(e=>e.kind==='pacu_admisi').length===1;
 autoFillSBAR();R.admInSbar=/Tiba di PACU pukul 09:10/.test(c.sbar.a)&&!/WHO Sign-In/.test(c.sbar.a);
 // timeline
 const tl=buildUnifiedTimeline(c);const badges=new Set(tl.map(x=>x.badge));
 R.timeline=['Instruksi','Sign-In','Teknik','PACU Admisi'].every(x=>badges.has(x));
 R.noUndef=tl.every(x=>!/undefined/.test(x.title+x.meta));
 return R;}"""
with sync_playwright() as p:
    b=p.chromium.launch();pg=b.new_page();errs=[];pg.on('pageerror',lambda e:errs.append(str(e)))
    def route(r):
        u=r.request.url
        if '127.0.0.1' in u: return r.continue_()
        if 'tailwind' in u: return r.fulfill(body='window.tailwind={};',content_type='application/javascript')
        if 'html2pdf' in u: return r.fulfill(body='window.html2pdf=function(){};',content_type='application/javascript')
        r.fulfill(body='',content_type='text/css')
    pg.route('**/*',route);pg.goto('http://127.0.0.1:8402/index.html');pg.wait_for_timeout(1200)
    R=pg.evaluate(JS);b.close()
print(json.dumps(R,ensure_ascii=False));print('pageerror:',errs)
ok=[all(R['dx'].values()),R['noOrderNA'],R['orderBlocked'],all(R['order'].values()),R['sbarOrder'],
 R['signin']=={'n':2,'first':True,'second':True,'text':True},R['tech'],R['admBlocked'],R['adm']=={'ok':True,'n':1},R['admOnce'],R['admInSbar'],R['timeline'],R['noUndef'],not errs]
for i,e in enumerate(ok,1): print('PASS' if e else 'FAIL',i)
sys.exit(0 if all(ok) else 1)
