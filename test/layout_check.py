"""Uji layout: tidak ada overflow horizontal di 5 tab pada beberapa ukuran layar. Jalankan: python3 tests/layout_check.py"""
import threading,http.server,socketserver,functools,os,sys
from playwright.sync_api import sync_playwright
root=os.path.join(os.path.dirname(os.path.abspath(__file__)),'..')
socketserver.TCPServer.allow_reuse_address=True
H=functools.partial(http.server.SimpleHTTPRequestHandler,directory=root);H.log_message=lambda *a:None
srv=socketserver.TCPServer(('127.0.0.1',8601),H);threading.Thread(target=srv.serve_forever,daemon=True).start()
SETUP="""()=>{const c=normalizeCase(makeEmptyCase());c.patient={...c.patient,name:'Tn. Nama Pasien Yang Sangat Panjang Sekali Untuk Uji Layout',rm:'RM-100',age:'45',weight:'70',asa:'ASA II',allergy:'Penisilin dan sulfa',procedure:'Laparoskopi kolesistektomi dengan prosedur tambahan',diagnosis:'Kolelitiasis',nurse:'Ns. Rina, S.Kep',nurseCode:'ANEST-001'};
 c.vitals.push({id:'v1',ts:1,time:'08:00',sbp:'120',dbp:'80',hr:'70',spo2:'99',rr:'14',etco2:'35',temp:'36.5'});state.cases=[c];state.activeCaseId=c.id;saveState(false);refreshAllViews();hideLoginScreen();}"""
sizes=[('hp-kecil',360,640),('hp',390,844),('hp-landscape',844,390),('tablet',768,1024),('laptop',1280,800)]
bad=[];errs=[]
with sync_playwright() as p:
    b=p.chromium.launch()
    for n,w,h in sizes:
        for dark in (False,True):
            pg=b.new_page(viewport={'width':w,'height':h});pg.on('pageerror',lambda e:errs.append(str(e)))
            pg.route('**/*',lambda r:r.continue_() if '127.0.0.1' in r.request.url else r.fulfill(body='window.html2pdf=function(){};',content_type='application/javascript'))
            pg.goto('http://127.0.0.1:8601/index.html');pg.wait_for_timeout(700);pg.evaluate(SETUP)
            if dark: pg.evaluate("document.documentElement.classList.add('dark')")
            for t in ['home','intraop','pacu','log','laporan']:
                pg.evaluate(f"switchMainTab('{t}')");pg.wait_for_timeout(250)
                ov=pg.evaluate("()=>{const W=innerWidth;const o=[...document.querySelectorAll('body *')].filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.right>W+1&&getComputedStyle(e).position!=='fixed'&&!e.closest('.truncate,.overflow-x-auto,.no-scrollbar,[class*=overflow-x],#login-screen,.hidden')}).slice(0,2).map(e=>e.tagName+'#'+e.id+'.'+String(e.className).slice(0,40));return [document.documentElement.scrollWidth>W,o]}")
                if ov[0] or ov[1]: bad.append((n,'dark' if dark else 'light',t,ov))
            pg.close()
    b.close()
for x in bad: print('OVERFLOW',x)
print('pageerror:',errs[:3]);print('FAIL' if (bad or errs) else 'PASS','layout',len(sizes)*2*5,'kombinasi')
sys.exit(1 if (bad or errs) else 0)
