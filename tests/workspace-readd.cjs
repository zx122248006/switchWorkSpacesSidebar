'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { fileURLToPath, pathToFileURL } = require('node:url');
const src = fs.readFileSync(path.join(__dirname, '../extension.js'), 'utf8');
function uri(value) {
  const parsed = new URL(value);
  return { toString: () => parsed.href, scheme: parsed.protocol.slice(0, -1), get fsPath() { return parsed.protocol === 'file:' ? fileURLToPath(parsed) : parsed.pathname; } };
}
function fixture(t, current = true) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'workspace-readd-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const a=path.join(dir,'First'), b=path.join(dir,'Second');
  fs.mkdirSync(a); fs.mkdirSync(b);
  const ua=uri(pathToFileURL(a)), ub=uri(pathToFileURL(b));
  const commands=new Map(), external=[], notices=[];
  let selected=ua, provider, change;
  const disposable={dispose(){}};
  const vscode={
    Uri:{parse:uri,file:(p)=>uri(pathToFileURL(p))},
    workspace:{workspaceFolders:current?[{uri:ua}]:[],onDidChangeWorkspaceFolders(cb){change=cb;return disposable;}},
    EventEmitter: class {fire(){} dispose(){}},
    TreeItem:class {constructor(label){this.label=label;}},
    TreeItemCollapsibleState:{Collapsed:1,Expanded:2,None:0},
    ThemeIcon:class {},
    window:{
      createTreeView(_,x){provider=x.treeDataProvider;return disposable;},
      async showOpenDialog(){return selected?[selected]:undefined;},
      showInformationMessage(msg){notices.push(msg);},
      showErrorMessage(msg){assert.fail(msg);}
    },
    commands:{
      registerCommand(key,cb){assert.equal(commands.has(key),false);commands.set(key,cb);return disposable;},
      async executeCommand(...args){external.push(args);}
    },
    extensions:{getExtension(){}}
  };
  const mod={exports:{}};
  vm.runInNewContext(src,{module:mod,require:(id)=>id==='vscode'?vscode:require(id),setInterval:()=>1,clearInterval(){},console:{log(){},warn(){},error(){}}});
  const subscriptions=[];
  mod.exports.activate({subscriptions,globalStorageUri:{fsPath:path.join(dir,'storage')},globalState:{get(){return [];}}});
  t.after(()=>subscriptions.reverse().forEach(x=>x.dispose()));
  return {
    call:(key,...args)=>commands.get('switchWorkSpaces.'+key)(...args),
    list:()=>Array.from(provider.list,x=>x.uri),
    empty:()=>provider.getChildren({label:'最近工作区'})[0],
    choose:(item)=>{selected=item;},
    switchTo:(item)=>{vscode.workspace.workspaceFolders=[{uri:item}];change();},
    ua,ub,external,notices
  };
}
test('an empty list keeps its previous non-interactive placeholder',t=>{
  const f=fixture(t);
  f.call('remove',f.ua.toString());
  assert.deepEqual(f.list(),[]);
  assert.equal(f.empty().label,'（暂无记录）');
  assert.equal(f.empty().command,undefined);
});
test('choosing the current folder re-adds it without a VS Code workspace-change event',async t=>{
  const f=fixture(t);
  f.call('remove',f.ua.toString());
  await f.call('openFolder');
  assert.deepEqual(f.list(),[f.ua.toString()]);
  assert.deepEqual(f.external,[]);
});
test('cancel does not re-add current; another folder is recorded only after it opens',async t=>{
  const f=fixture(t);
  f.call('remove',f.ua.toString());
  f.choose(null);
  await f.call('openFolder');
  assert.deepEqual(f.list(),[]);
  f.choose(f.ub);
  await f.call('openFolder');
  assert.equal(f.external[0][0],'vscode.openFolder');
  assert.deepEqual(f.list(),[]);
  f.switchTo(f.ub);
  assert.deepEqual(f.list(),[f.ub.toString()]);
});
test('a window without a project does not offer an empty-list add action',t=>{
  const f=fixture(t,false);
  assert.equal(f.empty().command,undefined);
  assert.equal(f.empty().label,'（暂无记录）');
  assert.deepEqual(f.list(),[]);
});
