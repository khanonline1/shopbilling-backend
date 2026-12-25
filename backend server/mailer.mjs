// Small SMTP sender for administrator sign-in codes. No packages needed.
// Settings: SMTP_HOST, SMTP_PORT (587 STARTTLS or 465 TLS), SMTP_USER, SMTP_PASS, SMTP_FROM.
import net from 'node:net';
import tls from 'node:tls';
import {randomUUID} from 'node:crypto';

const LOCAL=['127.0.0.1','localhost','::1'];
const ADDRESS=/^[^\s@<>,;"]+@[^\s@<>,;"]+$/;
const address=v=>{const s=String(v||''),a=(/<([^<>]*)>\s*$/.exec(s)?.[1]??s).trim();if(!ADDRESS.test(a)||/[\r\n]/.test(s))throw Error('Invalid email address');return a};

/** Problem with the settings as text, or null when mail can be sent. */
export function mailProblem(env=process.env){
 if(!env.SMTP_HOST)return 'SMTP_HOST is not set, so administrator sign-in codes cannot be emailed.';
 if(!env.SMTP_FROM&&!env.SMTP_USER)return 'Set SMTP_FROM to the sender address for sign-in codes.';
 try{address(env.SMTP_FROM||env.SMTP_USER)}catch{return 'SMTP_FROM is not a valid email address.'}
 const port=Number(env.SMTP_PORT||587);
 if(!Number.isInteger(port)||port<1||port>65535)return 'SMTP_PORT is not a valid port.';
 if(env.SMTP_USER&&!env.SMTP_PASS)return 'SMTP_PASS is not set.';
 return null;
}

function session(socket){
 let buffer='',waiting=null,failure=null;const replies=[];
 const settle=()=>{if(!waiting)return;const {ok,no}=waiting;if(replies.length){waiting=null;ok(replies.shift())}else if(failure){waiting=null;no(failure)}};
 const fail=e=>{failure??=e;settle()};
 let lines=[];
 const onData=chunk=>{buffer+=chunk;if(buffer.length>65536)return fail(Error('Mail server reply too long'));let i;while((i=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,i).replace(/\r$/,'');buffer=buffer.slice(i+1);lines.push(line);if(!/^\d{3}-/.test(line)){replies.push({code:Number(line.slice(0,3)),text:lines.join('\n')});lines=[]}}settle()};
 const onClose=()=>fail(Error('Mail server closed the connection'));
 socket.setEncoding('utf8');socket.on('data',onData);socket.on('error',fail);socket.on('close',onClose);
 const read=()=>new Promise((ok,no)=>{waiting={ok,no};settle()});
 return {
  // step names the stage in errors; the command itself may hold a password.
  async expect(codes,step,command){if(command!==undefined)socket.write(command+'\r\n');const r=await read();if(!codes.includes(r.code))throw Error('Mail server refused '+step+' ('+r.code+')');return r},
  release(){socket.off('data',onData);socket.off('close',onClose)},
 };
}

async function deliver(env,{to,subject,text},timeout){
 const host=env.SMTP_HOST,port=Number(env.SMTP_PORT||587),from=address(env.SMTP_FROM||env.SMTP_USER),rcpt=address(to);
 const secureOptions={host,servername:net.isIP(host)?undefined:host};
 let socket=port===465?tls.connect({...secureOptions,port}):net.connect({host,port});
 const timer=setTimeout(()=>socket.destroy(Error('Mail server timed out')),timeout);
 try{
  let s=session(socket),secure=port===465;
  await s.expect([220],'the connection');
  let hello=await s.expect([250],'EHLO','EHLO localhost');
  if(!secure&&/^\d{3}[- ]STARTTLS\b/im.test(hello.text)){
   await s.expect([220],'STARTTLS','STARTTLS');s.release();
   const plain=socket;socket=tls.connect({...secureOptions,socket:plain});socket.on('close',()=>plain.destroy());s=session(socket);secure=true;
   hello=await s.expect([250],'EHLO','EHLO localhost');
  }
  // Codes and passwords only leave this computer over TLS.
  if(!secure&&!LOCAL.includes(host))throw Error('Mail server does not offer TLS');
  if(env.SMTP_USER)await s.expect([235],'the sign-in','AUTH PLAIN '+Buffer.from('\0'+env.SMTP_USER+'\0'+env.SMTP_PASS).toString('base64'));
  await s.expect([250],'the sender','MAIL FROM:<'+from+'>');
  await s.expect([250,251],'the recipient','RCPT TO:<'+rcpt+'>');
  await s.expect([354],'the message','DATA');
  const header=v=>String(v).replace(/[\r\n]+/g,' ');
  const body=Buffer.from(text,'utf8').toString('base64').replace(/.{76}/g,'$&\r\n');
  await s.expect([250],'the message',['From: '+header(env.SMTP_FROM||env.SMTP_USER),'To: '+rcpt,'Subject: '+header(subject),'Date: '+new Date().toUTCString(),'Message-ID: <'+randomUUID()+'@'+from.split('@')[1]+'>','MIME-Version: 1.0','Content-Type: text/plain; charset=utf-8','Content-Transfer-Encoding: base64','Auto-Submitted: auto-generated','',body,'.'].join('\r\n'));
  socket.write('QUIT\r\n');socket.end();
 }catch(e){socket.destroy();throw e}
 finally{clearTimeout(timer)}
}

export function createMailer(env=process.env,{timeout=15000}={}){
 const problem=mailProblem(env);
 return {configured:!problem,problem,send:async message=>{if(problem)throw Error(problem);await deliver(env,message,timeout)}};
}
