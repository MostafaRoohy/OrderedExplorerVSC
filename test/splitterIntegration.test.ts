import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { CommandController } from '../src/commands/controller';
import { OrderedExplorerProvider } from '../src/explorer/provider';
import { OrderedExplorerDragAndDropController } from '../src/explorer/dragDrop';
import { ExplorerNode, SplitterNode, isSplitter, orderToken, type TreeNode } from '../src/explorer/node';
import { OrderConfigurationService } from '../src/ordering/config';
import { ReorderService } from '../src/ordering/reorder';
import { parseSplitter, splitterToken } from '../src/ordering/splitter';
import { ExclusionService } from '../src/services/exclusions';
import { AiCopyService } from '../src/services/aiCopy';
import type { FileOperationsService } from '../src/services/fileOperations';

const host = vi.hoisted(() => {
    class Uri {
        constructor(public readonly path: string, public readonly scheme = 'file', public readonly authority = '') {}
        get fsPath() { return this.path; }
        toString() { return `${this.scheme}://${this.authority}${this.path}`; }
        with(change: { path: string }) { return new Uri(change.path, this.scheme, this.authority); }
        static joinPath(uri: Uri, ...parts: string[]) { return uri.with({ path: `${uri.path.replace(/\/$/u, '')}/${parts.join('/')}` }); }
        static parse(value: string) {
            const match = /^(.*?):\/\/([^/]*)(\/.*)$/u.exec(value);
            if (!match) throw new Error('Invalid URI');
            return new Uri(match[3]!, match[1]!, match[2]!);
        }
    }
    class TreeItem {
        label?: string;
        resourceUri?: Uri;
        constructor(value: string | Uri, public collapsibleState: number) {
            if (typeof value === 'string') this.label = value;
            else this.resourceUri = value;
        }
    }
    class DataTransferItem {
        constructor(public readonly value: string) {}
        async asString() { return this.value; }
        asFile() { return undefined; }
    }
    const settings = new Map<string, unknown>();
    const dirs = new Map<string, Array<[string, number]>>();
    const folders = [{ uri: new Uri('/workspace'), name: 'Workspace', index: 0 }];
    const disposable = () => ({ dispose: vi.fn() });
    const commands = new Map<string, (...args: unknown[]) => Promise<void>>();
    const fs = {
        readDirectory: vi.fn(async (uri: Uri) => {
            const entries = dirs.get(uri.path);
            if (!entries) throw new Error('Missing directory');
            return entries;
        }),
        stat: vi.fn(async (uri: Uri) => {
            if (dirs.has(uri.path)) return { type: 2, mtime: 1, size: 0, ctime: 1 };
            const parent = uri.path.slice(0, uri.path.lastIndexOf('/'));
            const name = uri.path.slice(uri.path.lastIndexOf('/') + 1);
            const entry = dirs.get(parent)?.find(([candidate]) => candidate === name);
            if (!entry) throw new Error('Missing resource');
            return { type: entry[1], mtime: 1, size: 1, ctime: 1 };
        }),
        readFile: vi.fn(), writeFile: vi.fn(), delete: vi.fn(), rename: vi.fn(), copy: vi.fn(), createDirectory: vi.fn(),
    };
    const workspace = {
        workspaceFolders: folders,
        getWorkspaceFolder: (uri: Uri) => folders.find((folder) => uri.path === folder.uri.path || uri.path.startsWith(folder.uri.path + '/')),
        getConfiguration: (section: string) => ({
            get: (key: string, fallback: unknown) => settings.get(`${section}.${key}`) ?? fallback,
            inspect: () => undefined,
            update: vi.fn(async (key: string, value: unknown) => { settings.set(`${section}.${key}`, value); }),
        }),
        fs,
    };
    const window = {
        activeTextEditor: undefined,
        tabGroups: { activeTabGroup: { activeTab: undefined }, all: [], onDidChangeTabs: disposable, onDidChangeTabGroups: disposable },
        onDidChangeActiveTextEditor: disposable,
        showInputBox: vi.fn<() => Promise<string | undefined>>(),
        showWarningMessage: vi.fn(), showInformationMessage: vi.fn(), showErrorMessage: vi.fn(),
        withProgress: vi.fn(async (_options: unknown, task: (progress: unknown, token: unknown) => Promise<void>) => task({}, { isCancellationRequested: false })),
    };
    const clipboard = { writeText: vi.fn(async (_value: string) => {}) };
    const registerCommand = (id: string, callback: (...args: unknown[]) => Promise<void>) => { commands.set(id, callback); return disposable(); };
    return { Uri, TreeItem, DataTransferItem, settings, dirs, folders, fs, workspace, window, clipboard, commands, registerCommand, disposable };
});

vi.mock('vscode', () => ({
    Uri: host.Uri, TreeItem: host.TreeItem, DataTransferItem: host.DataTransferItem,
    ThemeIcon: class { constructor(public readonly id: string) {} },
    EventEmitter: class { event = vi.fn(); fire = vi.fn(); dispose = vi.fn(); },
    FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ConfigurationTarget: { Workspace: 2 }, ProgressLocation: { Notification: 15 },
    workspace: host.workspace, window: host.window, env: { clipboard: host.clipboard },
    commands: { registerCommand: host.registerCommand, executeCommand: vi.fn() },
}));

