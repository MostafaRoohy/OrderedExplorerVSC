import { strict as assert } from 'node:assert';
import * as vscode from 'vscode';
import { OrderedExplorerProvider } from '../../src/explorer/provider';
import { isSplitter, orderToken } from '../../src/explorer/node';
import { OrderConfigurationService } from '../../src/ordering/config';
import { ReorderService } from '../../src/ordering/reorder';
import { ExclusionService } from '../../src/services/exclusions';

// Runs in a real Extension Host against the disposable workspace created by
// runSplitterHostTests.mjs. Never use the operator's current workspace.
export async function run(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    assert.ok(folder);
    assert.equal(folder.name, 'splitter-host-fixture');
    const extension = vscode.extensions.getExtension('mostafaroohy-local.ordered-explorer');
    assert.ok(extension);
    await extension.activate();
    const registered = await vscode.commands.getCommands();
    for (const command of ['addSplitterAbove', 'addSplitterBelow', 'addSplitterInside', 'renameSplitter', 'removeSplitter', 'toggleSplitterFold', 'moveSectionUp', 'toggleSplitters']) {
        assert.ok(registered.includes('orderedExplorer.' + command), `Missing command: ${command}`);
    }
    const config = new OrderConfigurationService();
    const provider = new OrderedExplorerProvider(config, new ExclusionService());
    const reorder = new ReorderService(provider, config);
    try {
        const root = (await provider.getChildren())[0]!;
        const children = await provider.getChildren(root);
        assert.equal(children.length, 6);
        const first = children[1]!;
        const second = children[4]!;
        assert.ok(isSplitter(first) && isSplitter(second));
        assert.equal(first.name, '');
        assert.equal(second.name, 'Group A---');
        const item = provider.getTreeItem(first);
        assert.equal(item.label, '\u00a0');
        assert.equal(item.description, undefined);
        assert.equal(item.resourceUri, undefined);
        assert.equal(item.collapsibleState, vscode.TreeItemCollapsibleState.None);
        assert.equal(item.command?.command, 'orderedExplorer.toggleSplitterFold');
        assert.equal(item.iconPath, undefined);
        const named = provider.getTreeItem(second);
        assert.equal(named.label, 'ᵍʳᵒᵘᵖ ᵃ───');
        assert.equal(named.description, undefined);
        assert.equal(named.resourceUri, undefined);
        assert.equal(named.iconPath, undefined);
        assert.deepEqual(await provider.getChildren(first), []);
        assert.deepEqual(children.map(orderToken), ['a.py', first.token, 'b.py', 'nested', second.token, 'c.py']);
        const member = children[2]!;
        assert.ok(!isSplitter(member));
        assert.equal(member.parent, root);
        for (const child of children) assert.equal(await provider.getParent(child), root);
        provider.setSplitterExpanded(first, false);
        assert.deepEqual((await provider.getChildren(root)).map(orderToken), ['a.py', first.token, second.token, 'c.py']);
        assert.equal(await provider.prepareReveal(member), true);
        assert.deepEqual((await provider.getChildren(root)).map(orderToken), ['a.py', first.token, 'b.py', 'nested', second.token, 'c.py']);
        const before = (await vscode.workspace.fs.readDirectory(root.uri)).map(([name]) => name).sort();
        await reorder.moveUp([first]);
        assert.deepEqual(config.getOrder(folder, '').slice(0, 2), [first.token, 'a.py']);
        await reorder.moveDown([first]);
        assert.deepEqual(config.getOrder(folder, '').slice(0, 2), ['a.py', first.token]);
        await vscode.commands.executeCommand('orderedExplorer.revealInOrderedExplorer', member.uri);
        await reorder.removeSplitters([first]);
        assert.ok(!config.getOrder(folder, '').includes(first.token));
        assert.deepEqual((await vscode.workspace.fs.readDirectory(root.uri)).map(([name]) => name).sort(), before);
        console.log('Splitter Extension Host smoke test: PASSED (registration, real leaf TreeItems, flat sibling parentage, folding, reveal preparation, saved workspace ordering, reveal invocation and metadata-only removal).');
    } finally {
        provider.dispose();
    }
}
