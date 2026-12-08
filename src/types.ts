import * as vscode from 'vscode';

export type FallbackSort = 'default' | 'mixed' | 'filesFirst' | 'type' | 'modified';
export type SplitterRenderingMethod = 'method1' | 'method2';
export type SplitterFontSize = 'normal' | 'small' | 'tiny';

export interface RootOrderConfig {
    readonly order: readonly string[];
    readonly directoryOrder: Readonly<Record<string, readonly string[]>>;
}

export interface ExplorerConfig extends RootOrderConfig {
    readonly fallbackSort: FallbackSort;
    readonly autoReveal: boolean;
    readonly showExcludedFiles: boolean;
    readonly confirmTrashDelete: boolean;
    readonly confirmPermanentDelete: boolean;
    readonly followSymlinks: boolean;
    readonly showSplitters: boolean;
    readonly showSplitterItemCount: boolean;
    readonly showSplitterIndicator: boolean;
    readonly collapseSplittersOnCollapseAll: boolean;
    readonly allowSplitterDragAndDrop: boolean;
    readonly splitterRenderingMethod: SplitterRenderingMethod;
    readonly splitterMethod2FontSize: SplitterFontSize;
    readonly includeSplittersInClipboard: boolean;
}

export interface MultiRootOrderConfig {
    readonly order?: readonly string[];
    readonly directoryOrder?: Readonly<Record<string, readonly string[]>>;
}

export interface ClipboardState {
    readonly uris: readonly vscode.Uri[];
    readonly cut: boolean;
}

export interface StaleOrderReport {
    readonly removed: readonly string[];
    readonly retained: readonly string[];
}