const marker = (id: string, name = '') => splitterToken({ id, name });
const s1 = marker('s1');
const s2 = marker('s2', 'Group A---');
const mime = 'application/vnd.code.tree.orderedexplorer.files';
const cancellation = { isCancellationRequested: false } as vscode.CancellationToken;
const toUri = (path: string) => new host.Uri(path) as unknown as vscode.Uri;

let provider: OrderedExplorerProvider;
let configuration: OrderConfigurationService;
let reorder: ReorderService;
let root: ExplorerNode;
let domain: ExplorerNode;
let controller: CommandController | undefined;
let state: Map<string, unknown>;
const fileOps = {
    open: vi.fn(), createFile: vi.fn(), createFolder: vi.fn(), rename: vi.fn(), delete: vi.fn(),
    copy: vi.fn(), paste: vi.fn(), copyPath: vi.fn(), revealInOS: vi.fn(), openTerminal: vi.fn(), compare: vi.fn(),
    moveToDirectory: vi.fn<(...args: unknown[]) => Promise<vscode.Uri[]>>(),
};

async function getDomain(): Promise<ExplorerNode> {
    return (await provider.resolveNode(toUri('/workspace/domain')))!;
}
function currentOrder(): string[] { return configuration.getOrder(domain.workspaceFolder, 'domain'); }
function setOrder(order: string[]): void {
    host.settings.set('orderedExplorer.directoryOrder', { domain: order });
    provider.refresh();
}
async function rows(): Promise<TreeNode[]> { return provider.getOrderRows(await getDomain()); }
async function boundary(id = 's1'): Promise<SplitterNode> {
    return (await rows()).find((node): node is SplitterNode => isSplitter(node) && node.spec.id === id)!;
}
async function resource(name: string): Promise<ExplorerNode> {
    return (await provider.resolveNode(toUri(`/workspace/domain/${name}`)))!;
}
function noFilesystemWrites(): void {
    for (const fn of [host.fs.writeFile, host.fs.rename, host.fs.delete, host.fs.copy, host.fs.createDirectory]) expect(fn).not.toHaveBeenCalled();
}

beforeEach(async () => {
    vi.clearAllMocks();
    host.commands.clear(); host.settings.clear(); host.dirs.clear();
    host.folders.splice(1);
    host.dirs.set('/workspace', [['domain', 2], ['other', 2]]);
    host.dirs.set('/workspace/domain', [['a.py', 1], ['b.py', 1], ['c.py', 1], ['hidden.py', 1], ['sub', 2], ['literal%2F.py', 1]]);
    host.dirs.set('/workspace/domain/sub', [['nested.py', 1]]);
    host.dirs.set('/workspace/other', [['foreign.py', 1]]);
    host.settings.set('files.exclude', { '**/hidden.py': true });
    host.settings.set('orderedExplorer.directoryOrder', { domain: ['a.py', s1, 'b.py', 'sub', '*', s2, 'c.py'] });
    state = new Map();
    const workspaceState = { keys: () => [...state.keys()], get: (key: string, fallback: unknown) => state.get(key) ?? fallback, update: async (key: string, value: unknown) => { state.set(key, value); } } as unknown as vscode.Memento;
    configuration = new OrderConfigurationService();
    provider = new OrderedExplorerProvider(configuration, new ExclusionService(), workspaceState);
    reorder = new ReorderService(provider, configuration);
    root = (await provider.getChildren())[0]!;
    domain = await getDomain();
    fileOps.moveToDirectory.mockResolvedValue([]);
});

afterEach(() => { controller?.dispose(); controller = undefined; provider.dispose(); });

