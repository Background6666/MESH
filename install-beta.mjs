// Local installer for an extracted GitHub Desktop Beta. Never fetch or execute a remote script.
import { existsSync, readFileSync, readdirSync, lstatSync, mkdirSync, writeFileSync,
  renameSync, unlinkSync, copyFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, dirname, join, basename, relative, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';

const source = dirname(fileURLToPath(import.meta.url));
const isInside = (root, path) => {
  const rel = relative(root, path);
  return !isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel);
};
function checkDirectory(dir) {
  for (let p = dir; ; p = dirname(p)) {
    const st = lstatSync(p,{throwIfNoEntry:false});
    if (st && (st.isSymbolicLink() || !st.isDirectory())) {
      throw Error('Use a local folder without links or junctions: ' + p);
    }
    if (p === dirname(p)) break;
  }
}
function oldHomes(folder) {
  const parent = dirname(folder);
  const candidates = new Set([folder + '.local']);
  for (const name of readdirSync(parent)) {
    if (/^MESH(?:-main|-master|-[\da-f]{7,40}|-v?\d[\w.-]*)?(?: \(\d+\))?\.local$/i.test(name)) candidates.add(join(parent, name));
  }
  return [...candidates].filter(p => {
    if (!existsSync(join(p,'studio.sqlite'))) return false;
    checkDirectory(p);
    return true;
  });
}
async function selectHome(current, requested, newInstall, root) {
  if (current) {
    if (newInstall || (requested && relative(current.home, resolve(requested)) !== '')) {
      throw Error('This installation already uses ' + current.home + '. Use the original data folder.');
    }
    if (!existsSync(join(current.home,'studio.sqlite'))) throw Error('Saved database not found. Restore the original folder first: ' + current.home);
    return current.home;
  }
  if (requested) {
    const home = resolve(requested);
    if (!existsSync(join(home,'studio.sqlite')) && !newInstall) throw Error('No existing studio.sqlite at ' + home + '. Check the path before retrying.');
    return home;
  }
  const candidates = oldHomes(source);

  const fresh = join(dirname(root), basename(root) + '.local');
  function freshHome() {
    if (existsSync(join(fresh,'studio.sqlite'))) throw Error('Database already exists. Use --home "'+fresh+'" to keep it.');
    return fresh;
  }
  if (newInstall) return freshHome();
  if (!process.stdin.isTTY) throw Error('Choose --home <old .local directory> or --new for a first install.');
  const rl = createInterface({input:process.stdin,output:process.stdout});
  try {
    console.log('Stop all older copies of MESH Beta first, then select the previous data folder or paste its full path.');
    candidates.forEach((name,i)=>console.log((i+1)+'. '+name));
    const line=(await rl.question('Path or number (type NEW for a first installation): ')).trim().replace(/^"|"$/g,'');
    if (line==='NEW') return freshHome();
    const chosen=candidates[Number(line)-1] || line;
    if (!chosen || !existsSync(join(chosen,'studio.sqlite'))) throw Error('No database selected. Nothing changed.');
    return resolve(chosen);
  } finally { rl.close(); }
}

