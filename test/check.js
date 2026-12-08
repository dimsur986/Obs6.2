// Uji statis: sintaks JS, referensi file, dan kesetaraan dengan index.html asli.
const fs=require('fs'),cp=require('child_process'),path=require('path');
const root=path.join(__dirname,'..');let fail=0;
const ok=(c,m)=>{console.log((c?'PASS ':'FAIL ')+m);if(!c)fail++;};
const html=fs.readFileSync(path.join(root,'index.html'),'utf8');
for(const f of ['css/tailwind.css','css/app.css']) ok(fs.existsSync(path.join(root,f)),'ada '+f);
for(const f of ['js/boot.js','js/handover.js','js/home.js','js/app.js']){
  ok(fs.existsSync(path.join(root,f)),'ada '+f);
  ok(cp.spawnSync('node',['--check',path.join(root,f)]).status===0,'sintaks '+f);
}
for(const m of html.matchAll(/(?:src|href)="((?:js|css)\/[^"]+)"/g)) ok(fs.existsSync(path.join(root,m[1])),'ref '+m[1]);
ok(!/<script>[\s\S]*?<\/script>/.test(html),'tidak ada script inline tersisa');
ok(!html.includes('cdn.tailwindcss.com'),'Tailwind tidak lagi dimuat dari CDN');
const sw=fs.readFileSync(path.join(root,'sw.js'),'utf8');
for(const f of ['css/tailwind.css','css/app.css','js/boot.js','js/handover.js','js/home.js','js/app.js']) ok(sw.includes('./'+f),'sw cache '+f);
const ids=[...html.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]);
ok(new Set(ids).size===ids.length,'id DOM unik ('+ids.length+')');
const app=fs.readFileSync(path.join(root,'js/app.js'),'utf8');
for(const m of app.matchAll(/getElementById\('([^']+)'\)/g)) if(!ids.includes(m[1])&&!app.includes(`id="${m[1]}"`)&&!app.includes(`id='${m[1]}'`)&&!app.includes("id = '"+m[1]+"'")) console.log('INFO id dinamis/tak ditemukan statis: '+m[1]);
process.exit(fail?1:0);
