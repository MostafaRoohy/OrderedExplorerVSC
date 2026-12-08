import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { runTests } from '@vscode/test-electron';

const root = path.dirname(fileURLToPath(import.meta.url));
const executable = process.env.VSCODE_EXECUTABLE_PATH;
if (!executable) throw new Error('Set VSCODE_EXECUTABLE_PATH to the installed VS Code executable (not its shell CLI).');
const temporary = await mkdtemp(path.join(tmpdir(), 'ordered-explorer-splitter-test-'));
try {
    const fixture = path.join(temporary, 'splitter-host-fixture');
    await mkdir(path.join(fixture, 'nested'), { recursive: true });
    for (const file of ['a.py', 'b.py', 'c.py', 'nested/item.py']) await writeFile(path.join(fixture, file), 'pass\n');
    const workspace = path.join(temporary, 'fixture.code-workspace');
    await writeFile(workspace, JSON.stringify({ folders: [{ path: fixture }], settings: {
        'orderedExplorer.order': ['a.py', '// [first]', 'b.py', 'nested', '// [second] Group A---', 'c.py', '*'],
        'orderedExplorer.autoReveal': false,
        'workbench.startupEditor': 'none',
        'telemetry.telemetryLevel': 'off',
    } }, null, 2));
    const harness = path.join(temporary, 'splitterHost.js');
    await build({ entryPoints: [path.join(root, 'test/integration/splitterHost.ts')], outfile: harness,
        platform: 'node', target: 'node20', format: 'cjs', bundle: true, external: ['vscode'] });
    await runTests({ vscodeExecutablePath: executable, extensionDevelopmentPath: root, extensionTestsPath: harness,
        launchArgs: [workspace, '--user-data-dir', path.join(temporary, 'profile'), '--extensions-dir', path.join(temporary, 'extensions'),
            '--disable-extensions', '--disable-gpu', '--disable-telemetry', ...(process.env.VSCODE_HEADLESS === '1' ? ['--ozone-platform=headless'] : [])] });
} finally {
    await rm(temporary, { recursive: true, force: true });
}
