import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {tasks,lessons,refs} from './course.mjs';
test('course covers 25 OGE positions, separates sources, and keeps exam score at 31',()=>{
 assert.equal(tasks.length,156);
 assert.equal(new Set(tasks.map(t=>t.id)).size,156);
 assert.equal(tasks.filter(t=>t.source==='demo2027').length,6);
 assert.equal(lessons.length,20);
 assert.equal(Object.values(refs).flatMap(s=>s.split(' ')).length,75);
 for(let n=1;n<=25;n++)assert.equal(tasks.filter(t=>t.n===n&&t.source==='author').length,6);
 assert.equal(lessons[0].ids.length,19);
 assert.equal(lessons.at(-1).ids.length,25);
 const exam=lessons.at(-1).ids.map(id=>tasks.find(t=>t.id===id));
 assert.equal(exam.reduce((sum,t)=>sum+(t.kind==='written'?2:1),0),31);
 for(const t of tasks){assert.ok(t.p&&t.e);if(t.kind!=='written')assert.ok(Number.isFinite(Number(t.a)));}
});
test('API: roles, exact checking, stored progress, written review and exam locking',{timeout:60000},async()=>{
 const temp=mkdtempSync(join(tmpdir(),'oge-express-'));
 const listener=createServer();listener.listen(0,'127.0.0.1');await once(listener,'listening');const port=listener.address().port;await new Promise(r=>listener.close(r));
 const env={...process.env,PORT:String(port),HOST:'127.0.0.1',DB_PATH:join(temp,'test.sqlite'),TEACHER_PASSWORD:'test-only-long-password',TEACHER_LOGIN:'teacher',SECURE_COOKIE:'0'};
 let child;let base='http://127.0.0.1:'+port;
 async function start(){child=spawn(process.execPath,['server.mjs'],{cwd:new URL('.',import.meta.url),env,stdio:['ignore','pipe','pipe']});let err='';child.stderr.on('data',c=>err+=c);await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Server did not start '+err)),5000);child.stdout.on('data',()=>{clearTimeout(timer);resolve()});child.once('exit',()=>{clearTimeout(timer);reject(Error(err))});});}
 async function stop(){if(child&&child.exitCode===null){const p=once(child,'exit');child.kill();await p;}}
 async function request(path,data,cookie){let r=await fetch(base+'/api/'+path,{method:data===undefined?'GET':'POST',headers:{...(data!==undefined?{'Content-Type':'application/json'}:{}),...(cookie?{Cookie:cookie}:{})},...(data!==undefined?{body:JSON.stringify(data)}:{})});return {status:r.status,data:await r.json(),cookie:r.headers.get('set-cookie')?.split(';')[0]};}
 async function ok(path,data,cookie){let r=await request(path,data,cookie);assert.ok(r.status>=200&&r.status<300,JSON.stringify(r));return r;}
 try{
 await start();
 assert.equal((await request('course')).status,401);
 const tc=(await ok('login',{login:'teacher',password:env.TEACHER_PASSWORD})).cookie;
 const account=(await ok('teacher/students',{login:'student1',name:'Тест'},tc)).data;
 let sc=(await ok('login',account)).cookie;
 assert.equal((await request('teacher/students',undefined,sc)).status,404);
 assert.equal((await request('lesson?i=1',undefined,sc)).status,403);
 const diag=(await ok('lesson?i=0',undefined,sc)).data;
 assert.ok(diag.tasks.every(t=>!('a'in t)&&!('e'in t)));
 for(const t of diag.tasks){const key=tasks.find(x=>x.id===t.id).a;let r=await ok('answer',{lesson:0,task:t.id,answer:String(key),solution:''},sc);assert.equal(r.data.score,null);}
 const result=(await ok('finish',{lesson:0},sc)).data;assert.equal(result.score,19);assert.equal(result.complete,true);
 assert.equal((await request('answer',{lesson:0,task:diag.tasks[0].id,answer:'0'},sc)).status,409);
 for(let i=1;i<19;i++){
 const l=(await ok('lesson?i='+i,undefined,sc)).data;
 for(const t of l.tasks){
  const original=tasks.find(x=>x.id===t.id);
  if(i===1&&t===l.tasks[0]){const wrong=(await ok('answer',{lesson:i,task:t.id,answer:'999999'},sc)).data;assert.equal(wrong.score,0);}
  const answer=original.kind==='written'?'':String(original.a).replace('.',',');
  const r=(await ok('answer',{lesson:i,task:t.id,answer,solution:original.kind==='written'?'Тестовое решение':''},sc)).data;
  assert.equal(r.score,original.kind==='written'?null:1);
 }
 if(l.tasks.some(t=>t.kind==='written')){
 const student=(await ok('teacher/students',undefined,tc)).data[0];
 const rows=(await ok('teacher/review?student='+student.id,undefined,tc)).data;
 for(const row of rows.filter(x=>x.lesson===i&&x.taskInfo.kind==='written'))await ok('teacher/review',{id:row.id,score:2,feedback:'Проверено'},tc);
 }
 const p=(await ok('course',undefined,sc)).data.lessons[i];assert.ok(p.complete);
 }
 const final=(await ok('lesson?i=19',undefined,sc)).data;
 for(const t of final.tasks){const a=tasks.find(x=>x.id===t.id);await ok('answer',{lesson:19,task:t.id,answer:a.kind==='written'?'':String(a.a),solution:a.kind==='written'?'Тестовое решение':''},sc);}
 assert.equal((await ok('finish',{lesson:19},sc)).data.score,19);
 const st=(await ok('teacher/students',undefined,tc)).data[0];
 for(const r of (await ok('teacher/review?student='+st.id,undefined,tc)).data.filter(x=>x.lesson===19&&x.taskInfo.kind==='written'))await ok('teacher/review',{id:r.id,score:2,feedback:'Проверено'},tc);
 assert.equal((await ok('course',undefined,sc)).data.lessons.at(-1).score,31);
 await ok('teacher/import',{n:6,ref:'TEST',p:'2+2',a:'4',e:'4',kind:'number'},tc);
 assert.equal((await ok('course',undefined,sc)).data.lessons[1].complete,true);
 await stop();await start();
 sc=(await ok('login',account)).cookie;
 assert.equal((await ok('course',undefined,sc)).data.lessons.at(-1).score,31);
 }finally{await stop();rmSync(temp,{recursive:true,force:true});}
});