describe('flat sibling folding and persistence', () => {
    it('renders every boundary as a leaf sibling without changing any resource parent or URI', async () => {
        const children = await provider.getChildren(domain);
        expect(children.map(orderToken)).toEqual(['a.py', s1, 'b.py', 'sub', 'literal%2F.py', s2, 'c.py']);
        const first = children[1] as SplitterNode;
        expect(await provider.getChildren(first)).toEqual([]);
        for (const child of children) {
            expect(await provider.getParent(child)).toBe(domain);
            expect(child.parent).toBe(domain);
        }
        const folder = children[3] as ExplorerNode;
        expect((await provider.getChildren(folder)).map(orderToken)).toEqual(['nested.py']);
        const item = provider.getTreeItem(first);
        expect(item.resourceUri).toBeUndefined();
        expect(item.command).toEqual({ command: 'orderedExplorer.toggleSplitterFold', title: 'Toggle Splitter Fold', arguments: [first] });
        expect(item.label).toBe('\u00a0');
        expect(item.description).toBeUndefined();
        expect(item.collapsibleState).toBe(vscode.TreeItemCollapsibleState.None);
        expect(item.iconPath).toBeUndefined();
        const named = provider.getTreeItem(children[5]!);
        expect(named.label).toBe('ᵍʳᵒᵘᵖ ᵃ───');
        expect(named.description).toBeUndefined();
        expect(named.resourceUri).toBeUndefined();
        expect(named.iconPath).toBeUndefined();
    });
    it('folds only the consecutive sibling range and always keeps boundaries visible', async () => {
        const first = await boundary(); const second = await boundary('s2');
        const original = currentOrder();
        provider.setSplitterExpanded(first, false);
        expect((await provider.getChildren(domain)).map(orderToken)).toEqual(['a.py', s1, s2, 'c.py']);
        expect(provider.getTreeItem(first).iconPath).toBeUndefined();
        expect(await provider.getParent(await resource('b.py'))).toBe(domain);
        provider.setSplitterExpanded(second, false);
        expect((await provider.getChildren(domain)).map(orderToken)).toEqual(['a.py', s1, s2]);
        provider.setSplitterExpanded(first, true);
        expect((await provider.getChildren(domain)).map(orderToken)).toEqual(['a.py', s1, 'b.py', 'sub', 'literal%2F.py', s2]);
        expect(currentOrder()).toEqual(original);
        noFilesystemWrites();
    });
    it('can hide the indicator without changing fold functionality or label', async () => {
        host.settings.set('orderedExplorer.splitters.showIndicator', false);
        const first = await boundary();
        provider.setSplitterExpanded(first, false);
        const item = provider.getTreeItem(first);
        expect(item.iconPath).toBeUndefined();
        expect(item.label).toBe('\u00a0');
        expect(item.command?.command).toBe('orderedExplorer.toggleSplitterFold');
        expect(item.tooltip).toContain('collapsed');
    });
    it('can opt back into the original chevrons in both fold states', async () => {
        host.settings.set('orderedExplorer.splitters.showIndicator', true);
        const first = await boundary();
        expect(provider.getTreeItem(first).iconPath).toMatchObject({ id: 'chevron-down' });
        provider.setSplitterExpanded(first, false);
        expect(provider.getTreeItem(first).iconPath).toMatchObject({ id: 'chevron-right' });
    });
    it('renders compact text and optional counts without changing the splitter name or identity', async () => {
        const second = await boundary('s2');
        host.settings.set('orderedExplorer.splitters.showItemCount', true);
        host.settings.set('orderedExplorer.splitters.renderingMethod', 'method2');
        host.settings.set('orderedExplorer.splitters.method2FontSize', 'small');
        const compact = provider.getTreeItem(second);
        expect(compact.label).toBe('ɢʀᴏᴜᴘ ᴀ───');
        expect(compact.description).toBe('1');
        expect(compact.id).toBe(second.id);
        expect(compact.accessibilityInformation?.label).toContain(second.name);
        host.settings.set('orderedExplorer.splitters.method2FontSize', 'normal');
        const regular = provider.getTreeItem(second);
        expect(regular.label).toBe('Group A───');
        expect(regular.description).toBe('1');
        expect(regular.id).toBe(compact.id);
        expect(second.name).toBe('Group A---');
    });
    it('switches rendering methods and preserves identity, accessibility and metadata-only drag behavior', async () => {
        const second = await boundary('s2');
        const initial = provider.getTreeItem(second);
        host.settings.set('orderedExplorer.splitters.renderingMethod', 'method1');
        host.settings.set('orderedExplorer.splitters.method2FontSize', 'tiny');
        const item = provider.getTreeItem(second);
        expect(item.label).toBe('\u200b');
        expect(item.description).toBe('Group A───');
        expect(item.resourceUri).toBeUndefined();
        expect(item.iconPath).toBeUndefined();
        expect(item.id).toBe(initial.id);
        expect(item.accessibilityInformation).toEqual(initial.accessibilityInformation);
        const blank = provider.getTreeItem(await boundary());
        expect(blank.label).toBe('\u200b');
        expect(blank.description).toBeUndefined();
        host.settings.set('orderedExplorer.splitters.showItemCount', true);
        expect(provider.getTreeItem(second).description).toBe('Group A─── · 1');
        expect(provider.getTreeItem(await boundary()).description).toBe('3');
        host.settings.set('orderedExplorer.splitters.allowDragAndDrop', true);
        const drag = new OrderedExplorerDragAndDropController(provider, fileOps as unknown as FileOperationsService, reorder, configuration);
        const data = new Map() as unknown as vscode.DataTransfer;
        drag.handleDrag([second], data);
        expect(data.get('text/uri-list')).toBeUndefined();
        expect(JSON.parse(await data.get(mime)!.asString())[0]).toMatchObject({ kind: 'splitter', id: 's2' });
        noFilesystemWrites();
    });
    it('applies the tiny glyph preset only in method 2 and falls back safely for invalid settings', async () => {
        const second = await boundary('s2');
        host.settings.set('orderedExplorer.splitters.method2FontSize', 'tiny');
        const tiny = provider.getTreeItem(second);
        expect(tiny.label).toBe('ᵍʳᵒᵘᵖ ᵃ───');
        expect(tiny.resourceUri).toBeUndefined();
        expect(tiny.iconPath).toBeUndefined();
        expect(tiny.description).toBeUndefined();
        host.settings.set('orderedExplorer.splitters.renderingMethod', 'unsupported');
        host.settings.set('orderedExplorer.splitters.method2FontSize', 5);
        expect(provider.getTreeItem(second).label).toBe('ᵍʳᵒᵘᵖ ᵃ───');
        expect(provider.getTreeItem(second).id).toBe(tiny.id);
        expect(second.name).toBe('Group A---');
    });
    it('uses tiny digits and letters by default without changing the saved splitter name', async () => {
        const numbered = marker('numbered', '1d 2026');
        setOrder([numbered, 'a.py', '*']);
        const node = await boundary('numbered');
        expect(configuration.get(node.workspaceFolder).splitterMethod2FontSize).toBe('tiny');
        const item = provider.getTreeItem(node);
        expect(item.label).toBe('¹ᵈ ²⁰²⁶');
        expect(item.accessibilityInformation?.label).toContain('1d 2026');
        expect(item.resourceUri).toBeUndefined();
        expect(item.iconPath).toBeUndefined();
        expect(node.name).toBe('1d 2026');
        expect(currentOrder()).toContain(numbered);
        host.settings.set('orderedExplorer.splitters.renderingMethod', 'method1');
        expect(provider.getTreeItem(node).description).toBe('1d 2026');
        noFilesystemWrites();
    });
    it('handles consecutive and empty boundaries without hiding the next boundary', async () => {
        const third = marker('s3');
        setOrder([s1, s2, 'a.py', '*', third]);
        const current = await getDomain();
        provider.setSplitterExpanded(await boundary(), false);
        expect((await provider.getChildren(current)).map(orderToken)).toEqual([s1, s2, 'a.py', 'sub', 'b.py', 'c.py', 'literal%2F.py', third]);
        provider.setSplitterExpanded(await boundary('s2'), false);
        expect((await provider.getChildren(current)).map(orderToken)).toEqual([s1, s2, third]);
    });
    it('keeps real children available independently of visual groups and collapse', async () => {
        const first = await boundary();
        provider.setSplitterExpanded(first, false);
        expect((await provider.getDirectoryChildren(domain)).map((node) => node.name)).toEqual(['a.py', 'b.py', 'sub', 'literal%2F.py', 'c.py']);
        expect((await provider.getEditableOrder(domain))).toContain('hidden.py');
        expect((await provider.getEditableOrder(domain))).toContain('*');
        const ai = new AiCopyService(provider);
        await ai.copyProjectStructure([domain]);
        const output = host.clipboard.writeText.mock.calls[0]![0];
        expect(output).toContain('nested.py'); expect(output).not.toContain('Group A');
        expect(output).not.toContain('hidden.py'); expect(host.fs.readFile).not.toHaveBeenCalled();
    });
    it('persists independent expansion state without modifying workspace ordering', async () => {
        const first = await boundary();
        provider.setSplitterExpanded(first, false);
        expect(provider.isSplitterExpanded(first)).toBe(false);
        expect(provider.isSplitterExpanded(await boundary('s2'))).toBe(true);
        provider.refresh();
        expect(provider.isSplitterExpanded(await boundary())).toBe(false);
        expect(state.get('orderedExplorer.collapsedSplitters')).toEqual([first.id]);
        expect(currentOrder()).toEqual(['a.py', s1, 'b.py', 'sub', '*', s2, 'c.py']);
        provider.setSplitterExpanded(await boundary(), true);
        expect(state.get('orderedExplorer.collapsedSplitters')).toEqual([]);
    });
    it('keeps stable resource identity during cached reads and targeted refresh', async () => {
        const first = await boundary();
        const member = (await provider.getChildren(domain))[2]!;
        await provider.getEditableOrder(domain);
        await provider.getDirectoryChildren(domain);
        expect(await resource('b.py')).toBe(member);
        provider.refresh(domain);
        expect((await provider.getChildren(domain))[2]).toBe(member);
        expect(await provider.getParent(member)).toBe(domain);
    });
    it('recomputes folded ranges without reparenting after external configuration edits', async () => {
        const before = await resource('b.py');
        expect(await provider.getParent(before)).toBe(domain);
        provider.setSplitterExpanded(await boundary(), false);
        expect((await provider.getChildren(domain)).map(orderToken)).not.toContain('b.py');
        setOrder(['a.py', 'b.py', s1, 'sub', '*', s2, 'c.py']);
        const after = await resource('b.py');
        expect(await provider.getParent(after)).toBe(after.parent);
        expect((await provider.getChildren(await getDomain())).map(orderToken)).toContain('b.py');
    });
    it('can temporarily bypass folding without losing splitter metadata', async () => {
        const first = await boundary();
        provider.setSplitterExpanded(first, false);
        const before = currentOrder();
        host.settings.set('orderedExplorer.splitters.visible', false);
        provider.refresh();
        const current = await getDomain();
        expect((await provider.getChildren(current)).map(orderToken)).toEqual(['a.py', 'b.py', 'sub', 'literal%2F.py', 'c.py']);
        expect(await provider.getParent(await resource('b.py'))).toBe(current);
        expect(await provider.resolveTreeNode(first)).toBeUndefined();
        expect(currentOrder()).toEqual(before);
        host.settings.set('orderedExplorer.splitters.visible', true);
        provider.refresh();
        expect(provider.isSplitterExpanded(await boundary())).toBe(false);
    });
    it('shows optional direct resource counts without changing the label', async () => {
        host.settings.set('orderedExplorer.splitters.showItemCount', true);
        const first = await boundary();
        expect(provider.getTreeItem(first).description).toBe('3');
        expect(provider.getTreeItem(first).label).toBe('\u00a0');
    });
    it('unfolds only the ancestor ranges necessary to reveal a nested resource', async () => {
        const inner = marker('inner', 'Inner');
        host.settings.set('orderedExplorer.directoryOrder', { domain: currentOrder(), 'domain/sub': [inner, '*'] });
        provider.refresh();
        const sub = await resource('sub');
        const nestedBoundary = (await provider.getChildren(sub))[0] as SplitterNode;
        const first = await boundary();
        const second = await boundary('s2');
        provider.setSplitterExpanded(first, false);
        provider.setSplitterExpanded(second, false);
        provider.setSplitterExpanded(nestedBoundary, false);
        const nested = (await provider.resolveNode(toUri('/workspace/domain/sub/nested.py')))!;
        expect(await provider.prepareReveal(nested)).toBe(true);
        expect(provider.isSplitterExpanded(first)).toBe(true);
        expect(provider.isSplitterExpanded(nestedBoundary)).toBe(true);
        expect(provider.isSplitterExpanded(second)).toBe(false);
        expect((await provider.getChildren(sub)).map(orderToken)).toEqual([inner, 'nested.py']);
        expect(await provider.getParent(nested)).toBe(sub);
        noFilesystemWrites();
    });
    it('leaves folded ranges unchanged for excluded or cancelled reveals', async () => {
        const first = await boundary();
        provider.setSplitterExpanded(first, false);
        expect(await provider.prepareReveal(await resource('hidden.py'))).toBe(false);
        expect(await provider.prepareReveal(await resource('b.py'), () => false)).toBe(false);
        expect(provider.isSplitterExpanded(first)).toBe(false);
        expect(state.get('orderedExplorer.collapsedSplitters')).toEqual([first.id]);
    });
    it('does not unfold anything while splitter display is disabled', async () => {
        const first = await boundary();
        provider.setSplitterExpanded(first, false);
        host.settings.set('orderedExplorer.splitters.visible', false);
        expect(await provider.prepareReveal(await resource('b.py'))).toBe(true);
        expect(provider.isSplitterExpanded(first)).toBe(false);
    });
    it('restores persisted fold state in a new provider instance', async () => {
        const first = await boundary();
        provider.setSplitterExpanded(first, false);
        const restored = new OrderedExplorerProvider(configuration, new ExclusionService(), {
            get: (key: string, fallback: unknown) => state.get(key) ?? fallback,
        } as unknown as vscode.Memento);
        try {
            const parent = (await restored.resolveNode(domain.uri))!;
            expect((await restored.getChildren(parent)).map(orderToken)).toEqual(['a.py', s1, s2, 'c.py']);
        } finally { restored.dispose(); }
    });
    it('collapses configured ranges including those in unvisited directories when opted in', async () => {
        const inner = marker('inner');
        host.settings.set('orderedExplorer.splitters.collapseOnCollapseAll', true);
        host.settings.set('orderedExplorer.directoryOrder', { domain: currentOrder(), 'domain/sub': [inner, '*'] });
        provider.refresh();
        provider.collapseAllSplitters();
        const parent = await getDomain();
        expect((await provider.getChildren(parent)).map(orderToken)).toEqual(['a.py', s1, s2]);
        const sub = await resource('sub');
        expect((await provider.getChildren(sub)).map(orderToken)).toEqual([inner]);
        expect(currentOrder()).toEqual(['a.py', s1, 'b.py', 'sub', '*', s2, 'c.py']);
        noFilesystemWrites();
    });
    it('does not fold hidden splitters even when collapse-all folding is enabled', async () => {
        host.settings.set('orderedExplorer.splitters.collapseOnCollapseAll', true);
        host.settings.set('orderedExplorer.splitters.visible', false);
        provider.collapseAllSplitters();
        expect(state.get('orderedExplorer.collapsedSplitters')).toBeUndefined();
        host.settings.set('orderedExplorer.splitters.visible', true);
        expect(provider.isSplitterExpanded(await boundary())).toBe(true);
        expect(provider.isSplitterExpanded(await boundary('s2'))).toBe(true);
    });
    it('moves a folded boundary one logical position at a time', async () => {
        const first = await boundary();
        provider.setSplitterExpanded(first, false);
        await reorder.moveDown([first]);
        expect(currentOrder().slice(0, 3)).toEqual(['a.py', 'b.py', s1]);
        expect((await provider.getChildren(await getDomain())).map(orderToken)).toEqual(['a.py', 'b.py', s1, s2, 'c.py']);
        expect(provider.isSplitterExpanded(await boundary())).toBe(false);
        noFilesystemWrites();
    });
    it('optionally exports annotations rather than fabricated filesystem paths', async () => {
        host.settings.set('orderedExplorer.splitters.includeInClipboard', true);
        provider.setSplitterExpanded(await boundary(), false);
        await new AiCopyService(provider).copyProjectStructure([domain]);
        const output = host.clipboard.writeText.mock.calls[0]![0];
        expect(output).toContain('[Splitter]');
        expect(output).toContain('[Splitter: Group A---]');
        expect(output).toContain('nested.py');
        expect(output).not.toContain('hidden.py');
        expect(host.fs.readFile).not.toHaveBeenCalled();
    });
});

