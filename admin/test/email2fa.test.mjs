import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {generateKeyPairSync,randomBytes} from 'node:crypto';
import {createAdminServer} from '../server.mjs';
import {createAdminUser,passwordHash} from '../auth.mjs';
import {createMailer,mailProblem} from '../../backend server/mailer.mjs';

const {privateKey}=generateKeyPairSync('ed25519'),PASSWORD='long-owner-password';
async function world(options={}){
 const state={time:Date.now(),mail:[],mailDown:false};
 const mailer={configured:true,send:async m=>{if(state.mailDown)throw Error('down');state.mail.push(m)}};
 const admin=createAdminServer({privateKey,authKey:randomBytes(32),now:()=>state.time,env:{},mailer,...options});
 const base=await new Promise(ok=>admin.server.listen(0,'127.0.0.1',()=>ok('http://127.0.0.1:'+admin.server.address().port)));
 createAdminUser(admin.db,{email:'owner@test.example',name:'Owner',role:'owner',password:PASSWORD},state.time);
 const post=async(path,body)=>{const r=await fetch(base+'/api/'+path,{method:'POST',headers:{'content-type':'application/json',origin:base},body:JSON.stringify(body)});return {status:r.status,data:await r.json(),cookies:r.headers.getSetCookie()}};
 const login=(password=PASSWORD)=>post('login',{email:'owner@test.example',password});
 const code=()=>/code is (\d{6})/.exec(state.mail.at(-1).text)[1];
 const wrong=()=>code()==='000000'?'111111':'000000';
 return {state,db:admin.db,post,login,code,wrong,close:async()=>{await new Promise(ok=>admin.server.close(ok));admin.db.close()}};
}
const using=(name,fn,options)=>test(name,async()=>{const w=await world(options);try{await fn(w)}finally{await w.close()}});

using('a password alone never signs in, and the code is emailed only after the right password',async w=>{
 assert.equal((await w.login('not-the-password-x')).status,401);assert.equal(w.state.mail.length,0);
 const r=await w.login();assert.equal(r.status,200);assert.equal(r.cookies.length,0);assert.equal(r.data.sentTo,'ow***@test.example');
 assert.equal(w.state.mail[0].to,'owner@test.example');assert.ok(!JSON.stringify(r.data).includes(w.code()));
 assert.ok(!JSON.stringify(w.db.prepare('SELECT * FROM admin_email_codes').all()).includes('"'+w.code()+'"'),'only a keyed hash is stored');
 const done=await w.post('login/verify',{challenge:r.data.challenge,code:w.code()});assert.equal(done.status,200);assert.equal(done.cookies.length,2);
});

using('five wrong codes lock the sign-in, even against the right code',async w=>{
 const {challenge}=(await w.login()).data;
 for(const status of [401,401,401,401,429])assert.equal((await w.post('login/verify',{challenge,code:w.wrong()})).status,status);
 assert.equal((await w.post('login/verify',{challenge,code:w.code()})).status,429);
});

using('codes expire, and a newer sign-in or password change cancels older codes',async w=>{
 let {challenge}=(await w.login()).data;w.state.time+=10*60000;
 assert.equal((await w.post('login/verify',{challenge,code:w.code()})).status,401);
 const first=(await w.login()).data.challenge,old=w.code();await w.login();
 assert.equal((await w.post('login/verify',{challenge:first,code:old})).status,401);
 challenge=(await w.login()).data.challenge;w.db.prepare('UPDATE admin_users SET password=?').run(passwordHash('another-long-password'));
 assert.equal((await w.post('login/verify',{challenge,code:w.code()})).status,401);
});

using('resending waits, replaces the code, keeps the wrong-code count and is capped',async w=>{
 const {challenge}=(await w.login()).data,first=w.code();
 assert.equal((await w.post('login/resend',{challenge})).status,429);
 await w.post('login/verify',{challenge,code:w.wrong()});
 for(const status of [200,200,429]){w.state.time+=31000;assert.equal((await w.post('login/resend',{challenge})).status,status)}
 assert.equal(w.state.mail.length,3);assert.equal(w.db.prepare('SELECT attempts FROM admin_email_codes').get().attempts,1);
 if(first!==w.code())assert.equal((await w.post('login/verify',{challenge,code:first})).status,401);
 assert.equal((await w.post('login/verify',{challenge,code:w.code()})).status,200);
});

using('one account can only be sent a few codes in 15 minutes',async w=>{
 for(let i=0;i<6;i++)assert.equal((await w.login()).status,200);
 assert.equal((await w.login()).status,429);assert.equal(w.state.mail.length,6);
 w.state.time+=16*60000;assert.equal((await w.login()).status,200);
});

using('a failed email gives no way in',async w=>{
 w.state.mailDown=true;const r=await w.login();assert.equal(r.status,502);assert.equal(r.data.challenge,undefined);assert.equal(r.cookies.length,0);
});

using('without mail settings nobody can sign in',async w=>{
 const r=await w.login();assert.equal(r.status,503);assert.equal(r.cookies.length,0);
},{mailer:createMailer({})});

async function smtp(rejectAuth=false){
 const seen=[];
 const server=net.createServer(socket=>{let data=false,buffer='';socket.write('220 test\r\n');socket.on('error',()=>{});socket.on('data',d=>{buffer+=d;let i;while((i=buffer.indexOf('\r\n'))>=0){const line=buffer.slice(0,i);buffer=buffer.slice(i+2);seen.push(line);if(data){if(line==='.'){data=false;socket.write('250 ok\r\n')}continue}const verb=line.split(' ')[0];if(verb==='DATA'){data=true;socket.write('354 go\r\n')}else if(verb==='EHLO')socket.write('250-test\r\n250 AUTH PLAIN\r\n');else if(verb==='AUTH')socket.write(rejectAuth?'535 no\r\n':'235 ok\r\n');else socket.write(verb==='QUIT'?'221 bye\r\n':'250 ok\r\n')}})});
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
 return {seen,env:{SMTP_HOST:'127.0.0.1',SMTP_PORT:String(server.address().port),SMTP_USER:'sender@test.example',SMTP_PASS:'test-only-pass',SMTP_FROM:'Shop Billing <sender@test.example>'},close:()=>new Promise(ok=>server.close(ok))};
}
const message={to:'owner@test.example',subject:'Code',text:'Your sign-in code is 123456\n'};

test('the mailer speaks SMTP and reports a refusal without leaking the password',async()=>{
 const good=await smtp(),bad=await smtp(true);
 try{
  await createMailer(good.env).send(message);
  assert.ok(good.seen.includes('MAIL FROM:<sender@test.example>'));assert.ok(good.seen.includes('RCPT TO:<owner@test.example>'));
  const body=good.seen.slice(good.seen.indexOf('',good.seen.indexOf('DATA'))+1,good.seen.indexOf('.')).join('');assert.equal(Buffer.from(body,'base64').toString(),message.text);
  await assert.rejects(createMailer(bad.env).send(message),e=>/535/.test(e.message)&&!e.message.includes('AUTH PLAIN'));
  await assert.rejects(createMailer(good.env).send({...message,to:'a@b.example\r\nRCPT TO:<x@y.example>'}),/Invalid email/);
 }finally{await good.close();await bad.close()}
});

test('mail settings are checked',()=>{
 assert.match(mailProblem({}),/SMTP_HOST/);assert.match(mailProblem({SMTP_HOST:'h',SMTP_USER:'a@b.example'}),/SMTP_PASS/);
 assert.equal(mailProblem({SMTP_HOST:'h',SMTP_FROM:'a@b.example'}),null);
});
