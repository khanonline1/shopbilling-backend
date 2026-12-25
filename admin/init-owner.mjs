import {DatabaseSync} from 'node:sqlite';
import {initBillingSchema} from '../backend server/admin-policy.mjs';
import {createAdminUser} from './auth.mjs';
import {config} from './config.mjs';
import {mailProblem} from '../backend server/mailer.mjs';
const {dbPath}=config(),db=new DatabaseSync(dbPath);initBillingSchema(db);
if(db.prepare("SELECT id FROM admin_users WHERE role='owner' AND active=1").get())throw Error('An active owner already exists. Add staff using the dashboard.');
let data='';for await(const c of process.stdin)data+=c;
const input=JSON.parse(data);db.exec('BEGIN IMMEDIATE');
try{if(db.prepare("SELECT id FROM admin_users WHERE role='owner' AND active=1").get())throw Error('Owner already exists.');
const u=createAdminUser(db,{...input,role:'owner'});
db.prepare('INSERT INTO admin_audit(actor_id,actor_email,action,target_type,target_id,reason,details,at) VALUES(?,?,?,?,?,?,?,?)').run(u.id,u.email,'admin.bootstrap','admin',u.id,'Initial owner setup','{}',Date.now());db.exec('COMMIT');
console.log('OWNER CREATED: '+u.email+'\nEvery sign-in needs a code emailed to this address. Test delivery with: node send-test-email.mjs '+u.email);
const problem=mailProblem();if(problem)console.log('WARNING: '+problem);
}catch(e){db.exec('ROLLBACK');throw e}finally{db.close()}
