import * as vscode from 'vscode';
import { CommandController } from './commands/controller';
import { OrderedExplorerDragAndDropController } from './explorer/dragDrop';
import { OrderedExplorerProvider } from './explorer/provider';
import { OrderConfigurationService } from './ordering/config';
import { ReorderService } from './ordering/reorder';
import { AiCopyService } from './services/aiCopy';
import { ExclusionService } from './services/exclusions';
import { FileOperationsService } from './services/fileOperations';
import { ExplorerWatcher } from './services/watcher';

export function activate(context: vscode.ExtensionContext): void {
    const orderConfiguration = new OrderConfigurationService();
    const exclusions = new ExclusionService();
    const provider = new OrderedExplorerProvider(orderConfiguration, exclusions, context.workspaceState);
    const fileOperations = new FileOperationsService(provider, orderConfiguration);
    const aiCopy = new AiCopyService(provider);
    const reorder = new ReorderService(provider, orderConfiguration);
    const dragAndDrop = new OrderedExplorerDragAndDropController(
        provider,
        fileOperations,
        reorder,
        orderConfiguration,
    );

    const treeView = vscode.window.createTreeView('orderedExplorer.files', {
        treeDataProvider: provider,
        canSelectMany: true,
        showCollapseAll: false,
        dragAndDropController: dragAndDrop,
    });
    treeView.description = 'workspace-defined order';

    const commands = new CommandController(
        treeView,
        provider,
        fileOperations,
        reorder,
        orderConfiguration,
        aiCopy,
    );
    const watcher = new ExplorerWatcher(provider);

    context.subscriptions.push(
        treeView,
        provider,
        commands,
        watcher,
        vscode.workspace.onDidRenameFiles((event) => {
            provider.refresh();
            void orderConfiguration.mutate(async () => {
                for (const { oldUri, newUri } of event.files) {
                    await orderConfiguration.syncNativeRename(oldUri, newUri);
                }
            }).catch((error: unknown) => {
                void vscode.window.showWarningMessage(`Ordered Explorer could not synchronize renamed resource ordering: ${String(error)}`);
            }).finally(() => provider.refresh());
        }),
        vscode.workspace.onDidCreateFiles(() => provider.refresh()),
        vscode.workspace.onDidDeleteFiles((event) => {
            provider.refresh();
            void orderConfiguration.mutate(async () => {
                for (const uri of event.files) await orderConfiguration.syncNativeDelete(uri);
            }).catch((error: unknown) => {
                void vscode.window.showWarningMessage(`Ordered Explorer could not synchronize deleted resource ordering: ${String(error)}`);
            }).finally(() => provider.refresh());
        }),
    );

    void commands.initialize();
}

export function deactivate(): void {
    // All resources are disposed through ExtensionContext subscriptions.
}
