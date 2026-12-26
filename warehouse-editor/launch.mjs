import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const url='http://127.0.0.1:5173/warehouse-editor/index.html';
async function ready(){try{const response=await fetch(url,{signal:AbortSignal.timeout(700)});return response.ok&&(await response.text()).includes('Warehouse Studio');}catch{return false;}}
if(!await ready()){const child=spawn(process.execPath,[path.join(root,'server.mjs')],{cwd:root,detached:true,stdio:'ignore',windowsHide:true});child.unref();}
let available=false;
for(let attempt=0;attempt<30;attempt++){if(await ready()){available=true;break;}await new Promise(resolve=>setTimeout(resolve,200));}
if(!available){console.error('Could not start Warehouse Studio on port 5173.');process.exit(1);}
const command=process.platform==='win32'?'explorer.exe':process.platform==='darwin'?'open':'xdg-open';
spawn(command,[url],{detached:true,stdio:'ignore',windowsHide:true}).unref();
