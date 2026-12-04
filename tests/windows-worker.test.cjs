'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
test('Windows helper script and UI wiring exist',()=>{
 const helper=fs.readFileSync(path.join(__dirname,'../public/Start-ViceClips-Worker.ps1'),'utf8');
 const html=fs.readFileSync(path.join(__dirname,'../public/index.html'),'utf8');
 assert.match(helper,/api\/worker\/pair\/exchange/);
 assert.match(helper,/worker-token\.dpapi/);
 assert.match(html,/id="downloadEngine"/);
 assert.match(html,/id="pairWindows"/);
});
