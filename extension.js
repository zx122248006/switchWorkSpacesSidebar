const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const STORAGE_KEY  = 'switchWorkSpaces.recentList';
const COLOR_POOL   = ['#3b82f6','#10b981','#f59e0b','#ef4444','#8b5cf6','#ec4899','#06b6d4','#f97316'];

function colorFor(uri) {
  return COLOR_POOL[crypto.createHash('sha256').update(uri).digest()[0] % COLOR_POOL.length];
}
function initialFor(p) {
  try {
    const name = path.basename(p) || '?';
    const [ch] = name;
    return ch ? ch.toUpperCase() : '?';
  } catch { return '?'; }
}

function shortenPath(p) {
  try {
    if (!p) return '';
    const home = os.homedir();
    if (p === home || p.startsWith(home + path.sep)) return '~' + p.slice(home.length);
    return p;
  } catch { return p || ''; }
}
function isGitRepo(p) { try { return fs.existsSync(path.join(p, '.git')); } catch { return false; } }

// ——— URI ↔ 路径 互转 ———
// 把任意输入（URI 字符串或本地 fsPath）归一化为完整 URI 字符串，保留 scheme/authority
function toUriString(s) {
  try {
    if (typeof s !== 'string' || !s) return null;
    if (!/^[a-zA-Z]:[\\/]/.test(s) && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) return vscode.Uri.parse(s).toString();
    return vscode.Uri.file(s).toString();
  } catch { return null; }
}
// 从 URI 字符串取用于显示/比较的本地路径（远程 scheme 返回其 path）
function uriToPath(uriStr) {
  try {
    const u = vscode.Uri.parse(uriStr);
    return u.fsPath || u.path || uriStr;
  } catch { return uriStr || ''; }
}
function isFileUri(uriStr) {
  try { return vscode.Uri.parse(uriStr).scheme === 'file'; } catch { return false; }
}
// 当前窗口对应的完整 URI：多根工作区优先取 workspaceFile
function getCurrentWindowUri() {
  try {
    if (vscode.workspace.workspaceFile) return vscode.workspace.workspaceFile.toString();
    const f = vscode.workspace.workspaceFolders;
    if (f && f.length > 0) return f[0].uri.toString();
  } catch { /* ignore */ }
  return null;
}

// ——— 存储迁移：旧版 string[] / {path,lastOpened}[] → 新版 {uri,lastOpened}[] ———
function migrateList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    let uri = null, lastOpened = Date.now();
    if (typeof item === 'string') {
      uri = toUriString(item);
    } else if (item && typeof item === 'object') {
      if (typeof item.lastOpened === 'number') lastOpened = item.lastOpened;
      if (typeof item.uri === 'string') uri = toUriString(item.uri);
      else if (typeof item.path === 'string') uri = toUriString(item.path);
    }
    if (uri && isFileUri(uri)) {
      const localPath = uriToPath(uri);
      const untitled = /^[/\\]?(untitled:.*)$/.exec(localPath);
      if (untitled) uri = toUriString(untitled[1]);
    }
    if (uri) out.push({ uri, lastOpened });
  }
  return out;
}

// ——— XML 转义（头像文本，避免 & < > 破坏 SVG）———
function xmlEscape(s) {
  return String(s).replace(/[<>&"']/g, ch => ({
    '<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&apos;'
  }[ch]));
}

// ——— 相对时间格式化：刚刚 / X 分钟前 / X 小时前 / 昨天 / X 天前 / YYYY-MM-DD ———
function formatRelativeTime(ts) {
  if (!ts) return '未知';
  try {
    const diff = Date.now() - ts;
    if (diff < 0) return '刚刚';
    const sec = Math.floor(diff / 1000);
    if (sec < 60) return '刚刚';
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min} 分钟前`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr} 小时前`;
    const day = Math.floor(hr / 24);
    if (day === 1) return '昨天';
    if (day < 7) return `${day} 天前`;
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  } catch { return '很久以前'; }
}

