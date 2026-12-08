import * as vscode from 'vscode';
import { basename, relativePath } from '../util/path';
import { splitterToken, type SplitterSpec } from '../ordering/splitter';

export class ExplorerNode {
    public readonly id: string;
    public readonly name: string;
    public readonly relativePath: string;

    public constructor(
        public readonly uri: vscode.Uri,
        public type: vscode.FileType,
        public readonly workspaceFolder: vscode.WorkspaceFolder,
        public readonly parent: ExplorerNode | undefined,
        public readonly isWorkspaceRoot: boolean = false,
        public stat?: vscode.FileStat,
    ) {
        this.id = `${workspaceFolder.index}:${uri.toString()}`;
        this.name = isWorkspaceRoot ? workspaceFolder.name : basename(uri);
        this.relativePath = relativePath(workspaceFolder, uri);
    }

    public get isDirectory(): boolean {
        return this.isWorkspaceRoot || Boolean(this.type & vscode.FileType.Directory);
    }

    public get isFile(): boolean {
        return Boolean(this.type & vscode.FileType.File);
    }

    public get isSymbolicLink(): boolean {
        return Boolean(this.type & vscode.FileType.SymbolicLink);
    }

    public get contextValue(): string {
        if (this.isWorkspaceRoot) {
            return 'orderedExplorer.root';
        }
        if (this.isDirectory) {
            return 'orderedExplorer.folder';
        }
        return 'orderedExplorer.file';
    }
}

// A splitter deliberately has no URI, stat, or physical filesystem type.
// A splitter is a sibling boundary, never the parent of another tree item.
export class SplitterNode {
    public readonly id: string;
    public readonly token: string;
    public readonly contextValue = 'orderedExplorer.splitter';

    public constructor(
        public readonly parent: ExplorerNode,
        public readonly spec: SplitterSpec,
        public readonly memberCount: number = 0,
    ) {
        this.id = SplitterNode.idFor(parent.id, spec.id);
        this.token = splitterToken(spec);
    }

    public get name(): string { return this.spec.name; }
    public get workspaceFolder(): vscode.WorkspaceFolder { return this.parent.workspaceFolder; }

    public static idFor(parentId: string, splitterId: string): string {
        return `splitter:${parentId}:${splitterId}`;
    }
}

export type TreeNode = ExplorerNode | SplitterNode;

export function isSplitter(node: TreeNode | undefined): node is SplitterNode {
    return node instanceof SplitterNode;
}

export function orderToken(node: TreeNode): string {
    return isSplitter(node) ? node.token : node.name;
}
