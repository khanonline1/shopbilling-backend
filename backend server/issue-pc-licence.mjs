import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
const [device,business,until]=process.argv.slice(2);
if(!device||!business||!until||!/^[A-Za-z0-9_-]{16,80}$/.test(device)||!/^\d{4}-\d{2}-\d{2}$/.test(until))throw new Error('Usage: node issue-pc-licence.mjs <device-id> "Business name" <YYYY-MM-DD>');
const end=new Date(until+'T23:59:59.999Z');if(!Number.isFinite(end.getTime())||end<=new Date())throw new Error('Expiry must be in the future.');
const key=createPrivateKey(readFileSync(process.env.SIGNING_KEY_PATH||'data/signing-key.pem'));
const payload=Buffer.from(JSON.stringify({v:2,b:business,d:device,p:'pro',product:'offline_pc',iat:new Date().toISOString(),e:end.toISOString(),paidUntil:end.toISOString()}));
console.log(payload.toString('base64url')+'.'+sign(null,payload,key).toString('base64url'));