describe('metadata mutations and ordering', () => {
    it('adds multiple blank splitters, renames without changing identity, and removes only metadata', async () => {
        host.window.showInputBox.mockResolvedValue('');
        const first = (await reorder.addSplitter(await resource('b.py'), 'above'))!;
        const second = (await reorder.addSplitter(await resource('c.py'), 'below'))!;
        expect(first.spec.id).not.toBe(second.spec.id);
        expect(currentOrder()).toContain(first.token); expect(currentOrder()).toContain(second.token);
        host.window.showInputBox.mockResolvedValue('Renamed---');
        await reorder.renameSplitter(first);
        const renamed = (await boundary(first.spec.id));
        expect(renamed.id).toBe(first.id); expect(renamed.name).toBe('Renamed---');
        await reorder.removeSplitters([renamed, second]);
        expect(currentOrder().some((token) => parseSplitter(token)?.id === first.spec.id)).toBe(false);
        expect(currentOrder()).toContain('b.py'); expect(currentOrder()).toContain('hidden.py');
        noFilesystemWrites();
    });
    it('distinguishes cancel from an accepted empty name', async () => {
        const before = currentOrder();
        host.window.showInputBox.mockResolvedValue(undefined);
        expect(await reorder.addSplitter(domain, 'inside')).toBeUndefined();
        expect(currentOrder()).toEqual(before);
    });
    it('adds inside the chosen directory without adding a filesystem resource', async () => {
        host.window.showInputBox.mockResolvedValue('---');
        const first = (await reorder.addSplitter(domain, 'inside'))!;
        expect(currentOrder()[0]).toBe(first.token);
        noFilesystemWrites();
    });
    it('moves a boundary up and down and moves a file across it', async () => {
        await reorder.moveUp([await boundary()]);
        expect(currentOrder().slice(0, 2)).toEqual([s1, 'a.py']);
        await reorder.moveDown([await boundary()]);
        expect(currentOrder().slice(0, 2)).toEqual(['a.py', s1]);
        await reorder.moveDown([await resource('a.py')]);
        expect(currentOrder().slice(0, 2)).toEqual([s1, 'a.py']);
        expect(currentOrder()).toContain('hidden.py');
        expect(currentOrder().indexOf('*')).toBeLessThan(currentOrder().indexOf(s2));
        noFilesystemWrites();
    });
    it('moves entire sections without changing their membership or wildcard', async () => {
        await reorder.moveSection(await boundary(), 'down');
        expect(currentOrder().slice(0, 4)).toEqual(['a.py', s2, 'c.py', s1]);
        expect(currentOrder().at(-1)).toBe('*');
        await reorder.moveSection(await boundary(), 'up');
        expect(currentOrder().slice(0, 3)).toEqual(['a.py', s1, 'b.py']);
        expect(currentOrder().indexOf('*')).toBeLessThan(currentOrder().indexOf(s2));
    });
    it('serializes repeated moves rather than overwriting a previous mutation', async () => {
        const first = await boundary();
        await Promise.all([reorder.moveDown([first]), reorder.moveDown([first])]);
        expect(currentOrder().slice(0, 4)).toEqual(['a.py', 'b.py', 'sub', s1]);
        noFilesystemWrites();
    });
    it('does not write ordering metadata when filesystem enumeration fails', async () => {
        const before = currentOrder();
        host.dirs.delete('/workspace/domain');
        host.window.showInputBox.mockResolvedValue('---');
        await expect(reorder.addSplitter(domain, 'inside')).rejects.toThrow('Missing directory');
        expect(currentOrder()).toEqual(before);
    });
    it('retains splitter tokens during physical rename, delete, and folder-prefix updates', async () => {
        const folder = root.workspaceFolder;
        await configuration.renameEntry(folder, 'domain', 'b.py', 'renamed.py', 'domain/b.py', 'domain/renamed.py', false);
        await configuration.deleteEntry(folder, 'domain', 'renamed.py', 'domain/renamed.py', false);
        expect(currentOrder()).toEqual(['a.py', s1, 'sub', '*', s2, 'c.py']);
        await configuration.renameEntry(folder, '', 'domain', 'renamed', 'domain', 'renamed', true);
        expect(configuration.getOrder(folder, 'renamed')).toEqual(['a.py', s1, 'sub', '*', s2, 'c.py']);
        expect(configuration.getOrder(folder, 'domain')).toEqual(['*']);
    });
    it('transfers nested splitter metadata across workspace roots', async () => {
        const second = { uri: new host.Uri('/other-root'), name: 'Other', index: 1 };
        host.folders.push(second);
        host.settings.set('orderedExplorer.roots', { Workspace: { order: ['domain', '*'], directoryOrder: { domain: [s1, '*'], 'domain/sub': [s2, '*'] } }, Other: { order: ['*'] } });
        const source = root.workspaceFolder;
        const destination = second as unknown as vscode.WorkspaceFolder;
        await configuration.moveAcrossRoots(source, destination, '', '', 'domain', 'domain', 'domain', true);
        expect(configuration.getOrder(source, 'domain')).toEqual(['*']);
        expect(configuration.getOrder(destination, 'domain')).toEqual([s1, '*']);
        expect(configuration.getOrder(destination, 'domain/sub')).toEqual([s2, '*']);
        expect(configuration.getOrder(destination, '')).toEqual(['domain', '*']);
    });
    it('synchronizes tracked native Explorer renames and deletions', async () => {
        await configuration.syncNativeRename(toUri('/workspace/domain/b.py'), toUri('/workspace/domain/renamed.py'));
        expect(currentOrder()).toContain('renamed.py');
        expect(currentOrder()).not.toContain('b.py');
        await configuration.syncNativeDelete(toUri('/workspace/domain/renamed.py'));
        expect(currentOrder()).not.toContain('renamed.py');
        await configuration.syncNativeRename(toUri('/workspace/domain'), toUri('/workspace/moved'));
        expect(configuration.getOrder(root.workspaceFolder, 'moved')).toContain(s1);
        expect(configuration.getOrder(root.workspaceFolder, 'domain')).toEqual(['*']);
    });
});

