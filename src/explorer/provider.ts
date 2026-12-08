import * as vscode from 'vscode';
import { OrderConfigurationService } from '../ordering/config';
import { applyAuthoritativeOrder, materializeOrder, normalizeOrder } from '../ordering/sorter';
import { groupBySplitters, parseSplitter, splitterLabel } from '../ordering/splitter';
import { ExclusionService } from '../services/exclusions';
import { dirname, isEqualOrParent, relativePath } from '../util/path';
import { ExplorerNode, SplitterNode, isSplitter, type TreeNode } from './node';

interface DirectoryLayout {
    readonly rows: TreeNode[];
    readonly boundaries: Map<string, SplitterNode>;
}

export class OrderedExplorerProvider implements vscode.TreeDataProvider<TreeNode> {
    private readonly changeEmitter = new vscode.EventEmitter<TreeNode | undefined | null>();
    private readonly nodeCache = new Map<string, ExplorerNode>();
    private readonly cutUris = new Set<string>();
    private readonly collapsedSplitters: Set<string>;
    private readonly layouts = new Map<string, Promise<DirectoryLayout>>();
    private cacheGeneration = 0;

    public readonly onDidChangeTreeData = this.changeEmitter.event;

    public constructor(
        private readonly orderConfiguration: OrderConfigurationService,
        private readonly exclusions: ExclusionService,
        private readonly workspaceState?: vscode.Memento,
    ) {
        this.collapsedSplitters = new Set(workspaceState?.get<string[]>('orderedExplorer.collapsedSplitters', []) ?? []);
    }

    public getTreeItem(node: TreeNode): vscode.TreeItem {
        if (isSplitter(node)) {
            const expanded = this.isSplitterExpanded(node);
            const config = this.orderConfiguration.get(node.workspaceFolder);
            const useDescription = config.splitterRenderingMethod === 'method1';
            const label = splitterLabel(node.name, useDescription ? 'normal' : config.splitterMethod2FontSize);
            // Method 1 uses a zero-width primary label and the smaller native
            // description; Method 2 keeps the name in the primary label.
            // Neither creates a synthetic URI or reserves an invisible icon.
            const item = new vscode.TreeItem(
                useDescription ? '\u200b' : label,
                vscode.TreeItemCollapsibleState.None,
            );
            item.id = node.id;
            item.contextValue = node.contextValue;
            item.tooltip = `${node.name ? 'Splitter: ' + node.name : 'Unnamed splitter'} (${expanded ? 'expanded' : 'collapsed'})`;
            const description = [
                useDescription && node.name ? label : '',
                config.showSplitterItemCount ? String(node.memberCount) : '',
            ].filter(Boolean).join(' · ');
            if (description) item.description = description;
            item.accessibilityInformation = { label: item.tooltip, role: 'treeitem' };
            if (config.showSplitterIndicator) {
                item.iconPath = new vscode.ThemeIcon(expanded ? 'chevron-down' : 'chevron-right');
            }
            // Leaf rows never add a visual depth level. Activation follows
            // the Workbench's list.openMode setting, not tree.expandMode.
            item.command = { command: 'orderedExplorer.toggleSplitterFold', title: 'Toggle Splitter Fold', arguments: [node] };
            return item;
        }
        const collapsibleState = node.isDirectory
            ? (node.isWorkspaceRoot
                ? vscode.TreeItemCollapsibleState.Expanded
                : vscode.TreeItemCollapsibleState.Collapsed)
            : vscode.TreeItemCollapsibleState.None;

        const item = node.isWorkspaceRoot
            ? new vscode.TreeItem(node.name, collapsibleState)
            : new vscode.TreeItem(node.uri, collapsibleState);
        item.id = node.id;
        item.resourceUri = node.uri;
        item.contextValue = node.contextValue;
        // Leave tooltip unset so VS Code uses its native resource label,
        // including platform/remote path formatting and file decorations.
        item.accessibilityInformation = {
            label: `${node.isDirectory ? 'Folder' : 'File'} ${node.name}`,
            role: 'treeitem',
        };

        if (node.isWorkspaceRoot) {
            item.iconPath = new vscode.ThemeIcon('root-folder');
        }

        if (!node.isDirectory) {
            item.command = {
                command: 'vscode.open',
                title: 'Open File',
                arguments: [node.uri],
            };
        }

        if (this.cutUris.has(node.uri.toString())) {
            item.description = 'cut';
        }

        return item;
    }

