import * as vscode from 'vscode';
import type {
    ExplorerConfig,
    FallbackSort,
    MultiRootOrderConfig,
    RootOrderConfig,
    StaleOrderReport,
} from '../types';
import { basename, joinRelative, normalizeRelativePath, parentRelativePath, relativePath } from '../util/path';
import { insertBeforeWildcard, normalizeOrder } from './sorter';

const SECTION = 'orderedExplorer';

function cloneDirectoryOrder(
    value: Readonly<Record<string, readonly string[]>>,
): Record<string, string[]> {
    return Object.fromEntries(
        Object.entries(value).map(([key, order]) => [normalizeRelativePath(key), [...order]]),
    );
}

export class OrderConfigurationService {
    private pending: Promise<unknown> = Promise.resolve();

    // All extension-driven order edits share a single queue, including file
    // rename/move/delete metadata updates and splitter/reordering operations.
    public mutate<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.pending.then(operation);
        this.pending = result.catch(() => undefined);
        return result;
    }

    public get(folder: vscode.WorkspaceFolder): ExplorerConfig {
        const configuration = vscode.workspace.getConfiguration(SECTION, folder.uri);
        const rootConfig = this.getRootConfig(configuration, folder);
        const method = configuration.get<string>('splitters.renderingMethod', 'method2');
        const fontSize = configuration.get<string>('splitters.method2FontSize', 'tiny');

        return {
            order: normalizeOrder(rootConfig.order),
            directoryOrder: cloneDirectoryOrder(rootConfig.directoryOrder),
            fallbackSort: configuration.get<FallbackSort>('fallbackSort', 'default'),
            autoReveal: configuration.get<boolean>('autoReveal', true),
            showExcludedFiles: configuration.get<boolean>('showExcludedFiles', false),
            confirmTrashDelete: this.getDeleteConfirmation(
                configuration,
                'confirmTrashDelete',
            ),
            confirmPermanentDelete: this.getDeleteConfirmation(
                configuration,
                'confirmPermanentDelete',
            ),
            followSymlinks: configuration.get<boolean>('followSymlinks', false),
            showSplitters: configuration.get<boolean>('splitters.visible', true),
            showSplitterItemCount: configuration.get<boolean>('splitters.showItemCount', false),
            showSplitterIndicator: configuration.get<boolean>('splitters.showIndicator', false),
            collapseSplittersOnCollapseAll: configuration.get<boolean>('splitters.collapseOnCollapseAll', false),
            allowSplitterDragAndDrop: configuration.get<boolean>('splitters.allowDragAndDrop', false) === true,
            splitterRenderingMethod: method === 'method1' ? 'method1' : 'method2',
            splitterMethod2FontSize: fontSize === 'normal' || fontSize === 'small' ? fontSize : 'tiny',
            includeSplittersInClipboard: configuration.get<boolean>('splitters.includeInClipboard', false),
        };
    }

    public getOrder(folder: vscode.WorkspaceFolder, parentRelativePath: string): string[] {
        const config = this.get(folder);
        const key = normalizeRelativePath(parentRelativePath);
        return normalizeOrder(key ? (config.directoryOrder[key] ?? ['*']) : config.order);
    }

    public async updateOrder(
        folder: vscode.WorkspaceFolder,
        parentRelativePath: string,
        order: readonly string[],
    ): Promise<void> {
        const configuration = vscode.workspace.getConfiguration(SECTION, folder.uri);
        const normalizedParent = normalizeRelativePath(parentRelativePath);
        const normalizedOrder = normalizeOrder(order);

        if ((vscode.workspace.workspaceFolders?.length ?? 0) > 1) {
            const roots = configuration.get<Record<string, MultiRootOrderConfig>>('roots', {});
            const current = roots[folder.name] ?? {};
            const next: Record<string, MultiRootOrderConfig> = { ...roots };

            if (!normalizedParent) {
                next[folder.name] = {
                    ...current,
                    order: normalizedOrder,
                };
            } else {
                const directoryOrder = cloneDirectoryOrder(current.directoryOrder ?? {});
                directoryOrder[normalizedParent] = normalizedOrder;
                next[folder.name] = {
                    ...current,
                    directoryOrder,
                };
            }

            await configuration.update('roots', next, vscode.ConfigurationTarget.Workspace);
            return;
        }

        if (!normalizedParent) {
            await configuration.update('order', normalizedOrder, vscode.ConfigurationTarget.Workspace);
            return;
        }

        const directoryOrder = cloneDirectoryOrder(
            configuration.get<Record<string, readonly string[]>>('directoryOrder', {}),
        );
        directoryOrder[normalizedParent] = normalizedOrder;
        await configuration.update(
            'directoryOrder',
            directoryOrder,
            vscode.ConfigurationTarget.Workspace,
        );
    }

    public async renameEntry(
        folder: vscode.WorkspaceFolder,
        parentRelativePath: string,
        oldName: string,
        newName: string,
        oldRelativePath: string,
        newRelativePath: string,
        isDirectory: boolean,
    ): Promise<void> {
        const order = this.getOrder(folder, parentRelativePath);
        if (order.includes(oldName)) {
            await this.updateOrder(
                folder,
                parentRelativePath,
                order.map((item) => item === oldName ? newName : item),
            );
        }

        if (isDirectory) {
            await this.rewriteDirectoryPrefixes(folder, oldRelativePath, newRelativePath);
        }
    }

    public async moveEntry(
        folder: vscode.WorkspaceFolder,
        sourceParent: string,
        destinationParent: string,
        name: string,
        sourceRelativePath: string,
        destinationRelativePath: string,
        isDirectory: boolean,
        destinationName: string = name,
    ): Promise<void> {
        const sourceOrder = this.getOrder(folder, sourceParent);
        if (sourceOrder.includes(name)) {
            await this.updateOrder(
                folder,
                sourceParent,
                sourceOrder.filter((item) => item !== name),
            );
        }

        const destinationOrder = this.getOrder(folder, destinationParent);
        await this.updateOrder(
            folder,
            destinationParent,
            insertBeforeWildcard(destinationOrder, destinationName),
        );

        if (isDirectory) {
            await this.rewriteDirectoryPrefixes(
                folder,
                sourceRelativePath,
                destinationRelativePath,
            );
        }
    }

    public async deleteEntry(
        folder: vscode.WorkspaceFolder,
        parentRelativePath: string,
        name: string,
        relativePath: string,
        isDirectory: boolean,
    ): Promise<void> {
        const order = this.getOrder(folder, parentRelativePath);
        if (order.includes(name)) {
            await this.updateOrder(
                folder,
                parentRelativePath,
                order.filter((item) => item !== name),
            );
        }

        if (isDirectory) {
            await this.removeDirectoryPrefix(folder, relativePath);
        }
    }

    public async moveAcrossRoots(
        sourceFolder: vscode.WorkspaceFolder,
        destinationFolder: vscode.WorkspaceFolder,
        sourceParent: string,
        destinationParent: string,
        name: string,
        sourceRelativePath: string,
        destinationRelativePath: string,
        isDirectory: boolean,
        destinationName: string = name,
    ): Promise<void> {
        // Capture nested metadata before removing the source. Splitter tokens
        // are copied unchanged along with all other directory order entries.
        const transferred = isDirectory
            ? Object.entries(this.get(sourceFolder).directoryOrder)
                .filter(([key]) => key === sourceRelativePath || key.startsWith(`${sourceRelativePath}/`))
                .map(([key, value]) => [
                    joinRelative(destinationRelativePath, key.slice(sourceRelativePath.length).replace(/^\//, '')),
                    [...value],
                ] as const)
            : [];
        await this.deleteEntry(sourceFolder, sourceParent, name, sourceRelativePath, isDirectory);
        const destinationOrder = this.getOrder(destinationFolder, destinationParent);
        await this.updateOrder(destinationFolder, destinationParent, insertBeforeWildcard(destinationOrder, destinationName));
        if (transferred.length) {
            const next = cloneDirectoryOrder(this.get(destinationFolder).directoryOrder);
            for (const [key, value] of transferred) next[key] = [...value];
            await this.replaceDirectoryOrder(destinationFolder, next);
        }
    }

    // VS Code's native file operations emit these events, whereas
    // workspace.fs operations do not. Keep tracked ordering metadata intact
    // when the user renames or moves resources from the native Explorer too.
    public async syncNativeRename(oldUri: vscode.Uri, newUri: vscode.Uri): Promise<void> {
        const source = vscode.workspace.getWorkspaceFolder(oldUri);
        if (!source) return;
        const oldPath = relativePath(source, oldUri);
        if (!oldPath) return; // Workspace roots are managed by VS Code.
        const oldParent = parentRelativePath(source, oldUri);
        const oldName = basename(oldUri);
        const config = this.get(source);
        const hasNestedOrder = Object.keys(config.directoryOrder).some((key) => key === oldPath || key.startsWith(oldPath + '/'));
        if (!hasNestedOrder && !this.getOrder(source, oldParent).includes(oldName)) return;
        const destination = vscode.workspace.getWorkspaceFolder(newUri);
        if (!destination) {
            await this.deleteEntry(source, oldParent, oldName, oldPath, hasNestedOrder);
            return;
        }
        const newPath = relativePath(destination, newUri);
        if (!newPath) return;
        const newParent = parentRelativePath(destination, newUri);
        const newName = basename(newUri);
        if (source.index !== destination.index) {
            await this.moveAcrossRoots(source, destination, oldParent, newParent, oldName, oldPath, newPath, hasNestedOrder, newName);
        } else if (oldParent === newParent) {
            await this.renameEntry(source, oldParent, oldName, newName, oldPath, newPath, hasNestedOrder);
        } else {
            await this.moveEntry(source, oldParent, newParent, oldName, oldPath, newPath, hasNestedOrder, newName);
        }
    }

    public async syncNativeDelete(uri: vscode.Uri): Promise<void> {
        const folder = vscode.workspace.getWorkspaceFolder(uri);
        if (!folder) return;
        const path = relativePath(folder, uri);
        if (!path) return;
        // Removing matching nested metadata does not require the deleted
        // resource's stat. A file cannot contain a physical directory.
        await this.deleteEntry(folder, parentRelativePath(folder, uri), basename(uri), path, true);
    }

    private getDeleteConfirmation(
        configuration: vscode.WorkspaceConfiguration,
        key: 'confirmTrashDelete' | 'confirmPermanentDelete',
    ): boolean {
        const explicit = configuration.inspect<boolean>(key);
        const hasExplicitValue = explicit?.workspaceFolderValue !== undefined
            || explicit?.workspaceValue !== undefined
            || explicit?.globalValue !== undefined;
        if (hasExplicitValue) {
            return configuration.get<boolean>(key, true);
        }

        return configuration.get<boolean>('confirmDelete', true);
    }

    private getRootConfig(
        configuration: vscode.WorkspaceConfiguration,
        folder: vscode.WorkspaceFolder,
    ): RootOrderConfig {
        if ((vscode.workspace.workspaceFolders?.length ?? 0) > 1) {
            const roots = configuration.get<Record<string, MultiRootOrderConfig>>('roots', {});
            const selected = roots[folder.name] ?? {};
            return {
                order: selected.order ?? ['*'],
                directoryOrder: selected.directoryOrder ?? {},
            };
        }

        return {
            order: configuration.get<readonly string[]>('order', ['*']),
            directoryOrder: configuration.get<Record<string, readonly string[]>>(
                'directoryOrder',
                {},
            ),
        };
    }

    private async rewriteDirectoryPrefixes(
        folder: vscode.WorkspaceFolder,
        oldPrefix: string,
        newPrefix: string,
    ): Promise<void> {
        const config = this.get(folder);
        const next: Record<string, string[]> = {};
        let changed = false;

        for (const [key, value] of Object.entries(config.directoryOrder)) {
            if (key === oldPrefix || key.startsWith(`${oldPrefix}/`)) {
                const suffix = key.slice(oldPrefix.length).replace(/^\//, '');
                next[joinRelative(newPrefix, suffix)] = [...value];
                changed = true;
            } else {
                next[key] = [...value];
            }
        }

        if (changed) {
            await this.replaceDirectoryOrder(folder, next);
        }
    }

    private async removeDirectoryPrefix(
        folder: vscode.WorkspaceFolder,
        prefix: string,
    ): Promise<void> {
        const config = this.get(folder);
        const next = Object.fromEntries(
            Object.entries(config.directoryOrder)
                .filter(([key]) => key !== prefix && !key.startsWith(`${prefix}/`))
                .map(([key, value]) => [key, [...value]]),
        );

        if (Object.keys(next).length !== Object.keys(config.directoryOrder).length) {
            await this.replaceDirectoryOrder(folder, next);
        }
    }

    private async replaceDirectoryOrder(
        folder: vscode.WorkspaceFolder,
        directoryOrder: Record<string, string[]>,
    ): Promise<void> {
        const configuration = vscode.workspace.getConfiguration(SECTION, folder.uri);

        if ((vscode.workspace.workspaceFolders?.length ?? 0) > 1) {
            const roots = configuration.get<Record<string, MultiRootOrderConfig>>('roots', {});
            const current = roots[folder.name] ?? {};
            await configuration.update(
                'roots',
                {
                    ...roots,
                    [folder.name]: {
                        ...current,
                        directoryOrder,
                    },
                },
                vscode.ConfigurationTarget.Workspace,
            );
            return;
        }

        await configuration.update(
            'directoryOrder',
            directoryOrder,
            vscode.ConfigurationTarget.Workspace,
        );
    }
}
