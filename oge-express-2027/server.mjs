import {createServer} from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {randomBytes,scryptSync,timingSafeEqual} from 'node:crypto';
import {readFileSync,mkdirSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tasks,lessons,sources,refs} from './course.mjs';

const dir=dirname(fileURLToPath(import.meta.url));
const dbpath=resolve(process.env.DB_PATH||resolve(dir,'data','course.sqlite'));
mkdirSync(dirname(dbpath),{recursive:true});
const db=new DatabaseSync(dbpath);
db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,login TEXT UNIQUE NOT NULL,name TEXT NOT NULL,hash TEXT NOT NULL,role TEXT NOT NULL CHECK(role IN ('student','teacher'))); CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,user_id INTEGER NOT NULL REFERENCES users(id),expires INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS attempts(id INTEGER PRIMARY KEY,user_id INTEGER NOT NULL REFERENCES users(id),lesson INTEGER NOT NULL,task TEXT NOT NULL,answer TEXT NOT NULL,solution TEXT NOT NULL,score INTEGER,feedback TEXT DEFAULT '',created TEXT DEFAULT CURRENT_TIMESTAMP); CREATE TABLE IF NOT EXISTS exams(user_id INTEGER NOT NULL,lesson INTEGER NOT NULL,finished INTEGER DEFAULT 0,started INTEGER NOT NULL,PRIMARY KEY(user_id,lesson)); CREATE INDEX IF NOT EXISTS idx_attempt ON attempts(user_id,lesson,task,id); CREATE TABLE IF NOT EXISTS extra(id TEXT PRIMARY KEY,n INTEGER NOT NULL,p TEXT NOT NULL,a TEXT,e TEXT NOT NULL,kind TEXT NOT NULL,source TEXT NOT NULL,ref TEXT NOT NULL);");
const pw=process.env.TEACHER_PASSWORD;
const teacherLogin=process.env.TEACHER_LOGIN||'teacher';
if(!db.prepare("SELECT id FROM users WHERE role='teacher'").get()){
 if(!pw||pw.length<12) throw Error('Set TEACHER_PASSWORD (minimum 12 characters) before the first start.');
 db.prepare("INSERT INTO users(login,name,hash,role) VALUES(?,?,?,'teacher')").run(teacherLogin,'Преподаватель',hash(pw));
}
function hash(p){const s=randomBytes(16).toString('hex');return s+':'+scryptSync(p,s,64).toString('hex');}
function valid(p,h){const [s,k]=h.split(':');return timingSafeEqual(scryptSync(p,s,64),Buffer.from(k,'hex'));}
const base=new Map(tasks.map(t=>[t.id,t]));
if(base.size!==tasks.length||lessons.some(l=>l.ids.some(id=>!base.has(id))))throw Error('Invalid course');
const getTask=id=>base.get(id)||db.prepare('SELECT * FROM extra WHERE id=?').get(id);
const publicTask=({a,e,...t})=>t;
function number(s){s=String(s).trim().replace(/\u2212/g,'-').replace(',','.');if(!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(s))return NaN;return Number(s);}
export function correct(t,s){if(t.kind==='digits')return String(s).trim()===String(t.a);const n=number(s),a=number(t.a);return Number.isFinite(n)&&Number.isFinite(a)&&n===a;}
function latest(uid,lesson){return db.prepare('SELECT a.* FROM attempts a JOIN (SELECT task,max(id) id FROM attempts WHERE user_id=? AND lesson=? GROUP BY task) b ON a.id=b.id').all(uid,lesson);}
function best(uid,lesson){return db.prepare('SELECT task,max(score) score,count(*) tries FROM attempts WHERE user_id=? AND lesson=? GROUP BY task').all(uid,lesson);}
function lessonIds(i){const l=lessons[i];return l?l.ids.concat(l.mode==='lesson'?db.prepare('SELECT id,n FROM extra').all().filter(t=>l.numbers.includes(t.n)).map(t=>t.id):[]):[];}
function summary(uid,i){let ids=lessonIds(i);let rows=best(uid,i).filter(x=>ids.includes(x.task));let score=rows.reduce((s,r)=>s+(r.score||0),0), max=ids.reduce((s,id)=>s+(getTask(id).kind==='written'?2:1),0);const mandatory=lessons[i].ids;const core=rows.filter(r=>mandatory.includes(r.task));const coreMax=mandatory.reduce((s,id)=>s+(getTask(id).kind==='written'?2:1),0);const coreScore=core.reduce((s,r)=>s+(r.score||0),0);const isExam=lessons[i].mode==='exam';const finished=!!db.prepare('SELECT finished FROM exams WHERE user_id=? AND lesson=?').get(uid,i)?.finished;return {lesson:i,total:ids.length,done:rows.length,score,max,mastery:max?Math.round(100*score/max):0,pending:latest(uid,i).filter(r=>r.score===null).length,complete:isExam?finished:core.length===mandatory.length&&coreScore>=Math.ceil(coreMax*.8),coreDone:core.length,coreTotal:mandatory.length,coreScore,coreMax,finished};}
function unlocked(uid,i){return i===0||summary(uid,i-1).complete;}
function user(req){let token=(req.headers.cookie||'').match(/(?:^|;\s*)oge_session=([a-f0-9]{64})(?:;|$)/)?.[1];if(!token)return null;return db.prepare('SELECT u.id,u.login,u.name,u.role FROM sessions s JOIN users u ON s.user_id=u.id WHERE token=? AND expires>?').get(token,Date.now());}
const loginAttempts=new Map();
function send(res,status,data){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data));}
function err(res,status,error){send(res,status,{error});}
async function body(req){let chunks=[],size=0;for await(const c of req){size+=c.length;if(size>65536)throw Error('Слишком большой запрос');chunks.push(c);}return JSON.parse(Buffer.concat(chunks).toString()||'{}');}
const server=createServer(async(req,res)=>{
 try{
  const url=new URL(req.url,'http://localhost'), path=url.pathname;
  res.setHeader('X-Frame-Options','DENY');res.setHeader('Referrer-Policy','same-origin');res.setHeader('X-Content-Type-Options','nosniff');
  if(req.method==='GET'&&path==='/'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Content-Security-Policy':"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"});return res.end(readFileSync(resolve(dir,'index.html')));}
  if(req.method==='POST'&&req.headers.origin){const expected=process.env.PUBLIC_ORIGIN||((process.env.SECURE_COOKIE==='1'?'https':'http')+'://'+req.headers.host);if(req.headers.origin!==expected)return err(res,403,'Недопустимый источник запроса.');}
  if(path==='/api/login'&&req.method==='POST'){
   const key=req.socket.remoteAddress;let rate=loginAttempts.get(key)||{n:0,until:Date.now()+600000};if(rate.until<Date.now())rate={n:0,until:Date.now()+600000};if(rate.n>=20)return err(res,429,'Слишком много попыток.');rate.n++;loginAttempts.set(key,rate);
   const b=await body(req),p=String(b.password||'');if(p.length>256)return err(res,400,'Некорректный пароль');
   const u=db.prepare('SELECT * FROM users WHERE login=?').get(String(b.login||'').trim());
   if(!u||!valid(p,u.hash))return err(res,401,'Неверный логин или пароль.');
   loginAttempts.delete(key);const token=randomBytes(32).toString('hex');db.prepare('DELETE FROM sessions WHERE expires<=?').run(Date.now());db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(token,u.id,Date.now()+604800000);
   res.setHeader('Set-Cookie','oge_session='+token+'; Path=/; HttpOnly; SameSite=Strict; Max-Age=604800'+(process.env.SECURE_COOKIE==='1'?'; Secure':''));return send(res,200,{id:u.id,name:u.name,role:u.role});
  }
  const u=user(req);
  if(path==='/api/me'&&req.method==='GET')return send(res,200,u);
  if(!u)return err(res,401,'Войдите в аккаунт.');
  if(path==='/api/logout'&&req.method==='POST'){db.prepare('DELETE FROM sessions WHERE token=?').run(req.headers.cookie.match(/oge_session=([a-f0-9]{64})/)[1]);res.setHeader('Set-Cookie','oge_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');return send(res,200,{});}
  if(path==='/api/course'&&req.method==='GET')return send(res,200,{lessons:lessons.map((l,i)=>({title:l.title,numbers:l.numbers,mode:l.mode,...(u.role==='student'?{...summary(u.id,i),unlocked:unlocked(u.id,i)}:{})})),sources,refs});
  if(path==='/api/lesson'&&req.method==='GET'){
   const i=Number(url.searchParams.get('i'));if(!Number.isInteger(i)||!lessons[i])return err(res,404,'Урок не найден');
   if(u.role==='student'&&!unlocked(u.id,i))return err(res,403,'Сначала завершите предыдущий урок.');
   const l=lessons[i];let exam=null;
   if(u.role==='student'&&l.mode==='exam'){db.prepare('INSERT OR IGNORE INTO exams(user_id,lesson,started) VALUES(?,?,?)').run(u.id,i,Date.now());exam=db.prepare('SELECT * FROM exams WHERE user_id=? AND lesson=?').get(u.id,i);}
   const results=u.role==='student'?latest(u.id,i).map(r=>l.mode==='exam'&&!exam.finished?{...r,score:null,feedback:''}:r):[];
   return send(res,200,{...l,tasks:lessonIds(i).map(id=>publicTask(getTask(id))),results,exam,progress:u.role==='student'?summary(u.id,i):null});
  }
  if(path==='/api/answer'&&req.method==='POST'&&u.role==='student'){
   const b=await body(req),i=Number(b.lesson),t=getTask(String(b.task));if(!lessons[i]||!t||!lessonIds(i).includes(t.id)||!unlocked(u.id,i))return err(res,400,'Задание недоступно.');
   const exam=lessons[i].mode==='exam';
   if(exam){const x=db.prepare('SELECT * FROM exams WHERE user_id=? AND lesson=?').get(u.id,i);if(!x||x.finished)return err(res,409,'Экзамен не открыт или уже завершён.');}
   const answer=String(b.answer||'').trim(),solution=String(b.solution||'').trim();if(answer.length>1000||solution.length>20000||(!answer&&!solution)||(t.kind==='written'&&!solution)||(t.kind!=='written'&&!answer))return err(res,400,'Заполните ответ и, для второй части, решение.');
   const score=t.kind==='written'||exam?null:correct(t,answer)?1:0;const feedback=score===1?t.e:score===0?'Попробуйте ещё раз. Проверьте формулу и знаки.':'';
   db.prepare('INSERT INTO attempts(user_id,lesson,task,answer,solution,score,feedback) VALUES(?,?,?,?,?,?,?)').run(u.id,i,t.id,answer,solution,score,feedback);
   return send(res,200,{score,feedback,progress:summary(u.id,i)});
  }
  if(path==='/api/finish'&&req.method==='POST'&&u.role==='student'){
   const b=await body(req),i=Number(b.lesson);if(!lessons[i]||lessons[i].mode!=='exam'||!unlocked(u.id,i))return err(res,400,'Нет экзамена.');
   const x=db.prepare('SELECT * FROM exams WHERE user_id=? AND lesson=?').get(u.id,i);if(!x||x.finished)return err(res,409,'Экзамен уже завершён или не начат.');
   db.exec('BEGIN');try{for(const r of latest(u.id,i)){const t=getTask(r.task);if(t.kind!=='written'){const c=correct(t,r.answer);db.prepare('UPDATE attempts SET score=?,feedback=? WHERE id=?').run(c?1:0,t.e,r.id);}}db.prepare('UPDATE exams SET finished=1 WHERE user_id=? AND lesson=?').run(u.id,i);db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}
   return send(res,200,summary(u.id,i));
  }
  if(path==='/api/teacher/students'&&u.role==='teacher'){
   if(req.method==='GET'){const list=db.prepare("SELECT id,login,name FROM users WHERE role='student'").all().map(s=>({...s,progress:lessons.map((_,i)=>summary(s.id,i))}));return send(res,200,list);}
   if(req.method==='POST'){const b=await body(req),login=String(b.login||'').trim(),name=String(b.name||'').trim();if(!/^[a-zA-Z0-9_-]{3,40}$/.test(login)||!name||name.length>80)return err(res,400,'Логин: 3–40 латинских букв/цифр; имя обязательно.');if(db.prepare('SELECT id FROM users WHERE login=?').get(login))return err(res,409,'Логин занят.');const password=randomBytes(12).toString('base64url');db.prepare("INSERT INTO users(login,name,hash,role) VALUES(?,?,?,'student')").run(login,name,hash(password));return send(res,201,{login,password});}
  }
  if(path==='/api/teacher/review'&&u.role==='teacher'){
   if(req.method==='GET'){const id=Number(url.searchParams.get('student'));if(!db.prepare("SELECT id FROM users WHERE id=? AND role='student'").get(id))return err(res,404,'Ученик не найден');const rows=db.prepare('SELECT a.* FROM attempts a JOIN (SELECT lesson,task,max(id) id FROM attempts WHERE user_id=? GROUP BY lesson,task) b ON a.id=b.id ORDER BY a.lesson,a.task').all(id);return send(res,200,rows.map(r=>({...r,taskInfo:getTask(r.task),lessonTitle:lessons[r.lesson].title,examOpen:lessons[r.lesson].mode==='exam'&&!db.prepare('SELECT finished FROM exams WHERE user_id=? AND lesson=?').get(id,r.lesson)?.finished}))); }
   if(req.method==='POST'){const b=await body(req),r=db.prepare('SELECT * FROM attempts WHERE id=?').get(Number(b.id)),score=Number(b.score);if(!r||getTask(r.task)?.kind!=='written'||!Number.isInteger(score)||score<0||score>2)return err(res,400,'Оценка должна быть 0–2.');if(lessons[r.lesson].mode==='exam'&&!db.prepare('SELECT finished FROM exams WHERE user_id=? AND lesson=?').get(r.user_id,r.lesson)?.finished)return err(res,409,'Сначала ученик должен завершить экзамен.');db.prepare('UPDATE attempts SET score=?,feedback=? WHERE id=?').run(score,String(b.feedback||'').slice(0,4000),r.id);return send(res,200,{});}
  }
  if(path==='/api/teacher/import'&&u.role==='teacher'&&req.method==='POST'){
   const b=await body(req),n=Number(b.n),p=String(b.p||'').trim(),a=String(b.a||'').trim(),e=String(b.e||'').trim(),ref=String(b.ref||'').trim(),kind=n>19?'written':String(b.kind||'number');
   if(!Number.isInteger(n)||n<1||n>25||!p||p.length>8000||!e||!ref||!['written','number','digits'].includes(kind)||(n<=19&&(kind==='written'||!a||(kind==='number'&&!Number.isFinite(number(a)))||(kind==='digits'&&!/^\d+$/.test(a)))))return err(res,400,'Проверьте тип, условие, ключ, пояснение и номер источника.');
   const id='extra-'+randomBytes(8).toString('hex');db.prepare('INSERT INTO extra VALUES(?,?,?,?,?,?,?,?)').run(id,n,p,a,e,kind,'teacher-import',ref);return send(res,201,{id});
  }
  return err(res,404,'Страница не найдена.');
 }catch(e){console.error(e.message);return err(res,400,'Не удалось выполнить запрос. Проверьте данные.');}
});
server.listen(Number(process.env.PORT||8080),process.env.HOST||'127.0.0.1',()=>console.log('ФИЗМАТ ОГЭ Экспресс: порт '+(process.env.PORT||8080)));
