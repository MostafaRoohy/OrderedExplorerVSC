import * as vscode from 'vscode';
import { ExplorerNode, SplitterNode, isSplitter, orderToken, type TreeNode } from '../explorer/node';
import { OrderedExplorerProvider } from '../explorer/provider';
import { OrderConfigurationService } from './config';
import { createSplitter, parseSplitter, placeTokens, sectionTokens, splitterToken } from './splitter';

type Direction = 'up' | 'down' | 'top' | 'bottom';

export class ReorderService {
    public constructor(
        private readonly provider: OrderedExplorerProvider,
        private readonly configuration: OrderConfigurationService,
    ) {}

    public moveUp(nodes: readonly TreeNode[]): Promise<void> { return this.moveBlock(nodes, 'up'); }
    public moveDown(nodes: readonly TreeNode[]): Promise<void> { return this.moveBlock(nodes, 'down'); }
    public moveToTop(nodes: readonly TreeNode[]): Promise<void> { return this.moveBlock(nodes, 'top'); }
    public moveToBottom(nodes: readonly TreeNode[]): Promise<void> { return this.moveBlock(nodes, 'bottom'); }
    public placeBefore(nodes: readonly TreeNode[]): Promise<void> { return this.placeRelative(nodes, false); }
    public placeAfter(nodes: readonly TreeNode[]): Promise<void> { return this.placeRelative(nodes, true); }

    public placeBeforeTarget(nodes: readonly TreeNode[], target: TreeNode): Promise<void> {
        return this.placeAtTarget(nodes, target, false);
    }

    public placeAfterTarget(nodes: readonly TreeNode[], target: TreeNode): Promise<void> {
        return this.placeAtTarget(nodes, target, true);
    }

    private placeAtTarget(nodes: readonly TreeNode[], target: TreeNode, after: boolean): Promise<void> {
        return this.enqueue(async () => {
            const parent = this.sameParent(nodes);
            if (!parent || target.parent?.id !== parent.id) return;
            const order = await this.provider.getEditableOrder(parent);
            const selected = this.currentTokens(order, nodes);
            const anchor = this.currentTokens(order, [target])[0];
            if (anchor) await this.saveOrder(parent, order, placeTokens(order, selected, anchor, after));
        });
    }

    public removeCustomPosition(nodes: readonly ExplorerNode[]): Promise<void> {
        return this.enqueue(async () => {
            const parent = this.sameParent(nodes);
            if (!parent) return;
            const names = new Set(nodes.map(orderToken));
            const order = this.configuration.getOrder(parent.workspaceFolder, parent.relativePath);
            await this.saveOrder(parent, order, order.filter((token) => !names.has(token)));
        });
    }

    public async addSplitter(target: TreeNode | undefined, where: 'above' | 'below' | 'inside'): Promise<SplitterNode | undefined> {
        const parent = where === 'inside'
            ? (target && !isSplitter(target) && target.isDirectory ? target : undefined)
            : target?.parent;
        if (!parent) {
            void vscode.window.showInformationMessage('Select a folder or a sibling item to add a splitter.');
            return;
        }
        const name = await vscode.window.showInputBox({
            title: 'Add Splitter',
            prompt: 'Leave blank for whitespace, use --- for a line, or enter any label.',
            placeHolder: 'Group A ---',
        });
        if (name === undefined) return;
        const token = createSplitter(name);
        return this.enqueue(async () => {
            const order = await this.provider.getEditableOrder(parent);
            const next = [...order];
            if (where === 'inside') {
                next.unshift(token);
            } else {
                const anchor = this.currentTokens(order, [target!])[0];
                if (!anchor) return undefined;
                next.splice(next.indexOf(anchor) + (where === 'below' ? 1 : 0), 0, token);
            }
            await this.saveOrder(parent, order, next);
            return new SplitterNode(parent, parseSplitter(token)!);
        });
    }

    public async renameSplitter(node: SplitterNode): Promise<void> {
        const name = await vscode.window.showInputBox({
            title: 'Rename Splitter', value: node.name,
            prompt: 'The label is optional. Three or more hyphens become a horizontal line.',
        });
        if (name === undefined) return;
        await this.enqueue(async () => {
            const parent = node.parent;
            const order = this.configuration.getOrder(parent.workspaceFolder, parent.relativePath);
            const next = order.map((token) => parseSplitter(token)?.id === node.spec.id
                ? splitterToken({ id: node.spec.id, name }) : token);
            await this.saveOrder(parent, order, next);
        });
    }

