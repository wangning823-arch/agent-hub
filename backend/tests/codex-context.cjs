const ts = require('typescript');
const fs = require('fs');
require.extensions['.ts'] = (m, file) => m._compile(ts.transpileModule(fs.readFileSync(file,'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText, file);
const {readCodexContext, compactCodexThread} = require('../agents/codex-context.ts');
const assert = require('node:assert/strict');
(async()=>{
 const home = fs.mkdtempSync('/tmp/codex-context-test-');
 const dir = home+'/sessions/2027/01/02';fs.mkdirSync(dir,{recursive:true});
 fs.writeFileSync(dir+'/rollout-test-id.jsonl', [
 {type:'event_msg',payload:{type:'token_count',info:{last_token_usage:{total_tokens:100},model_context_window:1000}}},
 {type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{total_tokens:999999},last_token_usage:{total_tokens:240},model_context_window:1000}}}
 ].map(JSON.stringify).join('\n')+'\n{partial');
 assert.deepEqual(await readCodexContext(home,'test-id'),{usedTokens:240,totalTokens:1000,percentage:24});
 assert.equal(await readCodexContext(home,'missing'),null);
 assert.equal(await readCodexContext(home,'../../other'),null);
 const cp = require('child_process');
 const { PassThrough } = require('stream');
 const { EventEmitter } = require('events');
 const originalSpawn = cp.spawn;
 const methods = [];
 cp.spawn = (_bin, _args, options) => {
   const proc = new EventEmitter();
   proc.stdin = new PassThrough(); proc.stdout = new PassThrough(); proc.stderr = new PassThrough();
   proc.kill = () => { process.nextTick(() => proc.emit('close', 0)); };
   const send = msg => proc.stdout.write(JSON.stringify(msg) + '\n');
   require('readline').createInterface({ input: proc.stdin }).on('line', line => {
     const msg = JSON.parse(line);
     methods.push(msg.method);
     if (msg.id === 1 || msg.id === 2) process.nextTick(() => send({ id: msg.id, result: {} }));
     if (msg.id === 3) process.nextTick(() => {
       send({ id: 3, result: {} });
       send({method:'thread/tokenUsage/updated',params:{threadId:'test-id',tokenUsage:{last:{totalTokens:50},modelContextWindow:1000}}});
       send({method:'turn/completed',params:{threadId:'test-id',turn:{status:options.env.FAIL?'failed':'completed',error:{message:'failure'}}}});
     });
   });
   return proc;
 };
 const mock = 'mock-codex';
 let usage;
 await compactCodexThread(mock,'test-id',home,process.env,()=>{},u=>usage=u);
 assert.equal(usage.percentage,5);
 assert.deepEqual(methods, ['initialize', 'initialized', 'thread/resume', 'thread/compact/start']);
 await assert.rejects(compactCodexThread(mock,'test-id',home,{...process.env,FAIL:'1'},()=>{},()=>{}),/failure/);
 cp.spawn = originalSpawn;
 fs.rmSync(home,{recursive:true});
 console.log('PASS: latest context usage, missing/invalid threads, partial lines, native compact success and failure');
})().catch(e=>{console.error(e);process.exitCode=1});
