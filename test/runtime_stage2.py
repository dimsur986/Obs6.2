"""Uji runtime tahap 2 (Chromium headless). Jalankan: python3 tests/runtime_stage2.py
Butuh: pip install playwright && playwright install chromium. CDN di-stub (uji tidak memakai Tailwind)."""
import threading,http.server,socketserver,functools,os,sys,json
from playwright.sync_api import sync_playwright
root=os.path.join(os.path.dirname(os.path.abspath(__file__)),'..')
socketserver.TCPServer.allow_reuse_address=True
H=functools.partial(http.server.SimpleHTTPRequestHandler,directory=root);H.log_message=lambda *a:None
srv=socketserver.TCPServer(('127.0.0.1',8301),H);threading.Thread(target=srv.serve_forever,daemon=True).start()
JS="""async()=>{
 const R={};const mk=(synced,upd,name)=>{const c=normalizeCase(makeEmptyCase());c.patient.name=name;c.metaSyncedAt=synced;c.metaUpdatedAt=upd;c.metaUpdatedBy=getDeviceId();return c;};
 // T1: perubahan bersamaan di dua perangkat -> konflik tercatat, nilai lokal tidak hilang
 let c=mk(100,200,'A');mergeRemoteCase(c,{metaUpdatedAt:300,metaUpdatedBy:'dev-lain',patient:{name:'B'}});
 R.t1={n:c.conflicts.length,local:c.conflicts[0]&&c.conflicts[0].localValue,remote:c.conflicts[0]&&c.conflicts[0].remoteValue,now:c.patient.name,synced:c.metaSyncedAt};
 // T2: lokal tidak berubah sejak sinkron -> tanpa konflik
 c=mk(200,200,'A');mergeRemoteCase(c,{metaUpdatedAt:300,metaUpdatedBy:'dev-lain',patient:{name:'B'}});
 R.t2={n:c.conflicts.length,now:c.patient.name};
 // T3: perubahan remote berasal dari perangkat ini -> abaikan
 c=mk(100,200,'A');mergeRemoteCase(c,{metaUpdatedAt:300,metaUpdatedBy:getDeviceId(),patient:{name:'B'}});
 R.t3={n:c.conflicts.length};
 // T4: remote lebih lama, lokal menang -> nilai remote tetap dicatat
 c=mk(100,400,'A');mergeRemoteCase(c,{metaUpdatedAt:300,metaUpdatedBy:'dev-lain',patient:{name:'B'}});
 R.t4={n:c.conflicts.length,now:c.patient.name,winner:c.conflicts[0]&&c.conflicts[0].winner};
 // T5: snapshot -> purge -> pulihkan
 const k=makeEmptyCase();k.patient.name='Uji Snapshot';k.patient.rm='RM-T5';state.cases.push(normalizeCase(k));const id=k.id;
 R.t5a=await snapshotBeforePurge(id,'file-x');purgeCase(id);
 R.t5b=state.cases.some(x=>x.id===id);R.t5c=(await listPurgedCases()).length;
 await restorePurgedCase(id);const rc=state.cases.find(x=>x.id===id);R.t5d=!!rc&&rc.patient.name==='Uji Snapshot';
 // T6: snapshot gagal -> false (kasus tidak boleh dihapus)
 const old=window.idbSet;window.idbSet=async()=>false;R.t6=await snapshotBeforePurge(id,'f');window.idbSet=old;
 return R;}"""
with sync_playwright() as p:
    b=p.chromium.launch();pg=b.new_page();errs=[];pg.on('pageerror',lambda e:errs.append(str(e)))
    def route(r):
        u=r.request.url
        if '127.0.0.1' in u: return r.continue_()
        if 'tailwind' in u: return r.fulfill(body='window.tailwind={};',content_type='application/javascript')
        if 'html2pdf' in u: return r.fulfill(body='window.html2pdf=function(){};',content_type='application/javascript')
        r.fulfill(body='',content_type='text/css')
    pg.route('**/*',route);pg.goto('http://127.0.0.1:8301/index.html');pg.wait_for_timeout(1200)
    R=pg.evaluate(JS);b.close()
print(json.dumps(R,ensure_ascii=False));print('pageerror:',errs)
exp=[R['t1']=={'n':1,'local':'A','remote':'B','now':'B','synced':300},R['t2']=={'n':0,'now':'B'},R['t3']['n']==0,
 R['t4']=={'n':1,'now':'A','winner':'local'},R['t5a'] is True,R['t5b'] is False,R['t5c']>=1,R['t5d'] is True,R['t6'] is False,not errs]
for i,e in enumerate(exp,1): print('PASS' if e else 'FAIL',i)
sys.exit(0 if all(exp) else 1)
