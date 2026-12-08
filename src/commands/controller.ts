import * as vscode from 'vscode';
import { ExplorerNode, isSplitter, type TreeNode } from '../explorer/node';
import { OrderedExplorerProvider } from '../explorer/provider';
import { OrderConfigurationService } from '../ordering/config';
import { ReorderService } from '../ordering/reorder';
import { AiCopyService } from '../services/aiCopy';
import { FileOperationsService } from '../services/fileOperations';
import { AutoRevealCoordinator, mayRevealTree, type EditorSnapshot } from '../services/revealPolicy';

const MENU_PRESENTATION_ALIASES: Readonly<Record<string, string>> = {
    'orderedExplorer.menuEmoji.openToSide':                    'orderedExplorer.openToSide',
    'orderedExplorer.menuEmoji.newFile':                       'orderedExplorer.newFile',
    'orderedExplorer.menuEmoji.newFolder':                     'orderedExplorer.newFolder',
    'orderedExplorer.menuEmoji.rename':                        'orderedExplorer.rename',
    'orderedExplorer.menuEmoji.delete':                        'orderedExplorer.delete',
    'orderedExplorer.menuEmoji.deletePermanently':             'orderedExplorer.deletePermanently',
    'orderedExplorer.menuEmoji.copy':                          'orderedExplorer.copy',
    'orderedExplorer.menuEmoji.cut':                           'orderedExplorer.cut',
    'orderedExplorer.menuEmoji.paste':                         'orderedExplorer.paste',
    'orderedExplorer.menuEmoji.copyForAI':                     'orderedExplorer.copyForAI',
    'orderedExplorer.menuEmoji.copyProjectStructure':          'orderedExplorer.copyProjectStructure',
    'orderedExplorer.menuEmoji.copyPath':                      'orderedExplorer.copyPath',
    'orderedExplorer.menuEmoji.copyRelativePath':              'orderedExplorer.copyRelativePath',
    'orderedExplorer.menuEmoji.revealInOS':                    'orderedExplorer.revealInOS',
    'orderedExplorer.menuEmoji.openTerminal':                  'orderedExplorer.openTerminal',
    'orderedExplorer.menuEmoji.compareSelected':               'orderedExplorer.compareSelected',
    'orderedExplorer.menuEmoji.moveUp':                        'orderedExplorer.moveUp',
    'orderedExplorer.menuEmoji.moveDown':                      'orderedExplorer.moveDown',
    'orderedExplorer.menuEmoji.moveToTop':                     'orderedExplorer.moveToTop',
    'orderedExplorer.menuEmoji.moveToBottom':                  'orderedExplorer.moveToBottom',
    'orderedExplorer.menuEmoji.placeBefore':                   'orderedExplorer.placeBefore',
    'orderedExplorer.menuEmoji.placeAfter':                    'orderedExplorer.placeAfter',
    'orderedExplorer.menuEmoji.removeCustomPosition':          'orderedExplorer.removeCustomPosition',
    'orderedExplorer.menuEmoji.addSplitterAbove':              'orderedExplorer.addSplitterAbove',
    'orderedExplorer.menuEmoji.addSplitterBelow':              'orderedExplorer.addSplitterBelow',
    'orderedExplorer.menuEmoji.addSplitterInside':             'orderedExplorer.addSplitterInside',
    'orderedExplorer.menuEmoji.renameSplitter':                'orderedExplorer.renameSplitter',
    'orderedExplorer.menuEmoji.removeSplitter':                'orderedExplorer.removeSplitter',
    'orderedExplorer.menuEmoji.toggleSplitterFold':            'orderedExplorer.toggleSplitterFold',
    'orderedExplorer.menuSubmenu.newFile':                     'orderedExplorer.newFile',
    'orderedExplorer.menuSubmenu.newFolder':                   'orderedExplorer.newFolder',
    'orderedExplorer.menuSubmenu.delete':                      'orderedExplorer.delete',
    'orderedExplorer.menuSubmenu.deletePermanently':           'orderedExplorer.deletePermanently',
    'orderedExplorer.menuSubmenu.revealInOS':                  'orderedExplorer.revealInOS',
    'orderedExplorer.menuSubmenu.openTerminal':                'orderedExplorer.openTerminal',
    'orderedExplorer.menuSubmenuEmoji.newFile':                'orderedExplorer.newFile',
    'orderedExplorer.menuSubmenuEmoji.newFolder':              'orderedExplorer.newFolder',
    'orderedExplorer.menuSubmenuEmoji.delete':                 'orderedExplorer.delete',
    'orderedExplorer.menuSubmenuEmoji.deletePermanently':      'orderedExplorer.deletePermanently',
    'orderedExplorer.menuSubmenuEmoji.revealInOS':             'orderedExplorer.revealInOS',
    'orderedExplorer.menuSubmenuEmoji.openTerminal':           'orderedExplorer.openTerminal',
};