    public async getChildren(): Promise<ExplorerNode[]>;
    public async getChildren(parent: TreeNode): Promise<TreeNode[]>;
    public async getChildren(parent?: TreeNode): Promise<TreeNode[]>;
    public async getChildren(parent?: TreeNode): Promise<TreeNode[]> {
        if (!parent) {
            return this.getWorkspaceRoots();
        }
        if (isSplitter(parent)) return [];
        const layout = await this.getLayout(parent);
        if (!this.orderConfiguration.get(parent.workspaceFolder).showSplitters) {
            return layout.rows.filter((node): node is ExplorerNode => !isSplitter(node));
        }
        // Every splitter remains visible. Only the consecutive physical
        // sibling rows after a collapsed boundary are filtered out.
        let folded = false;
        return layout.rows.filter((node) => {
            if (isSplitter(node)) {
                folded = !this.isSplitterExpanded(node);
                return true;
            }
            return !folded;
        });
    }

    private async readPhysicalChildren(
        parent: ExplorerNode,
        includeExcluded = false,
        failOnError = false,
        cache = true,
    ): Promise<ExplorerNode[]> {
        if (!parent.isDirectory) {
            return [];
        }
        const generation = this.cacheGeneration;

        if (
            parent.isSymbolicLink
            && !this.orderConfiguration.get(parent.workspaceFolder).followSymlinks
        ) {
            if (failOnError) throw new Error('Enable followSymlinks before editing this directory order.');
            return [];
        }

        let entries: [string, vscode.FileType][];
        try {
            entries = await vscode.workspace.fs.readDirectory(parent.uri);
        } catch (error) {
            if (failOnError) throw error;
            void vscode.window.showWarningMessage(
                `Ordered Explorer could not read ${parent.uri.toString()}: ${this.errorMessage(error)}`,
            );
            return [];
        }

        const config = this.orderConfiguration.get(parent.workspaceFolder);
        const nodes = await Promise.all(entries.map(async ([name, type]) => {
            const uri = vscode.Uri.joinPath(parent.uri, name);
            const childRelativePath = relativePath(parent.workspaceFolder, uri);
            const isDirectory = Boolean(type & vscode.FileType.Directory);

            if (!includeExcluded && !config.showExcludedFiles && this.exclusions.isExcluded(
                parent.workspaceFolder,
                childRelativePath,
                isDirectory,
            )) {
                return undefined;
            }

            let stat: vscode.FileStat | undefined;
            if (config.fallbackSort === 'modified' || Boolean(type & vscode.FileType.SymbolicLink)) {
                try {
                    stat = await vscode.workspace.fs.stat(uri);
                } catch {
                    stat = undefined;
                }
            }

            const node = new ExplorerNode(
                uri,
                stat?.type ?? type,
                parent.workspaceFolder,
                parent,
                false,
                stat,
            );
            return cache && generation === this.cacheGeneration ? this.cacheNode(node) : node;
        }));

        if (cache && generation === this.cacheGeneration) {
            // Forget resources that disappeared (including descendants of
            // deleted directories), while retaining live element identities.
            const existing = new Set(entries.map(([name]) => vscode.Uri.joinPath(parent.uri, name).toString()));
            for (const [key, node] of this.nodeCache) {
                if (node.parent?.id === parent.id && !existing.has(key)) {
                    for (const [candidate, cached] of this.nodeCache) {
                        if (isEqualOrParent(node.uri, cached.uri)) this.nodeCache.delete(candidate);
                    }
                }
            }
        }
        return nodes.filter((node): node is ExplorerNode => Boolean(node));
    }

