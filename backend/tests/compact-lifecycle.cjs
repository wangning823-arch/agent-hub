const ts = require('typescript');
const fs = require('fs');
const assert = require('node:assert/strict');
require.extensions['.ts'] = (m, file) => m._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true }
}).outputText, file);
const summaries = require('../summary-service.ts');
const SessionManager = require('../sessions.ts').default;

async function check(agentType, entry, fail) {
  let resolveSummary, rejectSummary;
  summaries.summarizeSession = () => new Promise((resolve, reject) => {
    resolveSummary = resolve; rejectSummary = reject;
  });
  const nativeKey = agentType === 'mimo' ? 'mimoSessionId' : 'opencodeSessionId';
  const session = { id: 'test', agentType, workdir: '/tmp', isWorking: false,
    conversationId: 'original', agent: { [nativeKey]: 'original',
      send: async () => { throw new Error('compact must be awaited by the manager'); } },
    messages: Array.from({ length: 6 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `message ${i}` })) };
  const manager = Object.create(SessionManager.prototype);
  manager.sessions = new Map([[session.id, session]]);
  manager.saveSession = () => {};
  manager._processUploadRefs = async message => message;
  const events = [];
  manager.broadcast = (_id, msg) => events.push(msg.content);
  const pending = entry === 'rest' ? manager._handleCompact(session) : manager.sendMessage(session.id, '/compact');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(session.isWorking, true);
  assert.equal(session.isCompacting, true);
  assert.equal(events.includes('task_done'), false);
  assert.equal(session.agent[nativeKey], 'original');
  await assert.rejects(manager.sendMessage(session.id, 'new message'), /正在执行任务/);
  const duplicate = await manager._handleCompact(session);
  assert.equal(duplicate.success, false);
  if (fail) rejectSummary(new Error('summary failed'));
  else resolveSummary({ summary: 'preserved decisions' });
  await pending;
  assert.equal(session.isWorking, false);
  assert.equal(session.isCompacting, false);
  assert.equal(events.filter(e => e === 'task_started').length, 1);
  assert.equal(events.filter(e => e === 'task_done').length, 1);
  if (fail) {
    assert.equal(session.agent[nativeKey], 'original');
    assert.equal(session.conversationId, 'original');
    assert.equal(session.agent.pendingHistory, undefined);
  } else {
    assert.equal(session.agent[nativeKey], null);
    assert.equal(session.conversationId, null);
    assert.match(session.agent.pendingHistory, /preserved decisions/);
  }
}
(async () => {
  for (const agent of ['mimo', 'opencode']) {
    for (const entry of ['rest', 'message']) {
      for (const fail of [false, true]) await check(agent, entry, fail);
    }
  }
  console.log('PASS: Mimo/OpenCode compact locks both entry points until success/failure; blocks concurrent sends/compact; preserves context on failure');
})().catch(error => { console.error(error); process.exitCode = 1; });