async function assertAvailable(port) {
  const srv=createServer();
  await new Promise((ok,fail)=>{
    srv.once('error',()=>fail(Error('Port '+port+' is busy. Stop the existing Beta first.')));
    srv.listen(port,'127.0.0.1',()=>srv.close(ok));
  });
}
async function run() {
  const {values:args}=parseArgs({options:{
    start:{type:'boolean'},new:{type:'boolean'},
    home:{type:'string'},port:{type:'string'},root:{type:'string'},
  }});
  if (Number(process.versions.node.split('.')[0]) < 24) throw Error('Install Node.js 24 or newer.');
  const root=resolve(args.root || (args.start && existsSync(join(source,'current.json')) ? source :
    join(process.env.LOCALAPPDATA || homedir(),'MESH Desktop Beta')));
  const pointer=join(root,'current.json');
  checkDirectory(root);
  if (lstatSync(pointer,{throwIfNoEntry:false}) && !lstatSync(pointer).isFile()) throw Error('Invalid installation marker.');
  const current=existsSync(pointer)?JSON.parse(readFileSync(pointer,'utf8')):null;
  if (current && (!isAbsolute(current.home) || !/^\d+\.\d+\.\d+-beta\.\d+$/.test(current.version))) throw Error('Invalid installation metadata.');
  if (!current && existsSync(join(root,'versions'))) throw Error('Installation marker missing. Restore current.json before updating.');
  if (args.start && !current) throw Error('Run Install-MESH.cmd first.');
  const port=Number(args.port || process.env.MESH_BETA_PORT || current?.port || 41942);
  if (!Number.isInteger(port) || port<1024 || port>65534 || (port>=41841 && port<=41843)) throw Error('Invalid or reserved port.');
  if (current && port!==current.port) throw Error('Restart with the original port ' + current.port + '.');
  await assertAvailable(port);
  const home=await selectHome(current,args.home || process.env.MESH_BETA_HOME,args.new,root);
  checkDirectory(home);
  const db=join(home,'studio.sqlite');
  if (existsSync(db) && !lstatSync(db).isFile()) throw Error('Expected a regular database file.');
  if (isInside(root,home) || isInside(home,root) || isInside(source,home) || isInside(home,source)) throw Error('Keep data outside the installation and source.');
  if (existsSync(join(home,'..','release.json')) || existsSync(join(home,'release.json'))) throw Error('Use a portable Beta data folder, not an installed production database.');
  // Every managed launch reserves the external profile independently of the HTTP port.
  mkdirSync(home,{recursive:true,mode:0o700});
  const lock=join(home,'.mesh-beta-owner');
  const owner=JSON.stringify({pid:process.pid,id:randomUUID()});
  if (lstatSync(lock,{throwIfNoEntry:false})) {
    if (!lstatSync(lock).isFile()) throw Error('Invalid profile lock.');
    const id=JSON.parse(readFileSync(lock,'utf8')).pid;
    if (!Number.isSafeInteger(id) || id<1) throw Error('Invalid profile owner.');
    try { process.kill(id,0); throw Error('This profile is already in use. Stop the previous Beta.'); }
    catch(e) { if(e.code!=='ESRCH') throw e; }
    unlinkSync(lock);
  }
  writeFileSync(lock,owner,{flag:'wx',mode:0o600});
  process.once('exit',()=>{try{if(readFileSync(lock,'utf8')===owner)unlinkSync(lock);}catch{}});
  console.log('MESH Beta data folder: '+home);
  if (!args.start) {
    if (isInside(root,source) || isInside(source,root)) throw Error('Extract the update outside the installation directory.');
    const {installBeta}=await import('./beta-upgrade.mjs');
    const result=await installBeta({source, installRoot:root, home, port});
    console.log('Installed '+result.version);
    if (result.backupPath) console.log('Database backup: '+result.backupPath);
    // Keep a launcher outside the download. The version pointer selects the only active release.
    for (const name of ['install-beta.mjs','Start-MESH.cmd']) {
      const tmp=join(root,'.launcher-'+randomUUID());
      try { copyFileSync(join(source,name),tmp); renameSync(tmp,join(root,name)); }
      finally { if (existsSync(tmp)) unlinkSync(tmp); }
    }
    console.log('Next launch: '+join(root,'Start-MESH.cmd'));
  }
  const active=JSON.parse(readFileSync(pointer,'utf8'));
  if (!/^\d+\.\d+\.\d+-beta\.\d+$/.test(active.version) || active.home!==home || active.port!==port) throw Error('Installation changed. Check current.json.');
  const folder=join(root,'versions',active.version);
  checkDirectory(folder);
  const entry=join(folder,'start-beta.mjs');
  if (!lstatSync(entry).isFile() || JSON.parse(readFileSync(join(folder,'package.json'),'utf8')).version!==active.version) throw Error('Release is incomplete.');
  process.env.MESH_BETA_HOME=home;
  process.env.MESH_BETA_PORT=String(port);
  await import(pathToFileURL(entry).href);
}
run().catch(error=>{console.error('MESH Beta: '+error.message);process.exitCode=1;});