    private sortable(nodes: readonly ExplorerNode[]) {
        return nodes.map((node) => ({
            node, name: node.name, isDirectory: node.isDirectory, modifiedTime: node.stat?.mtime,
        }));
    }

    private getLayout(parent: ExplorerNode): Promise<DirectoryLayout> {
        const key = parent.uri.toString();
        let layout = this.layouts.get(key);
        if (!layout) {
            layout = this.buildLayout(parent);
            this.layouts.set(key, layout);
            void layout.catch(() => {
                if (this.layouts.get(key) === layout) this.layouts.delete(key);
            });
        }
        return layout;
    }

    private async buildLayout(parent: ExplorerNode): Promise<DirectoryLayout> {
        const rows: TreeNode[] = [];
        const boundaries = new Map<string, SplitterNode>();
        if (!parent.isDirectory
            || (parent.isSymbolicLink && !this.orderConfiguration.get(parent.workspaceFolder).followSymlinks)) {
            return { rows, boundaries };
        }
        const visibleNodes = await this.readPhysicalChildren(parent);
        const order = this.orderConfiguration.getOrder(
            parent.workspaceFolder,
            parent.relativePath,
        );
        const tokens = materializeOrder(this.sortable(visibleNodes), order, this.orderConfiguration.get(parent.workspaceFolder).fallbackSort);
        const byName = new Map(visibleNodes.map((node) => [node.name, node]));
        for (const entry of groupBySplitters(tokens, (name) => byName.get(name))) {
            if ('splitter' in entry) {
                const splitter = new SplitterNode(parent, entry.splitter, entry.members.length);
                rows.push(splitter, ...entry.members);
                for (const member of entry.members) boundaries.set(member.id, splitter);
            } else {
                rows.push(entry);
            }
        }
        return { rows, boundaries };
    }

    public async getParent(node: TreeNode): Promise<TreeNode | undefined> {
        return node.parent;
    }

    public refresh(node?: ExplorerNode): void {
        // Invalidate all cached layouts on a full refresh, or the affected
        // physical directory on targeted refresh.
        this.cacheGeneration += 1;
        if (!node) {
            this.nodeCache.clear();
            this.layouts.clear();
        } else {
            for (const key of this.layouts.keys()) {
                if (key === node.uri.toString() || key.startsWith(node.uri.toString() + '/')) {
                    this.layouts.delete(key);
                }
            }
        }
        this.changeEmitter.fire(node);
    }

    public isSplitterExpanded(node: SplitterNode): boolean {
        return !this.collapsedSplitters.has(node.id);
    }

    public setSplitterExpanded(node: SplitterNode, expanded: boolean): void {
        if (this.isSplitterExpanded(node) === expanded) return;
        if (expanded) this.collapsedSplitters.delete(node.id);
        else this.collapsedSplitters.add(node.id);
        this.persistFolds();
        // Refresh the physical directory, never a splitter's children.
        this.changeEmitter.fire(this.nodeCache.get(node.parent.uri.toString()) ?? undefined);
    }

    private persistFolds(): void {
        void this.workspaceState?.update('orderedExplorer.collapsedSplitters', [...this.collapsedSplitters])
            .then(undefined, () => { /* Keep in-memory state if persistence is unavailable. */ });
    }

