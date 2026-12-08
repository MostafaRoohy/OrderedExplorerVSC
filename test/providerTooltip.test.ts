import { describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { OrderedExplorerProvider } from '../src/explorer/provider';
import type { ExplorerNode } from '../src/explorer/node';
import { OrderConfigurationService } from '../src/ordering/config';
import { ExclusionService } from '../src/services/exclusions';

// Model only the public TreeItem contract. Actual hover rendering belongs
// to VS Code's Workbench and is not reproduced by this unit test.
vi.mock('vscode', () => ({
    EventEmitter: class {
        event = vi.fn();
        dispose = vi.fn();
    },
    TreeItem: class {
        public label?: string;
        public resourceUri?: vscode.Uri;
        public tooltip?: string | vscode.MarkdownString;

        public constructor(labelOrUri: string | vscode.Uri) {
            if (typeof labelOrUri === 'string') {
                this.label = labelOrUri;
            } else {
                this.resourceUri = labelOrUri;
            }
        }
    },
    ThemeIcon: class {
        public constructor(public readonly id: string) {}
    },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
}));

describe('Ordered Explorer native resource hover', () => {
    const cases = [
        { name: 'local file with spaces # and %', scheme: 'file', isDirectory: false },
        { name: '.context', scheme: 'file', isDirectory: true },
        { name: 'Workspace root', scheme: 'file', isDirectory: true, isWorkspaceRoot: true },
        { name: 'Symbolic link', scheme: 'file', isDirectory: true, isSymbolicLink: true },
        { name: 'Remote file', scheme: 'vscode-remote', isDirectory: false },
        { name: 'Virtual resource', scheme: 'memfs', isDirectory: false },
    ];

    it.each(cases)('delegates $name to the host without overriding its tooltip', (entry) => {
        const provider = new OrderedExplorerProvider(
            new OrderConfigurationService(),
            new ExclusionService(),
        );
        const uri = {
            scheme: entry.scheme,
            path: `/workspace/${entry.name}`,
            toString: () => `${entry.scheme}:/workspace/${encodeURIComponent(entry.name)}`,
        } as vscode.Uri;
        const node = {
            id: 'resource-id',
            uri,
            name: entry.name,
            isDirectory: entry.isDirectory,
            isWorkspaceRoot: entry.isWorkspaceRoot ?? false,
            isSymbolicLink: entry.isSymbolicLink ?? false,
            contextValue: entry.isDirectory ? 'orderedExplorer.folder' : 'orderedExplorer.file',
        } as ExplorerNode;

        try {
            const item = provider.getTreeItem(node);
            expect(item.resourceUri).toBe(uri);
            expect(item.tooltip).toBeUndefined();
            expect(item.id).toBe(node.id);
            expect(item.contextValue).toBe(node.contextValue);
        } finally {
            provider.dispose();
        }
    });
});
