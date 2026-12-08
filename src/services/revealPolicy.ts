export function mayRevealTree(
    treeViewVisible: boolean,
    allowViewActivation: boolean,
): boolean {
    return allowViewActivation || treeViewVisible;
}

export interface EditorSnapshot<Tab, Editor> {
    readonly activeTab: Tab | undefined;
    readonly tabs: readonly Tab[];
    readonly activeEditor: Editor | undefined;
    readonly tabModelReady?: boolean;
}

// Tab and text-editor notifications are separate Extension Host events.
// Coalesce a short burst before deciding whether activation was incidental.
export const AUTO_REVEAL_SETTLE_MS = 75;

export class AutoRevealCoordinator<Tab, Editor> {
    private previous: EditorSnapshot<Tab, Editor>;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private pending = false;
    private initial = false;
    private revision = 0;
    private disposed = false;

    public constructor(
        private readonly snapshot: () => EditorSnapshot<Tab, Editor>,
        private readonly reveal: (isCurrent: () => boolean) => void,
    ) {
        this.previous = snapshot();
    }

    public request(initial: boolean = false): void {
        this.revision += 1;
        this.pending = true;
        this.initial = initial;
        this.schedule();
    }

    public tabsChanged(): void {
        this.schedule();
    }

    public cancel(): void {
        this.revision += 1;
        this.pending = false;
        this.initial = false;
    }

    public dispose(): void {
        this.cancel();
        this.disposed = true;
        if (this.timer !== undefined) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
    }

    private schedule(): void {
        if (this.disposed) {
            return;
        }
        if (this.timer !== undefined) {
            clearTimeout(this.timer);
        }
        this.timer = setTimeout(() => this.flush(), AUTO_REVEAL_SETTLE_MS);
    }

    private flush(): void {
        this.timer = undefined;
        const current = this.snapshot();
        // If a text editor has already changed but the tab model still
        // describes the old editor, wait for the next tab notification.
        if (current.tabModelReady === false) {
            return;
        }
        const previous = this.previous;
        const requested = this.pending;
        const initial = this.initial;
        this.pending = false;
        this.initial = false;

        // A tab notification can arrive before its active-editor notification.
        // Keep the old active-tab identity until the text editor catches up,
        // rather than treating an incomplete transition as the new baseline.
        if (!requested
            && current.activeEditor !== undefined
            && current.activeEditor === previous.activeEditor
            && current.activeTab !== previous.activeTab) {
            return;
        }
        this.previous = current;

        if (!requested || current.activeEditor === undefined) {
            return;
        }
        if (!initial && current.activeEditor === previous.activeEditor
            && current.activeTab === previous.activeTab) {
            return;
        }

        // Closing the active tab may activate an already-open tab. In contrast,
        // opening a new file can replace a preview tab and should still reveal.
        const passiveActivation = previous.activeTab !== undefined
            && current.activeTab !== undefined
            && previous.activeTab !== current.activeTab
            && !current.tabs.includes(previous.activeTab)
            && previous.tabs.includes(current.activeTab);
        if (passiveActivation) {
            return;
        }

        const revision = this.revision;
        this.reveal(() => !this.disposed && revision === this.revision);
    }
}