    public collapseAllSplitters(): void {
        let changed = false;
        for (const root of this.getWorkspaceRoots()) {
            const config = this.orderConfiguration.get(root.workspaceFolder);
            // Directory collapse is independent of splitter folding unless
            // the operator explicitly opts into folding both.
            if (!config.showSplitters || !config.collapseSplittersOnCollapseAll) continue;
            for (const [path, order] of [['', config.order] as const, ...Object.entries(config.directoryOrder)]) {
                const uri = path ? vscode.Uri.joinPath(root.uri, path) : root.uri;
                const parentId = `${root.workspaceFolder.index}:${uri.toString()}`;
                for (const token of normalizeOrder(order)) {
                    const spec = parseSplitter(token);
                    if (!spec) continue;
                    const id = SplitterNode.idFor(parentId, spec.id);
                    if (!this.collapsedSplitters.has(id)) {
                        this.collapsedSplitters.add(id);
                        changed = true;
                    }
                }
            }
        }
        if (changed) {
            this.persistFolds();
            this.changeEmitter.fire(undefined);
        }
    }

    // Reveal is independent of the filesystem resolver. Validate the entire
    // physical ancestor chain before unfolding anything; excluded resources
    // and cancelled auto-reveal requests must not change fold state.
    public async prepareReveal(node: ExplorerNode, isCurrent: () => boolean = () => true): Promise<boolean> {
        const unfold = new Map<string, SplitterNode>();
        let child = node;
        while (child.parent) {
            const parent = child.parent;
            const layout = await this.getLayout(parent);
            if (!isCurrent() || !layout.rows.some((row) => row.id === child.id)) return false;
            if (this.orderConfiguration.get(parent.workspaceFolder).showSplitters) {
                const boundary = layout.boundaries.get(child.id);
                if (boundary && !this.isSplitterExpanded(boundary)) unfold.set(boundary.id, boundary);
            }
            child = parent;
        }
        if (!isCurrent()) return false;
        if (unfold.size) {
            for (const boundary of unfold.values()) this.collapsedSplitters.delete(boundary.id);
            this.persistFolds();
            // One root refresh also covers nested sections whose ancestor
            // was itself folded. Keep cached element identities intact.
            this.changeEmitter.fire(undefined);
        }
        return true;
    }

    public refreshUri(uri: vscode.Uri): void {
        const node = this.nodeCache.get(uri.toString());
        if (node) {
            this.refresh(node);
            return;
        }

        const parentNode = this.nodeCache.get(dirname(uri).toString());
        this.refresh(parentNode);
    }

    public setCutUris(uris: readonly vscode.Uri[]): void {
        this.cutUris.clear();
        for (const uri of uris) {
            this.cutUris.add(uri.toString());
        }
        this.refresh();
    }

    public clearCutUris(): void {
        if (this.cutUris.size) {
            this.cutUris.clear();
            this.refresh();
        }
    }

    public async resolveNode(uri: vscode.Uri): Promise<ExplorerNode | undefined> {
        const cached = this.nodeCache.get(uri.toString());
        if (cached) {
            return cached;
        }

        const folder = vscode.workspace.getWorkspaceFolder(uri);
        if (!folder) {
            return undefined;
        }

        return this.buildNodeChain(folder, uri);
    }

    public async getDirectoryChildren(node: ExplorerNode): Promise<ExplorerNode[]> {
        // Filesystem consumers (including AI clipboard) never see splitters.
        const entries = await this.readPhysicalChildren(node, false, false, false);
        const config = this.orderConfiguration.get(node.workspaceFolder);
        return applyAuthoritativeOrder(
            this.sortable(entries),
            this.orderConfiguration.getOrder(node.workspaceFolder, node.relativePath),
            config.fallbackSort,
        ).map((entry) => entry.node);
    }

    public async getOrderRows(parent: ExplorerNode): Promise<TreeNode[]> {
        // A command may retain an element reference across a full refresh.
        // Resolve its current physical parent before building a new layout.
        const current = await this.resolveNode(parent.uri);
        return current ? (await this.getLayout(current)).rows : [];
    }

