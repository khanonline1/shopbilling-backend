import {randomBytes,randomUUID,randomInt,scrypt,scryptSync,timingSafeEqual,createHash,createHmac} from 'node:crypto';
import {promisify} from 'node:util';
const scryptAsync=promisify(scrypt);
export const hash=t=>createHash('sha256').update(t).digest('hex');
export const newToken=()=>randomBytes(32).toString('base64url');
export function safeEqual(a,b){const x=Buffer.from(String(a)),y=Buffer.from(String(b));return x.length===y.length&&timingSafeEqual(x,y)}
export const validPassword=v=>typeof v==='string'&&v.length>=14&&v.length<=128;
export function passwordHash(p){if(!validPassword(p))throw Error('Use a password of 14–128 characters');const salt=randomBytes(16).toString('hex');return salt+':'+scryptSync(p,salt,64).toString('hex')}
export async function passwordHashAsync(p){if(!validPassword(p))throw Error('Use a password of 14–128 characters');const salt=randomBytes(16).toString('hex');return salt+':'+(await scryptAsync(p,salt,64)).toString('hex')}
export function verifyPassword(p,encoded){if(typeof p!=='string'||p.length>128)return false;const [salt,expected]=String(encoded||'0'.repeat(32)+':'+ '0'.repeat(128)).split(':');return safeEqual(scryptSync(p,salt,64).toString('hex'),expected)}
export async function verifyPasswordAsync(p,encoded){if(typeof p!=='string'||p.length>128)return false;const [salt,expected]=String(encoded||'0'.repeat(32)+':'+ '0'.repeat(128)).split(':');const derived=await scryptAsync(p,salt,64);return safeEqual(derived.toString('hex'),expected)&&!!encoded&&encoded.includes(':')}
// Second sign-in step: a 6 digit code sent to the administrator's email.
export const newEmailCode=()=>String(randomInt(1000000)).padStart(6,'0');
export const codeHash=(key,id,code)=>createHmac('sha256',key).update(id+':'+code).digest('hex');
export const maskEmail=e=>{const [name,domain]=e.split('@');return name.slice(0,name.length>2?2:1)+'***@'+domain};
export function createAdminUser(db,{email,name,role,password},now=Date.now()){
 email=String(email||'').trim().toLowerCase();name=String(name||'').trim();if(email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||!name||name.length>100||!['owner','support','analyst'].includes(role)||!validPassword(password))throw Error('Valid email, name, role and 14–128 character password required.');
 const id=randomUUID();db.prepare('INSERT INTO admin_users(id,email,name,role,password,created) VALUES(?,?,?,?,?,?)').run(id,email,name,role,passwordHash(password),now);return {id,email,name,role};
}
