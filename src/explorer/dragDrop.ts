import * as vscode from 'vscode';
import { ReorderService } from '../ordering/reorder';
import { OrderConfigurationService } from '../ordering/config';
import { FileOperationsService } from '../services/fileOperations';
import { ExplorerNode, isSplitter, type TreeNode } from './node';
import { OrderedExplorerProvider } from './provider';

const TREE_MIME = 'application/vnd.code.tree.orderedexplorer.files';

type DragEntry = { kind: 'resource'; uri: string } | { kind: 'splitter'; parentUri: string; id: string };

export class OrderedExplorerDragAndDropController
implements vscode.TreeDragAndDropController<TreeNode> {
    public readonly dropMimeTypes = [TREE_MIME, 'text/uri-list', 'files'];
    public readonly dragMimeTypes = [TREE_MIME, 'text/uri-list'];

    public constructor(
        private readonly provider: OrderedExplorerProvider,
        private readonly fileOperations: FileOperationsService,
        private readonly reorder: ReorderService,
        private readonly configuration: OrderConfigurationService,
    ) {}

    private allowsDrag(source: readonly TreeNode[]): boolean {
        return source.every((node) => !isSplitter(node)
            || this.configuration.get(node.workspaceFolder).allowSplitterDragAndDrop);
    }

    public handleDrag(source: readonly TreeNode[], dataTransfer: vscode.DataTransfer): void {
        if (!this.allowsDrag(source)) {
            // Reject the whole selection rather than silently moving only
            // its files. An empty internal payload also prevents our drop
            // handler from falling back to an external URI/file import.
            dataTransfer.set(TREE_MIME, new vscode.DataTransferItem('[]'));
            // DataTransfer exposes set/get but no delete. Override any
            // extension-visible URI list with an empty value.
            dataTransfer.set('text/uri-list', new vscode.DataTransferItem(''));
            return;
        }
        const movable = source.filter((node) => isSplitter(node) || !node.isWorkspaceRoot);
        const entries: DragEntry[] = movable.map((node) => isSplitter(node)
            ? { kind: 'splitter', parentUri: node.parent.uri.toString(), id: node.spec.id }
            : { kind: 'resource', uri: node.uri.toString() });
        dataTransfer.set(TREE_MIME, new vscode.DataTransferItem(JSON.stringify(entries)));
        // Never expose virtual boundaries (or a mixed logical selection) to
        // external drop targets as a filesystem URI list.
        if (entries.length && entries.every((entry) => entry.kind === 'resource')) {
            dataTransfer.set('text/uri-list', new vscode.DataTransferItem(entries.map((entry) => entry.uri).join('\r\n')));
        }
    }

    public async handleDrop(
        target: TreeNode | undefined,
        dataTransfer: vscode.DataTransfer,
        token: vscode.CancellationToken,
    ): Promise<void> {
        if (token.isCancellationRequested) return;
        const source = await this.readSourceNodes(dataTransfer);
        if (token.isCancellationRequested) return;
        if (!source.length) {
            if (!dataTransfer.get(TREE_MIME)) await this.copyExternalFiles(target, dataTransfer, token);
            return;
        }
        if (target && source.some((node) => node.id === target.id)) return;

        // Check the current setting again at drop time, including drags
        // started before the setting was disabled.
        if (!this.allowsDrag(source)) return;

        if (source.some(isSplitter)) {
            // Boundaries are order metadata. Even mixed selections containing
            // one must not invoke a filesystem move, copy, or external import.
            if (target?.parent && source.every((node) => node.parent?.id === target.parent!.id)) {
                await this.reorder.placeBeforeTarget(source, target);
            } else {
                void vscode.window.showInformationMessage('Splitters can be moved only within their physical parent folder.');
            }
            return;
        }
        const resources = source.filter((node): node is ExplorerNode => !isSplitter(node));
        if (isSplitter(target) || (target && !target.isDirectory)) {
            const parent = target.parent;
            if (!parent) return;
            const local = resources.filter((node) => node.parent?.id === parent.id);
            const foreign = resources.filter((node) => node.parent?.id !== parent.id);
            const movedUris = foreign.length ? await this.fileOperations.moveToDirectory(foreign, parent.uri) : [];
            const moved = (await Promise.all(movedUris.map((uri) => this.provider.resolveNode(uri))))
                .filter((node): node is ExplorerNode => Boolean(node));
            const placed = [...local, ...moved];
            if (isSplitter(target)) await this.reorder.placeAfterTarget(placed, target);
            else await this.reorder.placeBeforeTarget(placed, target);
            return;
        }
        const destination = target?.uri ?? vscode.workspace.workspaceFolders?.[0]?.uri;
        if (destination) await this.fileOperations.moveToDirectory(resources, destination);
    }

    private async readSourceNodes(dataTransfer: vscode.DataTransfer): Promise<TreeNode[]> {
        const custom = dataTransfer.get(TREE_MIME);
        if (custom) {
            try {
                const parsed: unknown = Array.isArray(custom.value) ? custom.value : JSON.parse(await custom.asString());
                if (!Array.isArray(parsed)) return [];
                const nodes = await Promise.all(parsed.map(async (value: unknown): Promise<TreeNode | undefined> => {
                    // Accept the previous URI-only payload for compatibility.
                    if (typeof value === 'string') return this.resolveMovableResource(value);
                    if (!value || typeof value !== 'object') return undefined;
                    const entry = value as Partial<DragEntry>;
                    if (entry.kind === 'resource' && typeof entry.uri === 'string') return this.resolveMovableResource(entry.uri);
                    if (entry.kind === 'splitter' && typeof entry.parentUri === 'string' && typeof entry.id === 'string') {
                        const parent = await this.resolveResource(entry.parentUri);
                        if (!parent?.isDirectory) return undefined;
                        return (await this.provider.getOrderRows(parent)).find((node) => isSplitter(node) && node.spec.id === entry.id);
                    }
                    return undefined;
                }));
                // Reject incomplete/stale selections, especially mixed drags.
                return nodes.every((node): node is TreeNode => Boolean(node)) ? nodes : [];
            } catch { return []; }
        }
        const uriList = dataTransfer.get('text/uri-list');
        if (!uriList) return [];
        const uris = (await uriList.asString()).split(/\r?\n/).map((value) => value.trim())
            .filter((value) => value && !value.startsWith('#'));
        const nodes = await Promise.all(uris.map((uri) => this.resolveMovableResource(uri)));
        return nodes.filter((node): node is ExplorerNode => Boolean(node));
    }

    private async resolveResource(value: string): Promise<ExplorerNode | undefined> {
        try {
            return await this.provider.resolveNode(vscode.Uri.parse(value));
        } catch { return undefined; }
    }

    private async resolveMovableResource(value: string): Promise<ExplorerNode | undefined> {
        const node = await this.resolveResource(value);
        return node?.isWorkspaceRoot ? undefined : node;
    }

    private async copyExternalFiles(target: TreeNode | undefined, dataTransfer: vscode.DataTransfer, token: vscode.CancellationToken): Promise<void> {
        const destination = isSplitter(target) ? target.parent : target?.isDirectory ? target : target?.parent;
        if (!destination) return;
        const copied: vscode.Uri[] = [];
        for (const [, item] of dataTransfer) {
            if (token.isCancellationRequested) break;
            const file = item.asFile();
            if (!file || !file.name || file.name === '.' || file.name === '..' || /[\\/]/u.test(file.name)) continue;
            const uri = vscode.Uri.joinPath(destination.uri, file.name);
            // Do not silently overwrite a real file during a logical drop.
            try {
                await vscode.workspace.fs.stat(uri);
                void vscode.window.showWarningMessage(`Skipped “${file.name}”: a resource with that name already exists.`);
                continue;
            } catch (error) {
                if (!(error instanceof vscode.FileSystemError) || error.code !== 'FileNotFound') throw error;
            }
            await vscode.workspace.fs.writeFile(uri, await file.data());
            copied.push(uri);
        }
        this.provider.refresh(destination);
        if (isSplitter(target) && copied.length) {
            const nodes = (await Promise.all(copied.map((uri) => this.provider.resolveNode(uri))))
                .filter((node): node is ExplorerNode => Boolean(node));
            await this.reorder.placeAfterTarget(nodes, target);
        }
    }
}
