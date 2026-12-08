import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    AUTO_REVEAL_SETTLE_MS,
    AutoRevealCoordinator,
    mayRevealTree,
    type EditorSnapshot,
} from '../src/services/revealPolicy';

describe('mayRevealTree', () => {
    it('allows automatic reveal while Ordered Explorer is visible', () => {
        expect(mayRevealTree(true, false)).toBe(true);
    });

    it('blocks automatic reveal while Ordered Explorer is hidden', () => {
        expect(mayRevealTree(false, false)).toBe(false);
    });

    it('allows an explicit reveal command to activate the view', () => {
        expect(mayRevealTree(false, true)).toBe(true);
    });
});

describe('AutoRevealCoordinator', () => {
    const first = 'reorder.ts';
    const second = 'Project_Something.code-workspace';
    const third = 'config.ts';

    let snapshot: EditorSnapshot<string, string>;
    let reveal: ReturnType<typeof vi.fn<(isCurrent: () => boolean) => void>>;
    let coordinator: AutoRevealCoordinator<string, string>;

    function settle(): void {
        vi.advanceTimersByTime(AUTO_REVEAL_SETTLE_MS);
    }

    beforeEach(() => {
        vi.useFakeTimers();
        snapshot = { activeTab: second, tabs: [first, second], activeEditor: second };
        reveal = vi.fn<(isCurrent: () => boolean) => void>();
        coordinator = new AutoRevealCoordinator(() => snapshot, reveal);
    });

    afterEach(() => {
        coordinator.dispose();
        vi.useRealTimers();
    });

    it('does not reveal a previously open file when the active tab closes (editor event first)', () => {
        snapshot = { ...snapshot, activeEditor: first };
        coordinator.request();
        snapshot = { activeTab: first, tabs: [first], activeEditor: first };
        coordinator.tabsChanged();
        settle();
        expect(reveal).not.toHaveBeenCalled();
    });

    it('does not reveal a previously open file when the active tab closes (tab event first)', () => {
        snapshot = { activeTab: first, tabs: [first], activeEditor: second };
        coordinator.tabsChanged();
        settle();
        snapshot = { ...snapshot, activeEditor: first };
        coordinator.request();
        settle();
        expect(reveal).not.toHaveBeenCalled();
    });

    it('waits for a delayed tab model instead of revealing an incidental editor', () => {
        snapshot = { ...snapshot, activeEditor: first, tabModelReady: false };
        coordinator.request();
        settle();
        expect(reveal).not.toHaveBeenCalled();

        snapshot = { activeTab: first, tabs: [first], activeEditor: first };
        coordinator.tabsChanged();
        settle();
        expect(reveal).not.toHaveBeenCalled();
    });

    it('still reveals a deliberate navigation after a delayed tab model catches up', () => {
        snapshot = { ...snapshot, activeEditor: first, tabModelReady: false };
        coordinator.request();
        settle();
        expect(reveal).not.toHaveBeenCalled();

        snapshot = { activeTab: first, tabs: [first, second], activeEditor: first };
        coordinator.tabsChanged();
        settle();
        expect(reveal).toHaveBeenCalledTimes(1);
    });

    it('preserves collapse when the active editor group closes', () => {
        snapshot = { activeTab: first, tabs: [first], activeEditor: first };
        coordinator.tabsChanged();
        coordinator.request();
        settle();
        expect(reveal).not.toHaveBeenCalled();
    });

    it('still reveals when intentionally switching between open tabs', () => {
        snapshot = { activeTab: first, tabs: [first, second], activeEditor: first };
        coordinator.tabsChanged();
        coordinator.request();
        settle();
        expect(reveal).toHaveBeenCalledTimes(1);
    });

    it('still reveals a new file replacing the previous preview tab', () => {
        snapshot = { activeTab: third, tabs: [first, third], activeEditor: third };
        coordinator.tabsChanged();
        coordinator.request();
        settle();
        expect(reveal).toHaveBeenCalledTimes(1);
    });

    it('does not confuse closing an inactive tab with closing the active tab', () => {
        snapshot = { activeTab: second, tabs: [first, second, third], activeEditor: second };
        coordinator.tabsChanged();
        settle();
        snapshot = { activeTab: first, tabs: [first, second], activeEditor: first };
        coordinator.request();
        coordinator.tabsChanged();
        settle();
        expect(reveal).toHaveBeenCalledTimes(1);
    });

    it('resumes normal auto-reveal after suppressing a close-triggered transition', () => {
        snapshot = { activeTab: first, tabs: [first], activeEditor: first };
        coordinator.request();
        coordinator.tabsChanged();
        settle();
        expect(reveal).not.toHaveBeenCalled();

        snapshot = { activeTab: third, tabs: [first, third], activeEditor: third };
        coordinator.request();
        coordinator.tabsChanged();
        settle();
        expect(reveal).toHaveBeenCalledTimes(1);
    });

    it('does not reveal when the last editor closes', () => {
        snapshot = { activeTab: undefined, tabs: [], activeEditor: undefined };
        coordinator.request();
        coordinator.tabsChanged();
        settle();
        expect(reveal).not.toHaveBeenCalled();
    });

    it('does not reveal if the user collapses the tree before the request settles', () => {
        snapshot = { activeTab: first, tabs: [first, second], activeEditor: first };
        coordinator.request();
        coordinator.cancel();
        settle();
        expect(reveal).not.toHaveBeenCalled();
    });

    it('invalidates an in-flight reveal when the active editor changes or the tree is collapsed', () => {
        coordinator.request(true);
        settle();
        const isCurrent = reveal.mock.calls[0]![0];
        expect(isCurrent()).toBe(true);
        coordinator.request();
        expect(isCurrent()).toBe(false);
        coordinator.cancel();
        settle();
        expect(reveal).toHaveBeenCalledTimes(1);
    });

    it('preserves startup auto-reveal for an existing active editor', () => {
        coordinator.request(true);
        settle();
        expect(reveal).toHaveBeenCalledTimes(1);
    });

    it('disposes pending timers without revealing', () => {
        coordinator.request(true);
        coordinator.dispose();
        settle();
        expect(reveal).not.toHaveBeenCalled();
    });
});