export class CommandController implements vscode.Disposable {
    private readonly disposables: vscode.Disposable[] = [];
    private readonly autoReveal: AutoRevealCoordinator<vscode.Tab, vscode.TextEditor>;
    private isCollapsingAll = false;

    public constructor(
        private readonly treeView: vscode.TreeView<TreeNode>,
        private readonly provider: OrderedExplorerProvider,
        private readonly fileOperations: FileOperationsService,
        private readonly reorder: ReorderService,
        private readonly configuration: OrderConfigurationService,
        private readonly aiCopy: AiCopyService,
    ) {
        this.autoReveal = new AutoRevealCoordinator(
            () => this.getEditorSnapshot(),
            (isCurrent) => { void this.revealActiveFile(false, false, isCurrent); },
        );
        this.register('orderedExplorer.refresh', () => this.provider.refresh());
        this.register('orderedExplorer.collapseAll', () => this.collapseAll());
        this.register('orderedExplorer.revealActiveFile', () => {
            this.autoReveal.cancel();
            return this.revealActiveFile(true, true);
        });
        this.register<vscode.Uri>('orderedExplorer.revealInOrderedExplorer', (uri) =>
            this.revealResource(uri));
        this.register('orderedExplorer.toggleExcluded', () => this.toggleExcluded());
        this.register('orderedExplorer.open', (item, selected) =>
            this.fileOperations.open(this.resolveNodes(item, selected)));
        this.register('orderedExplorer.openToSide', (item, selected) =>
            this.fileOperations.open(this.resolveNodes(item, selected), true));
        this.register('orderedExplorer.newFile', (item) => this.fileOperations.createFile(
            this.resolvePrimary(item),
        ));
        this.register('orderedExplorer.newFolder', (item) => this.fileOperations.createFolder(
            this.resolvePrimary(item),
        ));
        this.register('orderedExplorer.rename', (item, selected) =>
            this.renameSelection(item, selected));
        this.register('orderedExplorer.delete', (item, selected) =>
            this.deleteSelection(item, selected, false));
        this.register('orderedExplorer.deletePermanently', (item, selected) =>
            this.deleteSelection(item, selected, true));
        this.register('orderedExplorer.copy', (item, selected) =>
            this.fileOperations.copy(this.resolveNodes(item, selected), false));
        this.register('orderedExplorer.cut', (item, selected) =>
            this.fileOperations.copy(this.resolveNodes(item, selected), true));
        this.register('orderedExplorer.paste', (item) =>
            this.fileOperations.paste(this.resolvePrimary(item)));
        this.register('orderedExplorer.copyForAI', (item, selected) =>
            this.aiCopy.copyToClipboard(this.resolveNodes(item, selected)));
        this.register('orderedExplorer.copyProjectStructure', (item, selected) =>
            this.aiCopy.copyProjectStructure(this.resolveNodes(item, selected)));
        this.register('orderedExplorer.copyPath', (item, selected) =>
            this.fileOperations.copyPath(this.resolveNodes(item, selected), false));
        this.register('orderedExplorer.copyRelativePath', (item, selected) =>
            this.fileOperations.copyPath(this.resolveNodes(item, selected), true));
        this.register('orderedExplorer.revealInOS', (item) =>
            this.fileOperations.revealInOS(this.resolvePrimary(item)));
        this.register('orderedExplorer.openTerminal', (item) =>
            this.fileOperations.openTerminal(this.resolvePrimary(item)));
        this.register('orderedExplorer.compareSelected', (item, selected) =>
            this.fileOperations.compare(this.resolveNodes(item, selected)));
        this.register('orderedExplorer.moveUp', (item, selected) =>
            this.reorderSelection(item, selected, (nodes) => this.reorder.moveUp(nodes)));
        this.register('orderedExplorer.moveDown', (item, selected) =>
            this.reorderSelection(item, selected, (nodes) => this.reorder.moveDown(nodes)));
        this.register('orderedExplorer.moveToTop', (item, selected) =>
            this.reorderSelection(item, selected, (nodes) => this.reorder.moveToTop(nodes)));
        this.register('orderedExplorer.moveToBottom', (item, selected) =>
            this.reorderSelection(item, selected, (nodes) => this.reorder.moveToBottom(nodes)));
        this.register('orderedExplorer.placeBefore', (item, selected) =>
            this.reorderSelection(item, selected, (nodes) => this.reorder.placeBefore(nodes)));
        this.register('orderedExplorer.placeAfter', (item, selected) =>
            this.reorderSelection(item, selected, (nodes) => this.reorder.placeAfter(nodes)));
        this.register('orderedExplorer.removeCustomPosition', (item, selected) =>
            this.reorder.removeCustomPosition(this.resolveNodes(item, selected)));
        this.register('orderedExplorer.addSplitterAbove', (item) => this.addSplitter(item, 'above'));
        this.register('orderedExplorer.addSplitterBelow', (item) => this.addSplitter(item, 'below'));
        this.register('orderedExplorer.addSplitterInside', (item) => this.addSplitter(item, 'inside'));
        this.register('orderedExplorer.renameSplitter', (item, selected) => {
            const nodes = this.resolveTreeNodes(item, selected);
            if (nodes.length === 1 && isSplitter(nodes[0])) return this.reorder.renameSplitter(nodes[0]);
        });
        this.register('orderedExplorer.removeSplitter', (item, selected) => {
            const nodes = this.resolveTreeNodes(item, selected);
            if (nodes.length && nodes.every(isSplitter)) return this.reorder.removeSplitters(nodes);
        });
        this.register('orderedExplorer.moveSectionUp', (item) => this.moveSection(item, 'up'));
        this.register('orderedExplorer.moveSectionDown', (item) => this.moveSection(item, 'down'));
        this.register('orderedExplorer.toggleSplitters', () => this.toggleSplitters());
        this.register('orderedExplorer.toggleSplitterFold', (item) => this.toggleSplitterFold(item));
        this.register('orderedExplorer.openWorkspaceFile', async () => {
            if (vscode.workspace.workspaceFile) {
                await vscode.commands.executeCommand('vscode.open', vscode.workspace.workspaceFile);
            } else {
                void vscode.window.showInformationMessage(
                    'This window does not use a saved .code-workspace file.',
                );
            }
        });

        for (const [alias, target] of Object.entries(MENU_PRESENTATION_ALIASES)) {
            this.registerAlias(alias, target);
        }

        this.disposables.push(
            this.autoReveal,
            vscode.window.onDidChangeActiveTextEditor(() => this.autoReveal.request()),
            vscode.window.tabGroups.onDidChangeTabs(() => this.autoReveal.tabsChanged()),
            vscode.window.tabGroups.onDidChangeTabGroups(() => this.autoReveal.tabsChanged()),
            this.treeView.onDidCollapseElement(({ element }) => {
                this.autoReveal.cancel();
                if (!isSplitter(element) && element.isWorkspaceRoot && !this.isCollapsingAll) {
                    void this.keepRootExpanded(element);
                }
            }),
        );
    }

