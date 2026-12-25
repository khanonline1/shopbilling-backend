// Last-resort recovery, run on the server itself: gives one administrator a new
// password. Sign-in still needs the emailed code. Reads {"email","password"} from stdin.
import {DatabaseSync} from 'node:sqlite';
import {initBillingSchema} from '../backend server/admin-policy.mjs';
import {passwordHash} from './auth.mjs';
import {config} from './config.mjs';
let data='';for await(const c of process.stdin)data+=c;
const input=JSON.parse(data),{dbPath}=config(),db=new DatabaseSync(dbPath);initBillingSchema(db);
const user=db.prepare('SELECT id,email FROM admin_users WHERE email=?').get(String(input.email||'').trim().toLowerCase());
if(!user){console.error('No administrator uses that email.');process.exit(1)}
const password=passwordHash(input.password);
db.exec('BEGIN IMMEDIATE');
try{
 db.prepare('UPDATE admin_users SET password=?,active=1 WHERE id=?').run(password,user.id);
 db.prepare('DELETE FROM admin_email_codes WHERE user_id=?').run(user.id);
 db.prepare('DELETE FROM admin_sessions WHERE user_id=?').run(user.id);
 db.prepare('INSERT INTO admin_audit(actor_id,actor_email,action,target_type,target_id,reason,details,at) VALUES(?,?,?,?,?,?,?,?)').run(user.id,user.email,'admin.console_reset','admin',user.id,'Reset from the server console','{}',Date.now());
 db.exec('COMMIT');
}catch(e){db.exec('ROLLBACK');throw e}finally{db.close()}
console.log('Password replaced for '+user.email+'. Sign in with it, then enter the code emailed to that address.');