    public async getVisibleOrderRows(parent: ExplorerNode): Promise<TreeNode[]> {
        // Logical order includes folded resources so a boundary can move
        // one position at a time even when its range is currently hidden.
        const rows = await this.getOrderRows(parent);
        return this.orderConfiguration.get(parent.workspaceFolder).showSplitters
            ? rows : rows.filter((node) => !isSplitter(node));
    }

    public async resolveTreeNode(node: TreeNode): Promise<TreeNode | undefined> {
        if (!isSplitter(node)) return this.resolveNode(node.uri);
        if (!this.orderConfiguration.get(node.workspaceFolder).showSplitters) return undefined;
        return (await this.getOrderRows(node.parent)).find((candidate) => candidate.id === node.id);
    }

    public includesSplittersInClipboard(parent: ExplorerNode): boolean {
        return this.orderConfiguration.get(parent.workspaceFolder).includeSplittersInClipboard;
    }

    public async getEditableOrder(parent: ExplorerNode): Promise<string[]> {
        const entries = await this.readPhysicalChildren(parent, true, true, false);
        const config = this.orderConfiguration.get(parent.workspaceFolder);
        return materializeOrder(this.sortable(entries), this.orderConfiguration.getOrder(parent.workspaceFolder, parent.relativePath), config.fallbackSort);
    }

    public findNearestCachedParent(uri: vscode.Uri): ExplorerNode | undefined {
        let current = uri;
        while (isEqualOrParent(vscode.Uri.parse(`${uri.scheme}://${uri.authority}/`), current)) {
            const cached = this.nodeCache.get(current.toString());
            if (cached) {
                return cached;
            }
            const parent = dirname(current);
            if (parent.path === current.path) {
                break;
            }
            current = parent;
        }
        return undefined;
    }

    public dispose(): void {
        this.changeEmitter.dispose();
        this.nodeCache.clear();
        this.layouts.clear();
    }

    private getWorkspaceRoots(): ExplorerNode[] {
        return (vscode.workspace.workspaceFolders ?? []).map((folder) => {
            const existing = this.nodeCache.get(folder.uri.toString());
            if (existing) {
                return existing;
            }
            return this.cacheNode(new ExplorerNode(
                folder.uri,
                vscode.FileType.Directory,
                folder,
                undefined,
                true,
            ));
        });
    }

    private async buildNodeChain(
        folder: vscode.WorkspaceFolder,
        uri: vscode.Uri,
    ): Promise<ExplorerNode | undefined> {
        const root = this.getWorkspaceRoots().find(
            (node) => node.workspaceFolder.index === folder.index,
        );
        if (!root) {
            return undefined;
        }

        if (uri.toString() === folder.uri.toString()) {
            return root;
        }

        const segments = relativePath(folder, uri).split('/').filter(Boolean);
        let parent = root;
        let currentUri = folder.uri;

        for (const segment of segments) {
            currentUri = vscode.Uri.joinPath(currentUri, segment);
            const key = currentUri.toString();
            const existing = this.nodeCache.get(key);
            if (existing) {
                parent = existing;
                continue;
            }

            let stat: vscode.FileStat;
            try {
                stat = await vscode.workspace.fs.stat(currentUri);
            } catch {
                return undefined;
            }

            parent = this.cacheNode(new ExplorerNode(
                currentUri,
                stat.type,
                folder,
                parent,
                false,
                stat,
            ));
        }

        return parent;
    }

    private cacheNode(node: ExplorerNode): ExplorerNode {
        const key = node.uri.toString();
        const existing = this.nodeCache.get(key);
        // Keep the extension element identity stable for targeted host refreshes.
        // A filesystem stat refresh must not replace the registered tree node.
        if (existing && existing.name === node.name
            && existing.parent === node.parent
            && existing.workspaceFolder.index === node.workspaceFolder.index) {
            existing.type = node.type;
            existing.stat = node.stat;
            return existing;
        }
        this.nodeCache.set(key, node);
        return node;
    }

    private errorMessage(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    }
}
