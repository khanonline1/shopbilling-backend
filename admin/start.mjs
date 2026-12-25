import {generateKeyPairSync,randomBytes} from 'node:crypto';
import {createAdminServer} from './server.mjs';
import {config} from './config.mjs';
import {mailProblem} from '../backend server/mailer.mjs';

const demo=process.argv.includes('--demo');
let options;
if(demo){const {demoPayments}=await import('./demo.mjs');options={demo:true,privateKey:generateKeyPairSync('ed25519').privateKey,authKey:randomBytes(32),payments:demoPayments,env:{},mailer:{configured:true,send:async m=>console.log('\nDEMO EMAIL to '+m.to+' (nothing is sent)\n'+m.text)}}}
else options=config();
const host=process.env.ADMIN_HOST||'127.0.0.1',port=Number(process.env.ADMIN_PORT||8788);
if(!demo&&!['127.0.0.1','localhost','::1'].includes(host)&&!options.publicOrigin)throw Error('ADMIN_HOST beyond this computer needs ADMIN_PUBLIC_ORIGIN (an https:// address behind a TLS proxy).');
const {server,db}=createAdminServer(options);
if(demo){const {seedDemo}=await import('./demo.mjs'),{password}=seedDemo(db);console.log('DEMO ONLY: synthetic data in memory, nothing is saved.\nEmail: owner@demo.example (also support@ and analyst@)\nPassword: '+password+'\nThe emailed sign-in code is printed in this window.')}
else{const problem=mailProblem();if(problem)console.warn('WARNING: nobody can sign in yet. '+problem)}
server.listen(port,demo?'127.0.0.1':host,()=>console.log('Shop Billing Admin: '+(options.publicOrigin||'http://127.0.0.1:'+port)));
let stopping=false;
const stop=()=>{if(stopping)return;stopping=true;setTimeout(()=>process.exit(1),8000).unref();server.close(()=>{db.close();process.exit(0)});server.closeIdleConnections()};
process.on('SIGTERM',stop);process.on('SIGINT',stop);
