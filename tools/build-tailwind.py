"""Membangun css/tailwind.css (statis) tanpa internet, memakai build Tailwind v3.4.17 (Play CDN) di tools/vendor.
Cara kerja: kumpulkan semua token class dari index.html + js/*.js, biarkan Tailwind men-generate CSS di Chromium headless,
lalu simpan <style> hasilnya. Jalankan ulang setiap kali class baru ditambahkan:  python3 tools/build-tailwind.py
Alternatif resmi (butuh npm): npx tailwindcss@3.4.17 -c tailwind.config.js -i tools/input.css -o css/tailwind.css --minify"""
import re,os,sys,glob
from playwright.sync_api import sync_playwright
root=os.path.join(os.path.dirname(os.path.abspath(__file__)),'..')
src=open(os.path.join(root,'index.html'),encoding='utf8').read()
for f in sorted(glob.glob(os.path.join(root,'js','*.js'))):
    if 'tailwind-config' in f: continue
    src+='\n'+open(f,encoding='utf8').read()
toks=set(re.findall(r"[^\s\"'`<>{}\\;$|]+",src))
toks={t for t in toks if re.search(r'[a-z]',t) and len(t)<200}
cfg=open(os.path.join(root,'tools','tailwind-runtime-config.js'),encoding='utf8').read()
with sync_playwright() as p:
    b=p.chromium.launch();pg=b.new_page();pg.goto('about:blank')
    pg.add_script_tag(path=os.path.join(root,'tools','vendor','tailwindcss-play-3.4.17.js'))
    pg.add_script_tag(content=cfg)
    pg.evaluate("t=>{const d=document.createElement('div');d.className=t;document.body.appendChild(d)}",' '.join(sorted(toks)))
    pg.wait_for_timeout(6000)
    css=pg.evaluate("()=>[...document.querySelectorAll('style')].map(s=>s.textContent).join('\\n')")
    b.close()
if len(css)<20000: sys.exit('CSS terlalu kecil, build gagal')
open(os.path.join(root,'css','tailwind.css'),'w',encoding='utf8').write('/* Tailwind CSS v3.4.17 (MIT) — dibangun oleh tools/build-tailwind.py. Jangan edit manual. */\n'+css+'\n')
print('tokens',len(toks),'css bytes',len(css))
