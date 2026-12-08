import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { CommandController } from '../src/commands/controller';
import type { ExplorerNode } from '../src/explorer/node';
import type { OrderedExplorerProvider } from '../src/explorer/provider';
import type { OrderConfigurationService } from '../src/ordering/config';
import type { ReorderService } from '../src/ordering/reorder';
import type { AiCopyService } from '../src/services/aiCopy';
import type { FileOperationsService } from '../src/services/fileOperations';
import { AUTO_REVEAL_SETTLE_MS } from '../src/services/revealPolicy';

const host = vi.hoisted(() => {
    class Uri {
        constructor(public readonly path: string, public readonly scheme = 'file') {}
        toString() { return `${this.scheme}:${this.path}`; }
    }
    const activeEditor = { document: { uri: new Uri('/workspace/active.ts') } };
    const commands = new Map<string, (...args: unknown[]) => Promise<void>>();
    const disposable = () => ({ dispose: vi.fn() });
    const window = {
        activeTextEditor: activeEditor,
        tabGroups: {
            activeTabGroup: { activeTab: undefined },
            all: [],
            onDidChangeTabs: vi.fn(disposable),
            onDidChangeTabGroups: vi.fn(disposable),
        },
        onDidChangeActiveTextEditor: vi.fn((_listener: () => void) => disposable()),
        showWarningMessage: vi.fn(),
        showErrorMessage: vi.fn(),
    };
    const workspace = {
        getWorkspaceFolder: vi.fn((uri: Uri) => uri.path.startsWith('/workspace/') ? {} : undefined),
    };
    return {
        Uri, window, workspace, commands, activeEditor,
        registerCommand: vi.fn((id: string, callback: (...args: unknown[]) => Promise<void>) => {
            commands.set(id, callback);
            return disposable();
        }),
        executeCommand: vi.fn(),
    };
});

vi.mock('vscode', () => ({
    Uri: host.Uri,
    window: host.window,
    workspace: host.workspace,
    commands: { registerCommand: host.registerCommand, executeCommand: host.executeCommand },
}));

describe('editor tab reveal command', () => {
    const id = 'orderedExplorer.revealInOrderedExplorer';
    const clicked = new host.Uri('/workspace/nested/clicked.ts');
    const node = { id: 'clicked-node' };
    const resolveNode = vi.fn<(uri: vscode.Uri) => Promise<unknown>>();
    const prepareReveal = vi.fn<() => Promise<boolean>>();
    const reveal = vi.fn<(node: unknown, options: unknown) => Promise<void>>();
    const configuration = { get: vi.fn(() => ({ autoReveal: false })) };
    const tree = { visible: false, reveal, onDidCollapseElement: () => ({ dispose() {} }), onDidExpandElement: () => ({ dispose() {} }) };
    let controller: CommandController;

    beforeEach(() => {
        vi.clearAllMocks();
        host.commands.clear();
        host.window.activeTextEditor = host.activeEditor;
        tree.visible = false;
        configuration.get.mockReturnValue({ autoReveal: false });
        resolveNode.mockResolvedValue(node);
        prepareReveal.mockResolvedValue(true);
        reveal.mockResolvedValue(undefined);
        controller = new CommandController(
            tree as unknown as vscode.TreeView<ExplorerNode>,
            { resolveNode, prepareReveal } as unknown as OrderedExplorerProvider,
            {} as FileOperationsService,
            {} as ReorderService,
            configuration as unknown as OrderConfigurationService,
            {} as AiCopyService,
        );
    });

    afterEach(() => {
        controller.dispose();
        vi.useRealTimers();
    });

    function invoke(...args: unknown[]): Promise<void> {
        return host.commands.get(id)!(...args);
    }

    it('reveals the clicked inactive tab even when the tree is hidden and auto-reveal is disabled', async () => {
        await invoke(clicked);
        expect(resolveNode).toHaveBeenCalledExactlyOnceWith(clicked);
        expect(reveal).toHaveBeenCalledExactlyOnceWith(node, { select: true, focus: true, expand: false });
        expect(configuration.get).not.toHaveBeenCalled();
        expect(host.executeCommand).not.toHaveBeenCalled();
    });

    it('preserves remote resource URIs without converting them to local paths', async () => {
        const remote = new host.Uri('/workspace/remote.ts', 'vscode-remote');
        await invoke(remote);
        expect(resolveNode).toHaveBeenCalledExactlyOnceWith(remote);
    });

    it('uses the active editor for invocation without an explicit resource', async () => {
        await invoke();
        expect(resolveNode).toHaveBeenCalledExactlyOnceWith(host.activeEditor.document.uri);
    });

    it('does not silently reveal the active editor for invalid explicit arguments', async () => {
        await invoke({ path: '/workspace/other.ts' });
        expect(resolveNode).not.toHaveBeenCalled();
        expect(host.window.showWarningMessage).toHaveBeenCalledOnce();
    });

    it('rejects resources outside the workspace without opening another Explorer', async () => {
        await invoke(new host.Uri('/elsewhere/file.ts'));
        expect(resolveNode).not.toHaveBeenCalled();
        expect(reveal).not.toHaveBeenCalled();
        expect(host.window.showWarningMessage).toHaveBeenCalledOnce();
    });

    it('warns when the provider cannot resolve a requested resource', async () => {
        resolveNode.mockResolvedValueOnce(undefined);
        await invoke(clicked);
        expect(reveal).not.toHaveBeenCalled();
        expect(host.window.showWarningMessage).toHaveBeenCalledOnce();
    });

    it('warns when a resource cannot be shown in the tree', async () => {
        reveal.mockRejectedValueOnce(new Error('Resource excluded'));
        await invoke(clicked);
        expect(host.window.showWarningMessage).toHaveBeenCalledOnce();
    });

    it('cancels a pending automatic reveal when explicitly revealing a tab', async () => {
        vi.useFakeTimers();
        tree.visible = true;
        configuration.get.mockReturnValue({ autoReveal: true });
        host.window.activeTextEditor = { document: { uri: new host.Uri('/workspace/new-active.ts') } };
        host.window.onDidChangeActiveTextEditor.mock.calls[0]![0]();
        await invoke(clicked);
        vi.advanceTimersByTime(AUTO_REVEAL_SETTLE_MS);
        expect(resolveNode).toHaveBeenCalledExactlyOnceWith(clicked);
        expect(reveal).toHaveBeenCalledOnce();
    });
});