// ——— 动态生成彩色项目头像图标 ———
function makeProjectIcon(color, initial, isCurrent) {
  const badge = isCurrent
    ? `<circle cx="26.5" cy="26.5" r="7" fill="#22c55e" stroke="#ffffff" stroke-width="2"/><path d="M23 26.5 l2.5 2.5 l4.5 -5" fill="none" stroke="#ffffff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>`
    : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect x="0.5" y="0.5" width="31" height="31" rx="7.5" ry="7.5" fill="${color}"/><text x="16" y="22.5" text-anchor="middle" font-family="Segoe UI,system-ui,sans-serif" font-weight="700" font-size="19" fill="#fff">${xmlEscape(initial)}</text>${badge}</svg>`;
  return vscode.Uri.parse('data:image/svg+xml;utf8,' + encodeURIComponent(svg));
}

// Read only the structured workspace history from the VS Code database.
function tryImportFromCodeState() {
  const home = os.homedir();
  const dir = process.platform === 'darwin'
    ? path.join(home, 'Library', 'Application Support', 'Code', 'User')
    : process.platform === 'win32' ? path.join(process.env.APPDATA || '', 'Code', 'User')
      : path.join(home, '.config', 'Code', 'User');
  const database = path.join(dir, 'globalStorage', 'state.vscdb');
  if (!fs.existsSync(database)) return [];

  try {
    const sql = "SELECT value FROM ItemTable WHERE key IN ('recently.opened', 'history.recentlyOpenedPathsList') ORDER BY CASE key WHEN 'recently.opened' THEN 0 ELSE 1 END LIMIT 1";
    const raw = execFileSync('sqlite3', ['-readonly', database, sql], {
      encoding: 'utf8', timeout: 1500, windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const history = raw.trim() ? JSON.parse(raw) : {};
    const entries = Array.isArray(history.entries) ? history.entries : [];
    const uris = entries
      .map(entry => toUriString(entry?.folderUri ?? entry?.workspace?.configPath))
      .filter(uri => uri && vscode.Uri.parse(uri).scheme !== 'untitled');
    return [...new Set(uris)];
  } catch (error) {
    console.warn('[switch WorkSpaces Sidebar] 跳过 VS Code 历史导入', error.code || error.name);
    return [];
  }
}

class MainProvider {
  constructor(context) {
    this._onDidChange = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChange.event;
    this.list = [];
    this.directory = path.join(context.globalStorageUri.fsPath, 'recent-v2');
    fs.mkdirSync(this.directory, { recursive: true });
    const baselinePath = path.join(this.directory, 'baseline.json');

    // 改名后 extension id 变化会导致 globalStorage 目录切换：一次性把旧目录的记录搬过来，避免列表丢失。
    if (!fs.existsSync(baselinePath)) {
      const legacyDir = path.join(
        path.dirname(context.globalStorageUri.fsPath),
        'local-dev.trae-project-switcher', 'recent-v2',
      );
      try {
        if (fs.existsSync(legacyDir)) {
          for (const f of fs.readdirSync(legacyDir)) {
            if (f === 'baseline.json' || (f.startsWith('item-') && f.endsWith('.json'))) {
              fs.copyFileSync(path.join(legacyDir, f), path.join(this.directory, f));
            }
          }
        }
      } catch (error) {
        console.warn('[switch WorkSpaces Sidebar] 旧数据迁移失败，将重新导入', error.code || error.name);
      }
    }

    if (!fs.existsSync(baselinePath)) {
      const legacy = context.globalState.get(STORAGE_KEY);
      const baseline = legacy === undefined && !context.globalState.get('switchWorkSpaces.imported', false)
        ? tryImportFromCodeState().map(uri => ({ uri, lastOpened: 0 }))
        : migrateList(legacy);
      this.writeRecord(baselinePath, baseline, true);
    }
    this.baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    this.refresh();
  }

  dispose() { this._onDidChange.dispose(); }

  // A temporary file and atomic publish keep readers from seeing partial JSON.
  writeRecord(target, value, createOnly = false) {
    const temp = path.join(this.directory, crypto.randomUUID() + '.tmp');
    try {
      fs.writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
      if (createOnly) fs.linkSync(temp, target);
      else fs.renameSync(temp, target);
    } catch (error) {
      if (!createOnly || error.code !== 'EEXIST') throw error;
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  refresh(force = true) {
    try {
      const records = new Map(this.baseline.map(entry => [entry.uri, entry]));
      for (const filename of fs.readdirSync(this.directory)) {
        if (!filename.startsWith('item-') || !filename.endsWith('.json')) continue;
        const entry = JSON.parse(fs.readFileSync(path.join(this.directory, filename), 'utf8'));
        if (entry.removed) records.delete(entry.uri);
        else records.set(entry.uri, entry);
      }
      const list = [...records.values()]
        .filter(entry => !isFileUri(entry.uri) || fs.existsSync(uriToPath(entry.uri)))
        .sort((a, b) => b.lastOpened - a.lastOpened);
      const changed = force || JSON.stringify(list) !== JSON.stringify(this.list);
      this.list = list;
      if (changed) this._onDidChange.fire();
    } catch (error) {
      console.error('[switch WorkSpaces Sidebar] 读取工作区历史失败', error);
    }
  }

  update(input, removed) {
    const uri = toUriString(input);
    if (!uri) return;
    try {
      // A separate file per URI prevents simultaneous edits to different entries
      // from overwriting each other. For the same URI, the last publish wins.
      const id = crypto.createHash('sha256').update(uri).digest('hex');
      this.writeRecord(path.join(this.directory, 'item-' + id + '.json'), {
        uri, lastOpened: Date.now(), removed,
      });
      this.refresh();
    } catch (error) {
      console.error('[switch WorkSpaces Sidebar] 保存工作区历史失败', error);
      vscode.window.showErrorMessage('无法保存最近工作区记录');
    }
  }

  add(uri) { this.update(uri, false); }
  remove(uri) { this.update(uri, true); }

  getTreeItem(element) { return element; }

  getChildren(element) {
    if (!element) {
      const actionsGroup = new vscode.TreeItem('快捷操作', vscode.TreeItemCollapsibleState.Collapsed);
      actionsGroup.iconPath = new vscode.ThemeIcon('tools');
      actionsGroup.contextValue = 'group';

      const projectsGroup = new vscode.TreeItem('最近工作区', vscode.TreeItemCollapsibleState.Expanded);
      projectsGroup.iconPath = new vscode.ThemeIcon('list-flat');
      projectsGroup.contextValue = 'group';

      return [actionsGroup, projectsGroup];
    }

    if (element.label === '快捷操作') {
      return [
        { label: '打开文件夹',    cmd: 'switchWorkSpaces.openFolder',    icon: 'folder-opened' },
        { label: '克隆 Git 仓库', cmd: 'switchWorkSpaces.cloneGit',      icon: 'git-clone' },
        { label: '连接远程主机',  cmd: 'switchWorkSpaces.connectRemote', icon: 'server' },
      ].map(d => {
        const item = new vscode.TreeItem(d.label, vscode.TreeItemCollapsibleState.None);
        item.iconPath = new vscode.ThemeIcon(d.icon);
        item.command = { command: d.cmd, title: d.label };
        item.contextValue = 'action';
        return item;
      });
    }

    if (element.label === '最近工作区') {
      return this._buildProjectItems();
    }

    return [];
  }

  _buildProjectItems() {
    const currentUri = getCurrentWindowUri();
    let items = Array.isArray(this.list) ? [...this.list] : [];

    if (items.length === 0) {
      const empty = new vscode.TreeItem('（暂无记录）');
      empty.iconPath = new vscode.ThemeIcon('info');
      empty.tooltip = '打开一个文件夹后会自动出现在这里';
      return [empty];
    }

    // 当前窗口项目移到第一位
    if (currentUri) {
      const idx = items.findIndex(o => o.uri === currentUri);
      if (idx > 0) {
        items = [items[idx], ...items.slice(0, idx), ...items.slice(idx + 1)];
      }
    }

    return items.map(o => {
      const fsPath = uriToPath(o.uri);
      if (typeof fsPath !== 'string' || !fsPath) return null;
      let name = path.basename(fsPath) || fsPath;
      // 多根工作区文件去掉 .code-workspace 后缀，显示更干净
      if (name.toLowerCase().endsWith('.code-workspace')) name = name.slice(0, -'.code-workspace'.length);
      const parentShort = shortenPath(path.dirname(fsPath));
      const color = colorFor(o.uri);
      const initial = initialFor(fsPath);
      const isGit = isFileUri(o.uri) && isGitRepo(fsPath);
      const isCurrent = o.uri === currentUri;
      const timeStr = formatRelativeTime(o.lastOpened);

      const item = new vscode.TreeItem(name, vscode.TreeItemCollapsibleState.None);
      item.description = isCurrent ? `${parentShort}  ✓` : parentShort;
      item.iconPath = makeProjectIcon(color, initial, isCurrent);
      item.contextValue = 'workspace';

      // 每个节点都存 resourceUri，命令解析不再依赖 tooltip（避免路径含换行被截断）
      item.resourceUri = vscode.Uri.parse(o.uri);

      // 直接点击行 → 新窗口打开（当前窗口项目 → 提示已打开）
      item.command = isCurrent
        ? { command: 'switchWorkSpaces.switch', title: '当前窗口已打开', arguments: [o.uri] }
        : { command: 'switchWorkSpaces.switchNewWindow', title: '在新窗口打开', arguments: [o.uri] };

      // tooltip：完整路径 + Git / 当前窗口 / 最后打开时间
      const badges = [];
      if (isGit) badges.push('Git 仓库');
      if (isCurrent) badges.push('当前窗口');
      badges.push(`最后打开：${timeStr}`);
      item.tooltip = `${fsPath}\n${badges.join('  ·  ')}`;

      return item;
    }).filter(Boolean);
  }
}

// ——— 从命令参数解析完整 URI 字符串 ———
function resolveUri(arg) {
  if (typeof arg === 'string') return toUriString(arg);
  if (arg && typeof arg === 'object') {
    if (arg.resourceUri) return arg.resourceUri.toString();
    if (typeof arg.scheme === 'string') return arg.toString();
  }
  return null;
}

// ——— 激活 ———
function activate(context) {
  console.log('[switch WorkSpaces Sidebar] activate');
  const provider = new MainProvider(context);
  context.subscriptions.push(provider);
  const recordCurrent = () => {
    const uri = getCurrentWindowUri();
    if (uri) provider.add(uri);
    else provider.refresh();
  };

  context.subscriptions.push(
    vscode.window.createTreeView('switchWorkSpaces.recent', { treeDataProvider: provider })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('switchWorkSpaces.openFolder', async () => {
      const uris = await vscode.window.showOpenDialog({
        canSelectFiles: false, canSelectFolders: true,
        canSelectMany: false, title: '选择要打开的文件夹'
      });
      if (!uris?.[0]) return;
      if (uris[0].toString() === getCurrentWindowUri()) {
        // Opening the current folder may not reload the extension host.
        recordCurrent();
        return;
      }
      await vscode.commands.executeCommand('vscode.openFolder', uris[0], { forceNewWindow: false, forceReuseWindow: true });
    }),

    vscode.commands.registerCommand('switchWorkSpaces.cloneGit', () => {
      vscode.commands.executeCommand('git.clone');
    }),

    vscode.commands.registerCommand('switchWorkSpaces.connectRemote', async () => {
      const ssh = vscode.extensions.getExtension('ms-vscode-remote.remote-ssh');
      if (ssh) { vscode.commands.executeCommand('remote-ssh.connectToHost'); return; }
      const action = await vscode.window.showQuickPick(
        ['SSH 远程主机 (Remote-SSH)', 'Dev Container', 'WSL'],
        { placeHolder: '选择远程连接方式' }
      );
      if (action === 'SSH 远程主机 (Remote-SSH)') {
        vscode.commands.executeCommand('workbench.extensions.search', 'ms-vscode-remote.remote-ssh');
      } else if (action === 'Dev Container') {
        vscode.commands.executeCommand('devcontainers.openFolder');
      } else if (action === 'WSL') {
        vscode.commands.executeCommand('remote-wsl.connect');
      }
    }),

    vscode.commands.registerCommand('switchWorkSpaces.switch', async (p) => {
      const uriStr = resolveUri(p);
      if (!uriStr) { vscode.window.showErrorMessage('无法解析工作区地址'); return; }
      if (uriStr === getCurrentWindowUri()) {
        recordCurrent();
        vscode.window.showInformationMessage('该工作区已在当前窗口打开');
        return;
      }
      // 传完整 URI，保留远程 scheme/authority 与多根 .code-workspace
      await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.parse(uriStr), { forceNewWindow: false, forceReuseWindow: true });
    }),

    vscode.commands.registerCommand('switchWorkSpaces.switchNewWindow', async (p) => {
      const uriStr = resolveUri(p);
      if (!uriStr) { vscode.window.showErrorMessage('无法解析工作区地址'); return; }
      await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.parse(uriStr), { forceNewWindow: true });
    }),

    vscode.commands.registerCommand('switchWorkSpaces.remove', (p) => {
      const uriStr = resolveUri(p);
      if (uriStr) provider.remove(uriStr);
    }),

    vscode.commands.registerCommand('switchWorkSpaces.reveal', (p) => {
      const uriStr = resolveUri(p);
      if (!uriStr) return;
      try {
        if (isFileUri(uriStr)) vscode.commands.executeCommand('revealFileInOS', vscode.Uri.parse(uriStr));
        else vscode.window.showInformationMessage('远程工作区暂不支持在 Finder 中显示');
      } catch { /* ignore */ }
    }),

    vscode.commands.registerCommand('switchWorkSpaces.refresh', () => { provider.refresh(); })
  );

  recordCurrent();
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(recordCurrent));

  // Windows in the same extension storage profile read the shared files.
  const timer = setInterval(() => provider.refresh(false), 2000);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });

  console.log('[switch WorkSpaces Sidebar] activated');
}

function deactivate() {}

module.exports = { activate, deactivate };
