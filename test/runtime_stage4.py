"""Uji runtime tahap 4 (navigasi 5 tab & dashboard Home). Jalankan: python3 tests/runtime_stage3.py"""
import threading,http.server,socketserver,functools,os,sys,json
from playwright.sync_api import sync_playwright
root=os.path.join(os.path.dirname(os.path.abspath(__file__)),'..')
socketserver.TCPServer.allow_reuse_address=True
H=functools.partial(http.server.SimpleHTTPRequestHandler,directory=root);H.log_message=lambda *a:None
srv=socketserver.TCPServer(('127.0.0.1',8404),H);threading.Thread(target=srv.serve_forever,daemon=True).start()
JS="""async()=>{
 const R={};
 R.nav={mobile:[...document.querySelectorAll('#mobile-bottom-nav [data-nav]')].map(b=>b.dataset.nav+':'+b.innerText.trim()),desktop:document.querySelectorAll('.nav-btn-desktop').length};
 // tanpa kasus aktif: Home menampilkan empty state, bukan dashboard
 state.activeCaseId=null;switchMainTab('home');
 R.emptyShown=!document.getElementById('empty-case-state').classList.contains('hidden')&&document.getElementById('view-home').classList.contains('hidden');
 const c=normalizeCase(makeEmptyCase());c.patient.name='<img src=x onerror=alert(1)>';c.patient.rm='RM-4';c.patient.allergy='Penisilin';c.patient.nurse='Ns. Rina, S.Kep';c.patient.nurseCode='ANEST-001';
 state.cases.push(c);state.activeCaseId=c.id;
 switchMainTab('home');
 const box=document.getElementById('home-dashboard');
 R.dash={visible:!document.getElementById('view-home').classList.contains('hidden'),emptyHidden:document.getElementById('empty-case-state').classList.contains('hidden'),
   escaped:!box.querySelector('img'),allergyLabel:box.innerText.includes('ALERGI: Penisilin'),stage:box.innerText.includes('Persiapan / Pra-operatif'),
   na:box.innerText.includes('Belum tersedia'),sync:box.innerText.includes('Cloud (online) • belum pernah tersinkron'),qa:['Pasien baru','Pasien tersimpan','Scan barcode','Monitoring','Operan','PACU'].every(x=>box.innerText.includes(x)),id:box.innerText.includes(c.id)};
 // tahap berubah mengikuti data
 c.vitals.push({id:makeId('v'),ts:1,time:'08:00',sbp:'120',dbp:'80',hr:'70',spo2:'99',rr:'14',etco2:'',temp:''});renderHomeDashboard();
 R.stageIntra=document.getElementById('home-dashboard').innerText.includes('Intra-operatif')&&document.getElementById('home-dashboard').innerText.includes('TD 120/80');
 // semua tab dapat dibuka tanpa error
 const errs=[];['home','intraop','pacu','log','laporan'].forEach(t=>{try{switchMainTab(t);if(document.getElementById('view-'+t).classList.contains('hidden'))errs.push('hidden '+t);}catch(e){errs.push(t+':'+e.message)}});
 R.tabs=errs;
 // kartu operan
 switchMainTab('pacu');R.operan=document.getElementById('operan-center-card').innerText.includes('Serahkan Operan');
 // pasien baru tidak menghapus kasus
 const n=state.cases.length;goNewPatient();
 R.keep={cases:state.cases.length===n,deselected:state.activeCaseId===null,empty:!document.getElementById('empty-case-state').classList.contains('hidden')};
 return R;}"""
with sync_playwright() as p:
    b=p.chromium.launch();pg=b.new_page();errs=[];pg.on('pageerror',lambda e:errs.append(str(e)))
    def route(r):
        u=r.request.url
        if '127.0.0.1' in u: return r.continue_()
        if 'tailwind' in u: return r.fulfill(body='window.tailwind={};',content_type='application/javascript')
        if 'html2pdf' in u: return r.fulfill(body='window.html2pdf=function(){};',content_type='application/javascript')
        r.fulfill(body='',content_type='text/css')
    pg.route('**/*',route);pg.goto('http://127.0.0.1:8404/index.html');pg.wait_for_timeout(1200)
    R=pg.evaluate(JS);b.close()
print(json.dumps(R,ensure_ascii=False));print('pageerror:',errs)
ok=[R['nav']['mobile']==['home:Home','intraop:Klinis','pacu:Operan','log:Riwayat','laporan:Laporan'],R['nav']['desktop']>=5,R['emptyShown'],all(R['dash'].values()),R['stageIntra'],R['tabs']==[],R['operan'],all(R['keep'].values()),not errs]
for i,e in enumerate(ok,1): print('PASS' if e else 'FAIL',i)
sys.exit(0 if all(ok) else 1)