    public removeSplitters(nodes: readonly SplitterNode[]): Promise<void> {
        return this.enqueue(async () => {
            const groups = new Map<string, SplitterNode[]>();
            for (const node of nodes) {
                const group = groups.get(node.parent.id) ?? [];
                group.push(node);
                groups.set(node.parent.id, group);
            }
            for (const group of groups.values()) {
                const parent = group[0]!.parent;
                const ids = new Set(group.map((node) => node.spec.id));
                const order = this.configuration.getOrder(parent.workspaceFolder, parent.relativePath);
                await this.saveOrder(parent, order, order.filter((token) => {
                    const spec = parseSplitter(token);
                    return !spec || !ids.has(spec.id);
                }));
                for (const node of group) this.provider.setSplitterExpanded(node, true);
            }
        });
    }

    public moveSection(node: SplitterNode, direction: 'up' | 'down'): Promise<void> {
        return this.enqueue(async () => {
            const parent = node.parent;
            const order = await this.provider.getEditableOrder(parent);
            const token = this.currentTokens(order, [node])[0];
            if (!token) return;
            const boundaries = order.filter((entry) => parseSplitter(entry));
            const neighbor = boundaries[boundaries.indexOf(token) + (direction === 'up' ? -1 : 1)];
            if (!neighbor) return;
            const section = sectionTokens(order, token);
            const anchor = direction === 'up' ? neighbor : sectionTokens(order, neighbor).at(-1)!;
            await this.saveOrder(parent, order, placeTokens(order, section, anchor, direction === 'down'));
        });
    }

    private moveBlock(nodes: readonly TreeNode[], direction: Direction): Promise<void> {
        return this.enqueue(async () => {
            const parent = this.sameParent(nodes);
            if (!parent) {
                if (nodes.length) void vscode.window.showInformationMessage('Selected items must share the same physical parent folder.');
                return;
            }
            const order = await this.provider.getEditableOrder(parent);
            const selected = this.currentTokens(order, nodes);
            const chosen = new Set(selected);
            const rows = (await this.provider.getVisibleOrderRows(parent)).map(orderToken).filter((token) => order.includes(token));
            if (!selected.length) return;
            const first = rows.findIndex((token) => chosen.has(token));
            const remaining = rows.filter((token) => !chosen.has(token));
            if (first < 0 || !remaining.length) return;
            // Moves operate on the flattened logical directory, including
            // boundaries (even when a section is collapsed).
            const anchor = direction === 'top' ? remaining[0]
                : direction === 'bottom' ? remaining.at(-1)
                    : direction === 'up' ? remaining[first - 1] : remaining[first];
            if (!anchor) return;
            await this.saveOrder(parent, order, placeTokens(order, selected, anchor, direction === 'down' || direction === 'bottom'));
        });
    }

    private async placeRelative(nodes: readonly TreeNode[], after: boolean): Promise<void> {
        const parent = this.sameParent(nodes);
        if (!parent) return;
        const ids = new Set(nodes.map((node) => node.id));
        const choices = (await this.provider.getVisibleOrderRows(parent)).filter((node) => !ids.has(node.id)).map((node, index) => ({
            label: node.name || '(unnamed splitter)',
            ...(isSplitter(node) ? { description: `Splitter · position ${index + 1}` } : {}),
            node,
        }));
        const chosen = await vscode.window.showQuickPick(choices, {
            title: after ? 'Place After' : 'Place Before', placeHolder: 'Select the anchor item',
        });
        if (chosen) await this.placeAtTarget(nodes, chosen.node, after);
    }

    private currentTokens(order: readonly string[], nodes: readonly TreeNode[]): string[] {
        const ids = new Set(nodes.filter(isSplitter).map((node) => node.spec.id));
        const names = new Set(nodes.filter((node): node is ExplorerNode => !isSplitter(node)).map(orderToken));
        return order.filter((token) => {
            const spec = parseSplitter(token);
            return spec ? ids.has(spec.id) : token !== '*' && names.has(token);
        });
    }

    private async saveOrder(parent: ExplorerNode, previous: readonly string[], next: readonly string[]): Promise<void> {
        if (previous.length === next.length && previous.every((token, index) => token === next[index])) return;
        await this.configuration.updateOrder(parent.workspaceFolder, parent.relativePath, next);
        // The ordering may change which sibling ranges are folded. Refresh
        // the layout without changing any resource's physical parent.
        this.provider.refresh();
    }

    private sameParent(nodes: readonly TreeNode[]): ExplorerNode | undefined {
        const parent = nodes[0]?.parent;
        return parent && nodes.every((node) => node.parent?.id === parent.id) ? parent : undefined;
    }

    private enqueue<T>(operation: () => Promise<T>): Promise<T> {
        return this.configuration.mutate(operation);
    }
}
