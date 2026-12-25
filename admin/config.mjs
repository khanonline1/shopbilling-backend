import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomBytes,createPrivateKey} from 'node:crypto';
const root=dirname(fileURLToPath(import.meta.url)),backend=resolve(root,'../backend server');
export function config(){
 const envFile=resolve(backend,'.env');if(existsSync(envFile))process.loadEnvFile(envFile);
 // The backend's relative settings use its own working directory.
 process.chdir(backend);
 const dbPath=resolve(process.env.ADMIN_DB_PATH||process.env.DATABASE_PATH||'data/entitlements.sqlite'),keyPath=resolve(process.env.SIGNING_KEY_PATH||'data/signing-key.pem');
 const authPath=resolve(process.env.ADMIN_AUTH_KEY_PATH||resolve(root,'data/auth-key.bin'));
 mkdirSync(dirname(dbPath),{recursive:true});mkdirSync(dirname(authPath),{recursive:true});
 if(!existsSync(authPath))try{writeFileSync(authPath,randomBytes(32),{flag:'wx',mode:0o600})}catch(e){if(e.code!=='EEXIST')throw e}
 return {dbPath,privateKey:createPrivateKey(readFileSync(keyPath)),authKey:readFileSync(authPath),publicOrigin:process.env.ADMIN_PUBLIC_ORIGIN||null,backupDir:process.env.BACKUP_DIR?resolve(process.env.BACKUP_DIR):resolve(dirname(dbPath),'backups')};
}
