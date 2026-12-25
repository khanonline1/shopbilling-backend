// Checks the page files themselves: the server's content policy blocks inline
// styles and scripts without any visible error, and a wrong icon name would
// quietly show the fallback icon.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
const dir=new URL('../public/',import.meta.url),files=readdirSync(dir),read=f=>readFileSync(new URL(f,dir),'utf8');
const html=read('index.html'),scripts=files.filter(f=>f.endsWith('.js')).map(f=>[f,read(f)]);

test('pages have no inline styles, inline scripts or outside addresses',()=>{
 for(const [name,text] of [['index.html',html],...scripts]){
  assert.doesNotMatch(text,/\sstyle="/,name+' has an inline style');
  assert.doesNotMatch(text,/<[a-z][^>]*\son[a-z]+=/,name+' has an inline event handler');
  assert.doesNotMatch(text,/(?:src|href)="(?:https?:)?\/\//,name+' loads something from another site');
 }
 assert.doesNotMatch(html,/<style|<script(?![^>]*\ssrc=)/);
 assert.doesNotMatch(read('styles.css'),/@import|url\("?(?:https?:)?\/\//);
});

test('every file in public is served, and every icon exists',()=>{
 const server=readFileSync(new URL('../server.mjs',import.meta.url),'utf8');
 for(const f of files)assert.ok(server.includes("'"+f+"'"),f+' is not in the list of served files');
 const core=read('core.js'),set=core.slice(core.indexOf('const paths={'),core.indexOf('export const icon=')),known=new Set([...set.matchAll(/[\s,{]([a-z]+):'M/g)].map(m=>m[1]));
 const used=new Set([...html.matchAll(/data-icon="([^"]+)"/g)].map(m=>m[1]));
 for(const [,text] of scripts)for(const m of text.matchAll(/(?:\bicon\(|\bchip\(|iconName:)'([a-z]+)'/g))used.add(m[1]);
 const menu=scripts.find(([f])=>f==='app.js')[1];for(const m of menu.matchAll(/\['([a-z]+)','[A-Z][^']+',(?:ALL|STAFF|OWNER|\[)/g))used.add(m[1]);
 for(const platform of ['android','windows','ios'])used.add(platform);
 assert.ok(used.size>30,'icon names were not found, only '+used.size);
 assert.deepEqual([...used].filter(n=>!known.has(n)),[]);
});
