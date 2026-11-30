'use strict';
const assert = require('assert'), Module = require('module');
const originalLoad = Module._load, commands = new Map(), output = [], progress = [], warnings = [];
let choices = [], cancel, disposed = false, beforeProgress;
const nextChoice = token => { const choice = choices.shift(); return typeof choice === 'function' ? choice(token) : choice; };
class CancellationTokenSource { constructor() { const listeners = []; this.token = { isCancellationRequested: false, onCancellationRequested: run => { listeners.push(run); return { dispose() {} }; } }; this.cancel = () => { if (!this.token.isCancellationRequested) { this.token.isCancellationRequested = true; listeners.forEach(run => run()); } }; } dispose() {} }
const vscode = { CancellationTokenSource, ProgressLocation: { Notification: 15 }, window: {
 createOutputChannel: () => ({ show() {}, appendLine: text => output.push(text), dispose: () => { disposed = true; } }),
 showQuickPick: async (_items, _options, token) => nextChoice(token), showInputBox: async (_options, token) => nextChoice(token),
 showWarningMessage: async text => { warnings.push(text); },
 withProgress: async (_options, run) => {
  const token = { isCancellationRequested: false, onCancellationRequested: callback => { cancel = callback; return { dispose() {} }; } };
  const gate = beforeProgress; beforeProgress = undefined; if (gate) { gate(token); }
  return run({ report: value => progress.push(value.message) }, token);
 }
} };
Module._load = (name, ...rest) => name === 'vscode' ? vscode : originalLoad.call(Module, name, ...rest);
const { UnityTestCommands } = require('../out/mcp/unityTestCommands');
Module._load = originalLoad;
let passed = 0, failed = 0;
async function test(name, run) { try { await run(); passed++; console.log('PASS ' + name); } catch(error) { failed++; console.error('FAIL ' + name + ': ' + error.message); } }
const result = { backend: 'bridge', editorVersion: '6000.3.9f1', mode: 'EditMode', status: 'failed', runId: 'owned-run', tests: [{ status: 'failed', fullName: 'Game.Tests.Fails', durationMs: 4, message: 'Expected true', stackTrace: '<project>/Tests.cs:10' }], summary: { total: 1, passed: 0, failed: 1 }, error: { code: 'tests_failed', message: 'One test failed.', recovery: 'Inspect the failure.' } };
async function main() {
 await test('command palette selections use the shared provider and print backend, exact version and failure details', async () => {
  let request; const ui = new UnityTestCommands({ registerCommand: (name, run) => commands.set(name, run) }, { execute: async (name,args,context) => { request={name,args}; context.reportProgress(0,0,'CLI tests are running; counts unavailable.'); context.reportProgress(1,2,'Bridge test progress'); return result; } }, () => undefined);
  try {
   choices = ['EditMode','bridge','namespace','Game.Tests']; await commands.get('unity-cursor-toolkit.tests.run')();
   assert.deepStrictEqual(request,{name:'run_tests',args:{mode:'EditMode',backend:'bridge',filter:{namespace:'Game.Tests'}}});
   assert.deepStrictEqual(progress, ['CLI tests are running; counts unavailable.', 'Bridge test progress (1/2)']);
   assert(output.some(line=>line.includes('bridge | Unity 6000.3.9f1'))); assert(output.includes('Expected true')); assert(output.includes('<project>/Tests.cs:10')); assert(output.some(line=>line.startsWith('tests_failed:')));
   choices = [undefined]; request = undefined; await commands.get('unity-cursor-toolkit.tests.list')(); assert.strictEqual(request,undefined);
  } finally { ui.dispose(); }
 });
 await test('read-only PlayMode refusal appears as the typed policy error without transport', async () => {
  const {UnityTestMcpTools}=require('../out/mcp/unityTestTools');let calls=0;
  const tools=new UnityTestMcpTools({request:async()=>{calls++;return null;},send(){}},()=>process.cwd(),undefined,true);
  const ui=new UnityTestCommands({registerCommand:(name,run)=>commands.set(name,run)},tools,()=>undefined);
  try { await commands.get('unity-cursor-toolkit.tests.run')({mode:'PlayMode',backend:'auto',filter:{}});assert.equal(calls,0);assert(output.some(line=>line.startsWith('policy_refused:'))); }
  finally {ui.dispose();}
 });
 await test('command cancellation and module shutdown abort only owned requests and wait for completion', async () => {
  let aborted=0, started; const ui = new UnityTestCommands({registerCommand:(name,run)=>commands.set(name,run)}, {execute:async(_name,_args,context)=>new Promise(resolve=>{started();context.signal.addEventListener('abort',()=>{aborted++;resolve({...result,status:'cancelled'});},{once:true});})},()=>undefined);
  const executionStarted=()=>new Promise(resolve=>{started=resolve;});
  try {
   let running=executionStarted(); const first=commands.get('unity-cursor-toolkit.tests.run')({mode:'EditMode',backend:'bridge',filter:{}}); await running; cancel(); await first; assert.equal(aborted,1);
   running=executionStarted(); const second=commands.get('unity-cursor-toolkit.tests.list')({mode:'PlayMode',backend:'bridge',filter:{}}); await running; await ui.stop(); await second; assert.equal(aborted,2);
  } finally { ui.dispose(); }
  assert.equal(disposed,true);
 });
 await test('module shutdown cancels open test prompts and refuses new commands', async () => {
  for (const answer of [undefined, 'EditMode']) {
   let executed = 0;
   let selectionToken;
   const ui = new UnityTestCommands({ registerCommand: (name, run) => commands.set(name, run) }, {
    execute: async () => { executed++; return result; }
   }, () => undefined);
   choices = [token => new Promise(resolve => {
    selectionToken = token;
    token.onCancellationRequested(() => resolve(answer));
   })];
   try {
    const selection = commands.get('unity-cursor-toolkit.tests.list')({ backend: 'bridge', filter: {} });
    const stopping = ui.stop();
    await commands.get('unity-cursor-toolkit.tests.run')({ mode: 'EditMode', backend: 'bridge', filter: {} });
    await stopping;
    await selection;
    assert.equal(selectionToken.isCancellationRequested, true);
    assert.equal(executed, 0);
    assert.deepStrictEqual(choices, []);
   } finally { ui.dispose(); }
  }
 });
 await test('progress callback skips the backend after notification cancellation or module shutdown', async () => {
  let executed = 0, stopping;
  const ui = new UnityTestCommands({ registerCommand: (name, run) => commands.set(name, run) }, { execute: async () => { executed++; return result; } }, () => undefined);
  const args = { mode: 'EditMode', backend: 'bridge', filter: {} };
  try {
   beforeProgress = token => { token.isCancellationRequested = true; };
   await commands.get('unity-cursor-toolkit.tests.run')(args);
   assert.equal(executed, 0);
   beforeProgress = () => { stopping = ui.stop(); };
   await commands.get('unity-cursor-toolkit.tests.list')(args);
   await stopping;
   assert.equal(executed, 0);
  } finally { ui.dispose(); }
 });
 await test('interactive selection pins the linked project and refuses a relink before execution', async () => {
  const requests = []; let linked = 'G:/Projects/Before';
  const ui = new UnityTestCommands({ registerCommand: (name, run) => commands.set(name, run) }, { execute: async (name, args) => { requests.push({ name, args }); return result; } }, () => linked);
  try {
   choices = ['EditMode', 'bridge', 'All tests']; await commands.get('unity-cursor-toolkit.tests.list')();
   choices = ['EditMode', 'bridge', () => { linked = 'G:/Projects/After'; return 'All tests'; }]; await commands.get('unity-cursor-toolkit.tests.run')();
   choices = [() => { linked = 'G:/Projects/Other'; return 'EditMode'; }]; await commands.get('unity-cursor-toolkit.tests.run')({ projectPath: 'G:/Projects/Supplied', backend: 'bridge', filter: {} });
   linked = undefined; choices = [() => { linked = 'G:/Projects/New'; return 'EditMode'; }]; await commands.get('unity-cursor-toolkit.tests.list')({ backend: 'bridge', filter: {} });
   choices = [() => { linked = 'G:/Projects/Changed'; return 'EditMode'; }]; await commands.get('unity-cursor-toolkit.tests.run')({ projectPath: null, backend: 'bridge', filter: {} });
   assert.deepStrictEqual(requests, [
    { name: 'list_tests', args: { mode: 'EditMode', backend: 'bridge', projectPath: 'G:/Projects/Before' } },
    { name: 'run_tests', args: { projectPath: 'G:/Projects/Supplied', backend: 'bridge', filter: {}, mode: 'EditMode' } }
   ]);
   assert.deepStrictEqual(warnings, Array(3).fill('Linked Unity project changed. Run the test command again.'));
  } finally { ui.dispose(); }
 });
 console.log(`\n${passed} passed, ${failed} failed, ${passed+failed} total`);if(failed)process.exitCode=1;
}
main().catch(error=>{console.error(error);process.exitCode=1});