describe('filesystem command and drag isolation', () => {
    function makeController(selection: TreeNode[]) {
        const tree = {
            visible: true, selection, reveal: vi.fn(async () => {}),
            onDidCollapseElement: host.disposable, onDidExpandElement: host.disposable,
        };
        controller = new CommandController(tree as unknown as vscode.TreeView<TreeNode>, provider, fileOps as unknown as FileOperationsService, reorder, configuration, new AiCopyService(provider));
        return (id: string, ...args: unknown[]) => host.commands.get(`orderedExplorer.${id}`)!(...args);
    }
    it('preserves expanded and folded splitter states when the Collapse All command runs by default', async () => {
        const first = await boundary();
        const second = await boundary('s2');
        provider.setSplitterExpanded(first, false);
        const before = currentOrder();
        const invoke = makeController([]);
        await invoke('collapseAll');
        expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
            'workbench.actions.treeView.orderedExplorer.files.collapseAll',
        );
        expect(provider.isSplitterExpanded(first)).toBe(false);
        expect(provider.isSplitterExpanded(second)).toBe(true);
        expect(state.get('orderedExplorer.collapsedSplitters')).toEqual([first.id]);
        expect(currentOrder()).toEqual(before);
        noFilesystemWrites();
    });
    it('folds splitters through the Collapse All command only when opted in', async () => {
        host.settings.set('orderedExplorer.splitters.collapseOnCollapseAll', true);
        const first = await boundary();
        const second = await boundary('s2');
        const invoke = makeController([]);
        await invoke('collapseAll');
        expect(provider.isSplitterExpanded(first)).toBe(false);
        expect(provider.isSplitterExpanded(second)).toBe(false);
        expect(state.get('orderedExplorer.collapsedSplitters')).toEqual([first.id, second.id]);
        noFilesystemWrites();
    });
    it('activates the clicked splitter rather than a different selected row', async () => {
        const first = await boundary();
        const second = await boundary('s2');
        const invoke = makeController([second]);
        await invoke('toggleSplitterFold', first);
        expect(provider.isSplitterExpanded(first)).toBe(false);
        expect(provider.isSplitterExpanded(second)).toBe(true);
        await invoke('toggleSplitterFold', first);
        expect(provider.isSplitterExpanded(first)).toBe(true);
        noFilesystemWrites();
    });
    it('reveals folded resources using the explicit tab action', async () => {
        const first = await boundary();
        provider.setSplitterExpanded(first, false);
        const invoke = makeController([first]);
        await invoke('revealInOrderedExplorer', toUri('/workspace/domain/b.py'));
        expect(provider.isSplitterExpanded(first)).toBe(true);
        expect(host.window.showWarningMessage).not.toHaveBeenCalled();
        noFilesystemWrites();
    });
    it('routes F2 and Delete on splitters to metadata operations only', async () => {
        const first = await boundary();
        const invoke = makeController([first]);
        host.window.showInputBox.mockResolvedValue('Named');
        await invoke('rename');
        expect((await boundary()).name).toBe('Named');
        await invoke('deletePermanently');
        expect(currentOrder().some((token) => parseSplitter(token)?.id === 's1')).toBe(false);
        expect(fileOps.rename).not.toHaveBeenCalled(); expect(fileOps.delete).not.toHaveBeenCalled();
        noFilesystemWrites();
    });
    it('blocks mixed-selection deletion and filesystem commands on a splitter', async () => {
        const first = await boundary();
        const file = await resource('a.py');
        const invoke = makeController([first, file]);
        await invoke('delete'); await invoke('copy'); await invoke('paste', first); await invoke('newFile', first); await invoke('copyPath', first);
        expect(fileOps.delete).not.toHaveBeenCalled(); expect(fileOps.copy).not.toHaveBeenCalled();
        expect(fileOps.paste).not.toHaveBeenCalled(); expect(fileOps.createFile).not.toHaveBeenCalled(); expect(fileOps.copyPath).not.toHaveBeenCalled();
        expect(currentOrder()).toContain(s1); expect(host.window.showErrorMessage).toHaveBeenCalledTimes(5);
        noFilesystemWrites();
    });
    it('retains normal file commands for a real resource', async () => {
        const file = await resource('a.py'); const invoke = makeController([file]);
        await invoke('rename'); await invoke('delete'); await invoke('copy');
        expect(fileOps.rename).toHaveBeenCalledWith(file);
        expect(fileOps.delete).toHaveBeenCalledWith([file], false);
        expect(fileOps.copy).toHaveBeenCalledWith([file], false);
    });
    it('drags a splitter using only internal metadata and refuses cross-directory moves', async () => {
        host.settings.set('orderedExplorer.splitters.allowDragAndDrop', true);
        const drag = new OrderedExplorerDragAndDropController(provider, fileOps as unknown as FileOperationsService, reorder, configuration);
        const data = new Map() as unknown as vscode.DataTransfer;
        drag.handleDrag([await boundary()], data);
        expect(data.get('text/uri-list')).toBeUndefined();
        expect(JSON.parse(await data.get(mime)!.asString())[0]).toMatchObject({ kind: 'splitter', id: 's1' });
        await drag.handleDrop((await provider.resolveNode(toUri('/workspace/other')))!, data, cancellation);
        expect(fileOps.moveToDirectory).not.toHaveBeenCalled(); expect(currentOrder()).toContain(s1);
        await drag.handleDrop(await resource('a.py'), data, cancellation);
        expect(currentOrder()[0]).toBe(s1); noFilesystemWrites();
    });
    it('blocks splitter and mixed-selection drag moves by default, without falling back to file imports', async () => {
        const drag = new OrderedExplorerDragAndDropController(provider, fileOps as unknown as FileOperationsService, reorder, configuration);
        const first = await boundary();
        const second = await boundary('s2');
        const file = await resource('b.py');
        const target = await resource('a.py');
        const before = currentOrder();
        expect(configuration.get(first.workspaceFolder).allowSplitterDragAndDrop).toBe(false);
        for (const selection of [[first], [first, second], [file, first]]) {
            const data = new Map() as unknown as vscode.DataTransfer;
            data.set('text/uri-list', new vscode.DataTransferItem(file.uri.toString()));
            drag.handleDrag(selection, data);
            expect(await data.get('text/uri-list')!.asString()).toBe('');
            expect(JSON.parse(await data.get(mime)!.asString())).toEqual([]);
            // Even a host-supplied URI list must not bypass the block.
            data.set('text/uri-list', new vscode.DataTransferItem(file.uri.toString()));
            await drag.handleDrop(target, data, cancellation);
            expect(currentOrder()).toEqual(before);
        }
        expect(fileOps.moveToDirectory).not.toHaveBeenCalled();
        expect(state.get('orderedExplorer.collapsedSplitters')).toBeUndefined();
        noFilesystemWrites();
    });
    it('rejects splitter payloads created before the setting was disabled', async () => {
        const drag = new OrderedExplorerDragAndDropController(provider, fileOps as unknown as FileOperationsService, reorder, configuration);
        const first = await boundary();
        const file = await resource('b.py');
        const target = await resource('a.py');
        const before = currentOrder();
        host.settings.set('orderedExplorer.splitters.allowDragAndDrop', true);
        const data = new Map() as unknown as vscode.DataTransfer;
        drag.handleDrag([file, first], data);
        expect(JSON.parse(await data.get(mime)!.asString())).toHaveLength(2);
        host.settings.set('orderedExplorer.splitters.allowDragAndDrop', false);
        await drag.handleDrop(target, data, cancellation);
        expect(currentOrder()).toEqual(before);
        expect(fileOps.moveToDirectory).not.toHaveBeenCalled();
        noFilesystemWrites();
    });
    it('allows opted-in mixed sibling drags and keeps keyboard reordering available when disabled', async () => {
        const drag = new OrderedExplorerDragAndDropController(provider, fileOps as unknown as FileOperationsService, reorder, configuration);
        const first = await boundary();
        const file = await resource('b.py');
        const target = await resource('a.py');
        host.settings.set('orderedExplorer.splitters.allowDragAndDrop', true);
        const data = new Map() as unknown as vscode.DataTransfer;
        drag.handleDrag([first, file], data);
        await drag.handleDrop(target, data, cancellation);
        expect(currentOrder().slice(0, 3)).toEqual([s1, 'b.py', 'a.py']);
        host.settings.set('orderedExplorer.splitters.allowDragAndDrop', false);
        await reorder.moveDown([await boundary()]);
        expect(currentOrder().slice(0, 3)).toEqual(['b.py', s1, 'a.py']);
        noFilesystemWrites();
    });
    it('drops a file onto a sibling splitter as a purely logical move', async () => {
        const drag = new OrderedExplorerDragAndDropController(provider, fileOps as unknown as FileOperationsService, reorder, configuration);
        const data = new Map() as unknown as vscode.DataTransfer;
        drag.handleDrag([await resource('a.py')], data);
        expect(data.get('text/uri-list')).toBeDefined();
        await drag.handleDrop(await boundary('s2'), data, cancellation);
        expect(currentOrder().slice(-3)).toEqual([s2, 'a.py', 'c.py']);
        expect(fileOps.moveToDirectory).not.toHaveBeenCalled(); noFilesystemWrites();
    });
    it('does not reorder an existing destination file when a physical move is skipped', async () => {
        const drag = new OrderedExplorerDragAndDropController(provider, fileOps as unknown as FileOperationsService, reorder, configuration);
        host.dirs.set('/workspace/other', [['b.py', 1]]);
        const foreign = (await provider.resolveNode(toUri('/workspace/other/b.py')))!;
        const data = new Map() as unknown as vscode.DataTransfer;
        drag.handleDrag([foreign], data);
        const before = currentOrder();
        await drag.handleDrop(await boundary('s2'), data, cancellation);
        expect(fileOps.moveToDirectory).toHaveBeenCalledOnce();
        expect(currentOrder()).toEqual(before);
    });
});
