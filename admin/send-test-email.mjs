// Checks the SMTP settings before anyone relies on them to sign in.
// Usage: node send-test-email.mjs you@example.com
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createMailer} from '../backend server/mailer.mjs';

const envFile=fileURLToPath(new URL('../backend%20server/.env',import.meta.url));
if(existsSync(envFile))process.loadEnvFile(envFile);
const to=process.argv[2];
if(!to){console.error('Usage: node send-test-email.mjs you@example.com');process.exit(1)}
try{
 await createMailer().send({to,subject:'Shop Billing Admin test email',text:'Email delivery works. Sign-in codes will arrive like this.\n'});
 console.log('Sent to '+to+'. Check the inbox and spam folder.');
}catch(e){console.error('Not sent: '+e.message);process.exit(1)}