    public async initialize(): Promise<void> {
        this.autoReveal.request(true);
        const roots = await this.provider.getChildren();
        for (const root of roots) {
            await this.keepRootExpanded(root);
        }
    }

    public async revealActiveFile(
        select: boolean = false,
        allowViewActivation: boolean = false,
        isCurrent: () => boolean = () => true,
    ): Promise<void> {
        if (!isCurrent() || !mayRevealTree(this.treeView.visible, allowViewActivation)) {
            return;
        }

        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            return;
        }
        const folder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
        if (!folder || (!allowViewActivation && !this.configuration.get(folder).autoReveal)) {
            return;
        }
        const node = await this.provider.resolveNode(editor.document.uri);
        if (!node || !isCurrent()
            || vscode.window.activeTextEditor !== editor
            || !mayRevealTree(this.treeView.visible, allowViewActivation)
            || (!allowViewActivation && !this.configuration.get(folder).autoReveal)) {
            return;
        }
        try {
            const stillCurrent = () => isCurrent()
                && vscode.window.activeTextEditor === editor
                && mayRevealTree(this.treeView.visible, allowViewActivation)
                && (allowViewActivation || this.configuration.get(folder).autoReveal);
            if (!await this.provider.prepareReveal(node, stillCurrent) || !stillCurrent()) return;
            await this.treeView.reveal(node, {
                select,
                focus: false,
                expand: true,
            });
        } catch {
            // The resource may have disappeared between editor and tree resolution.
        }
    }

    public dispose(): void {
        this.disposables.splice(0).forEach((disposable) => disposable.dispose());
    }

    private async revealResource(resource?: vscode.Uri): Promise<void> {
        // The editor-tab context menu supplies the clicked resource, even
        // when that editor is not active. Only palette invocation falls back.
        const uri = resource === undefined
            ? vscode.window.activeTextEditor?.document.uri
            : resource;
        if (!(uri instanceof vscode.Uri) || !vscode.workspace.getWorkspaceFolder(uri)) {
            void vscode.window.showWarningMessage('Select a file inside an open workspace to reveal in Ordered Explorer.');
            return;
        }

        this.autoReveal.cancel();
        const node = await this.provider.resolveNode(uri);
        if (!node) {
            void vscode.window.showWarningMessage('The requested resource is not available in Ordered Explorer.');
            return;
        }

        // This is an explicit action, independent of automatic reveal and
        // view visibility. Cancel any reveal queued during node resolution.
        this.autoReveal.cancel();
        try {
            if (!await this.provider.prepareReveal(node)) {
                void vscode.window.showWarningMessage('The requested resource is not available in Ordered Explorer.');
                return;
            }
            await this.treeView.reveal(node, { select: true, focus: true, expand: false });
        } catch {
            void vscode.window.showWarningMessage('Could not reveal the requested resource in Ordered Explorer. It may be excluded or no longer exist.');
        }
    }

    private getEditorSnapshot(): EditorSnapshot<vscode.Tab, vscode.TextEditor> {
        const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
        const activeEditor = vscode.window.activeTextEditor;
        const input = activeTab?.input;
        let tabModelReady = true;

        if (activeEditor && activeTab) {
            const uri = activeEditor.document.uri.toString();
            if (input instanceof vscode.TabInputText) {
                tabModelReady = input.uri.toString() === uri;
            } else if (input instanceof vscode.TabInputTextDiff) {
                tabModelReady = input.original.toString() === uri
                    || input.modified.toString() === uri;
            }
            if (activeEditor.viewColumn !== undefined) {
                tabModelReady = tabModelReady
                    && activeEditor.viewColumn === activeTab.group.viewColumn;
            }
        }

        return {
            activeTab,
            tabs: vscode.window.tabGroups.all.flatMap((group) => group.tabs),
            activeEditor,
            tabModelReady,
        };
    }

    private register<Item = TreeNode>(
        command: string,
        handler: (item?: Item, selected?: readonly TreeNode[]) => unknown,
    ): void {
        this.disposables.push(vscode.commands.registerCommand(
            command,
            async (item?: Item, selected?: readonly TreeNode[]) => {
                try {
                    await handler(item, selected);
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    void vscode.window.showErrorMessage(`${command}: ${message}`);
                }
            },
        ));
    }

    private registerAlias(alias: string, target: string): void {
        this.register(alias, (item, selected) => vscode.commands.executeCommand(
            target,
            item,
            selected,
        ));
    }

    private resolveTreeNodes(
        item?: TreeNode,
        selected?: readonly TreeNode[],
    ): TreeNode[] {
        const selection = selected?.length ? [...selected] : [...this.treeView.selection];
        const resolved = item && !selection.some((node) => node.id === item.id)
            ? [item]
            : (selection.length ? selection : (item ? [item] : []));

        return resolved;
    }

    private resolveNodes(item?: TreeNode, selected?: readonly TreeNode[]): ExplorerNode[] {
        const nodes = this.resolveTreeNodes(item, selected);
        if (nodes.some(isSplitter)) throw new Error('This filesystem operation is not available for splitters or mixed selections.');
        return nodes.filter((node): node is ExplorerNode => !isSplitter(node));
    }

    private resolvePrimary(item?: TreeNode): ExplorerNode | undefined {
        const node = item ?? this.treeView.selection[0];
        if (isSplitter(node)) throw new Error('This filesystem operation is not available for splitters.');
        return node;
    }

    private async renameSelection(item?: TreeNode, selected?: readonly TreeNode[]): Promise<void> {
        const nodes = this.resolveTreeNodes(item, selected);
        if (nodes.some(isSplitter)) {
            if (nodes.length === 1 && isSplitter(nodes[0])) {
                await this.reorder.renameSplitter(nodes[0]);
                return;
            }
            throw new Error('Select exactly one splitter to rename it.');
        }
        await this.fileOperations.rename(this.resolvePrimary(item));
    }

    private async deleteSelection(item: TreeNode | undefined, selected: readonly TreeNode[] | undefined, permanently: boolean): Promise<void> {
        const nodes = this.resolveTreeNodes(item, selected);
        if (nodes.some(isSplitter)) {
            if (!nodes.every(isSplitter)) throw new Error('Select only splitters or only filesystem resources before deleting.');
            await this.reorder.removeSplitters(nodes);
            return;
        }
        await this.fileOperations.delete(this.resolveNodes(item, selected), permanently);
    }

    private async addSplitter(item: TreeNode | undefined, where: 'above' | 'below' | 'inside'): Promise<void> {
        const target = item ?? this.treeView.selection[0];
        const splitter = await this.reorder.addSplitter(target, where);
        if (splitter) await this.focusTreeNode(splitter);
    }

    private async moveSection(item: TreeNode | undefined, direction: 'up' | 'down'): Promise<void> {
        const target = item ?? this.treeView.selection[0];
        if (!isSplitter(target)) return;
        await this.reorder.moveSection(target, direction);
        await this.focusTreeNode(target);
    }

    private async toggleSplitterFold(item?: TreeNode): Promise<void> {
        const target = item ?? this.treeView.selection[0];
        if (!isSplitter(target)) return;
        this.autoReveal.cancel();
        const current = await this.provider.resolveTreeNode(target);
        if (!isSplitter(current)) return;
        this.autoReveal.cancel();
        this.provider.setSplitterExpanded(current, !this.provider.isSplitterExpanded(current));
        // The boundary stays visible and has the same ID in either state.
    }

    private async reorderSelection(
        item: TreeNode | undefined,
        selected: readonly TreeNode[] | undefined,
        move: (nodes: readonly TreeNode[]) => Promise<void>,
    ): Promise<void> {
        const nodes = this.resolveTreeNodes(item, selected);
        await move(nodes);
        if (nodes.length === 1 && nodes[0]) await this.focusTreeNode(nodes[0]);
    }

    private async focusTreeNode(node: TreeNode): Promise<void> {
        if (!this.treeView.visible) return;
        this.autoReveal.cancel();
        try {
            // Unfold a destination range if the selected resource moved into
            // it, so keyboard-driven reordering can continue.
            const current = await this.provider.resolveTreeNode(node);
            if (!current) return;
            if (!isSplitter(current) && !await this.provider.prepareReveal(current)) return;
            await this.treeView.reveal(current, { select: true, focus: true, expand: false });
        } catch { /* The item may have disappeared during refresh. */ }
    }

    private async collapseAll(): Promise<void> {
        this.autoReveal.cancel();
        this.isCollapsingAll = true;
        try {
            await vscode.commands.executeCommand(
                'workbench.actions.treeView.orderedExplorer.files.collapseAll',
            );
        } finally {
            this.isCollapsingAll = false;
        }

        this.provider.collapseAllSplitters();
        const roots = await this.provider.getChildren();
        for (const root of roots) {
            await this.keepRootExpanded(root);
        }
    }

    private async keepRootExpanded(root: ExplorerNode): Promise<void> {
        if (!this.treeView.visible || !root.isWorkspaceRoot) {
            return;
        }

        try {
            await this.treeView.reveal(root, {
                select: false,
                focus: false,
                expand: true,
            });
        } catch {
            // The workspace root may have been removed while the command was running.
        }
    }

    private async toggleExcluded(): Promise<void> {
        const folder = this.treeView.selection[0]?.workspaceFolder
            ?? vscode.workspace.workspaceFolders?.[0];
        if (!folder) {
            return;
        }
        const current = this.configuration.get(folder).showExcludedFiles;
        await vscode.workspace.getConfiguration('orderedExplorer', folder.uri).update(
            'showExcludedFiles',
            !current,
            vscode.ConfigurationTarget.Workspace,
        );
        this.provider.refresh();
    }

    private async toggleSplitters(): Promise<void> {
        const folder = this.treeView.selection[0]?.workspaceFolder
            ?? vscode.workspace.workspaceFolders?.[0];
        if (!folder) return;
        await vscode.workspace.getConfiguration('orderedExplorer', folder.uri).update(
            'splitters.visible',
            !this.configuration.get(folder).showSplitters,
            vscode.ConfigurationTarget.Workspace,
        );
        this.provider.refresh();
    }
}
