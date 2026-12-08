# Known limitations

## Separate Explorer view

The extension contributes `orderedExplorer.files` inside the standard Explorer container. It cannot replace the private built-in view ID `workbench.explorer.fileView` through supported APIs.

Hide the original **Folders** view to use Ordered Explorer as the primary tree.

## Blank-space double-click events

The stable `TreeView` API does not expose pointer or double-click events for completely blank whitespace. Commands on collapsible root rows are also not reliable for this gesture. Ordered Explorer does not add a synthetic creation row; use the New File toolbar or context-menu command instead.

## Rename user interface

Rename uses `showInputBox`. VS Code does not expose the built-in Explorer's inline editable tree row.

## Drag placement

The public drag/drop API reports the target tree item but not whether the pointer is above or below its midpoint. Ordered Explorer uses deterministic semantics:

- Drop on a file in the same directory: place dragged items before that file.
- Drop on a directory: move dragged items into that directory.
- Drop a resource on a splitter: place it immediately after that boundary, moving it to the splitter's physical directory if necessary.
- With `orderedExplorer.splitters.allowDragAndDrop` enabled, drop a splitter onto a sibling to move the boundary before that sibling. Splitters cannot be dragged to a different physical directory. By default, splitter-originated moves (including mixed selections) are blocked in Ordered Explorer. The native API cannot disable per-item drag gestures or their visual feedback, nor control other views' handling of host-generated drag metadata.
- Use Place Before/After commands for explicit placement.

## Splitter presentation

The stable TreeView API does not expose custom row heights, CSS, width-responsive
horizontal rules, or per-row double-click events. Splitters are flat leaf rows;
folding hides sibling ranges without indenting them. An optional chevron
(off by default) is an icon, not a native expansion twistie. Method 1 uses
the native description renderer (90% font size and 0.5em left margin in
VS Code 1.144.0) with a zero-width primary label. Method 2 (default) uses
primary labels without additional description spacing before the name.
Method 2's normal, small and tiny presets change glyph appearance only,
not actual font size. The tiny preset (default) uses raised modifier letters
where available, with small-cap fallback. Both compact presets use superscript
ASCII digits because Unicode has no separate small-cap digit set. Glyph
proportions and fallback fonts vary; non-ASCII characters, combining sequences
and divider lines are not substituted. Both methods retain original accessible names and
tooltips, but name-based tree navigation may not match the original spelling
unless Method 2 uses normal size. Neither method creates a synthetic URI
or an invisible icon. All rows retain
the Workbench's fixed height. Row activation follows the Workbench's
`workbench.list.openMode` setting (single or double click); no global preference
is changed. The context-menu toggle and keyboard activation work independently
of mouse preference. Empty boundaries remain visible and hyphen runs are
rendered as text-based horizontal lines.

## Compact folders and file nesting

Ordered Explorer does not compress one-child folder chains or apply `explorer.fileNesting.patterns`. Implementing these in a custom tree is possible, but it changes parentage, selection, operation targets and reveal behavior. They are intentionally excluded until they can be added without weakening file-operation correctness.

## Extension-managed clipboard

Cut/copy/paste state belongs to Ordered Explorer. It does not read the private clipboard state of the built-in Explorer.

## External rename inference

Native VS Code rename/delete events synchronize tracked order metadata, as do
extension-driven operations. Filesystem watchers report create/delete/change.
A rename performed outside VS Code (for example in a terminal) may appear as
delete plus create, so the old order entry can become stale. Such stale names
do not affect rendering. Editing the ordering arrays directly can remove them.

## Workspace setting location

For a saved `.code-workspace`, settings are written to that workspace file. For a single folder opened without a saved workspace, VS Code writes workspace settings to `.vscode/settings.json` because no `.code-workspace` file exists.
