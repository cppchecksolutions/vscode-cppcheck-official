import * as assert from 'assert';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import * as fs from 'fs';
import { findWorkspaceRoot, looksLikePath, resolvePath, splitArgsAndResolvePaths } from '../util/path';
import { getBuildDirectory } from '../util/files';
import { parseArgumentList } from '../helpers/settingsHelpers';
import { isReportedFile, normalizePathForComparison } from '../util/path';

suite('Path helpers', () => {
	suite('looksLikePath', () => {
		test('Strings with a forward slash', () => {
			assert.strictEqual(looksLikePath('src/main.cpp'), true);
			assert.strictEqual(looksLikePath('/usr/include'), true);
			assert.strictEqual(looksLikePath('build/'), true);
			assert.strictEqual(looksLikePath('~/project'), true);
		});

		test('Strings with a backslash', () => {
			assert.strictEqual(looksLikePath('src\\main.cpp'), true);
			assert.strictEqual(looksLikePath('C:\\project'), true);
		});

		test('Strings starting with a dot', () => {
			assert.strictEqual(looksLikePath('.'), true);
			assert.strictEqual(looksLikePath('..'), true);
			assert.strictEqual(looksLikePath('./build'), true);
			assert.strictEqual(looksLikePath('.hidden'), true);
		});

		test('File names with an extension', () => {
			assert.strictEqual(looksLikePath('main.cpp'), true);
			assert.strictEqual(looksLikePath('compile_commands.json'), true);
			assert.strictEqual(looksLikePath('archive.tar.gz'), true);
		});

		test('Plain option values are not paths', () => {
			for (const arg of ['all', 'style', 'c++17', 'unusedFunction', 'exhaustive', 'unix64', '4', '']) {
				assert.strictEqual(looksLikePath(arg), false, `"${arg}" should not look like a path`);
			}
		});

		test('Whole option flags are not paths', () => {
			for (const arg of ['--enable=all', '--inline-suppr', '--std=c++17', '-j4', '-DFOO', '--max-configs=12']) {
				assert.strictEqual(looksLikePath(arg), false, `"${arg}" should not look like a path`);
			}
		});

		test('Dots inside a value count as a file extension (pins current behavior)', () => {
			// These are false positives if the function is applied to values such as defines, versions and regexes.
			// Whether that matters depends on how the caller uses it.
			assert.strictEqual(looksLikePath('-DVERSION=1.2'), true);
			assert.strictEqual(looksLikePath('--rule=.+'), true);
		});

		test('A trailing dot is not an extension', () => {
			assert.strictEqual(looksLikePath('main.'), false);
		});
	});

	suite('findWorkspaceRoot', () => {
		test('Returns the first workspace folder, or the current directory when none is open', () => {
			const folders = vscode.workspace.workspaceFolders;
			const expected = folders && folders.length > 0 ? folders[0].uri.fsPath : process.cwd();
			assert.strictEqual(findWorkspaceRoot(), expected);
		});

		test('Result is a non-empty absolute path', () => {
			const root = findWorkspaceRoot();
			assert.ok(root.length > 0);
			assert.ok(path.isAbsolute(root));
		});
	});

	suite('resolvePath', () => {
		const root = () => findWorkspaceRoot();
		// Compares paths after normalization, so mixed separators on Windows do not matter
		const assertSamePath = (actual: string, expected: string) =>
			assert.strictEqual(path.normalize(actual), path.normalize(expected));

		test('Absolute paths are returned unchanged', () => {
			const absolute = path.join(os.tmpdir(), 'some', 'file.txt');
			assert.strictEqual(resolvePath(absolute), absolute);
		});

		test('${workspaceFolder} alone is the workspace root', () => {
			assertSamePath(resolvePath('${workspaceFolder}'), root());
		});

		test('${workspaceFolder} prefix is expanded', () => {
			assertSamePath(resolvePath('${workspaceFolder}/build/compile_commands.json'), path.join(root(), 'build', 'compile_commands.json'));
		});

		test('~ is expanded to the home directory', () => {
			assertSamePath(resolvePath('~'), os.homedir());
			assertSamePath(resolvePath('~/projects/app'), path.join(os.homedir(), 'projects', 'app'));
		});

		test('./ paths are resolved against the workspace root', () => {
			assertSamePath(resolvePath('./src/main.cpp'), path.join(root(), 'src', 'main.cpp'));
		});

		test('../ paths are resolved against the workspace root', () => {
			assertSamePath(resolvePath('../shared/lib.h'), path.resolve(root(), '..', 'shared', 'lib.h'));
		});

		test('Bare relative paths are treated as relative to the workspace root', () => {
			assertSamePath(resolvePath('src/main.cpp'), path.join(root(), 'src', 'main.cpp'));
			assertSamePath(resolvePath('compile_commands.json'), path.join(root(), 'compile_commands.json'));
		});

		test('. and .. alone are resolved against the workspace root', () => {
			assertSamePath(resolvePath('.'), root());
			assertSamePath(resolvePath('..'), path.resolve(root(), '..'));
		});

		test('Empty string resolves to the workspace root', () => {
			assertSamePath(resolvePath(''), root());
		});

		test('.. segments inside the path are normalized', () => {
			assertSamePath(resolvePath('src/../include/a.h'), path.join(root(), 'include', 'a.h'));
		});

		test('The result is always absolute', () => {
			for (const input of ['a', './a', '../a', '~/a', '${workspaceFolder}/a', '']) {
				assert.ok(path.isAbsolute(resolvePath(input)), `"${input}" did not resolve to an absolute path`);
			}
		});
	});
});

suite('getBuildDirectory', () => {
	let dir: string;
	const normalized = (p: string) => process.platform === 'win32' ? path.normalize(p).toLowerCase() : path.normalize(p);

	function writeProject(body: string, name = 'project.cppcheck') {
		const file = path.join(dir, name);
		fs.writeFileSync(file, `<?xml version="1.0"?>\n<project version="1">\n${body}\n</project>\n`);
		return file;
	}

	setup(() => {
		dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cppcheck-builddir-')));
	});

	teardown(() => {
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	});

	test('The command line option is used', async () => {
		const build = path.join(dir, 'build');
		assert.strictEqual(await getBuildDirectory(['--enable=all', `--cppcheck-build-dir=${build}`]), normalized(build));
	});

	test('A quoted option value is unquoted', async () => {
		const build = path.join(dir, 'build');
		assert.strictEqual(await getBuildDirectory([`--cppcheck-build-dir="${build}"`]), normalized(build));
	});

	test('A relative option value is resolved against the workspace root, like cppcheck does', async () => {
		// getBuildDirectory takes the arguments as cppcheck gets them, so the resolving happens before it
		const args = splitArgsAndResolvePaths('--cppcheck-build-dir=cppcheck-build');
		assert.strictEqual(
			await getBuildDirectory(args),
			normalized(path.resolve(findWorkspaceRoot(), 'cppcheck-build'))
		);
	});

	test('No build directory', async () => {
		assert.strictEqual(await getBuildDirectory(['--enable=all']), undefined);
		assert.strictEqual(await getBuildDirectory(['--cppcheck-build-dir=']), undefined);
		assert.strictEqual(await getBuildDirectory(['--project=compile_commands.json'], path.join(dir, 'compile_commands.json')), undefined);
	});

	test('<builddir> of a .cppcheck project is resolved against the project file', async () => {
		const project = writeProject('    <builddir>cppcheck-build</builddir>');
		assert.strictEqual(await getBuildDirectory([`--project=${project}`], project), normalized(path.join(dir, 'cppcheck-build')));
	});

	test('Absolute <builddir>', async () => {
		const build = path.join(dir, 'elsewhere');
		const project = writeProject(`    <builddir>${build}</builddir>`);
		assert.strictEqual(await getBuildDirectory([`--project=${project}`], project), normalized(build));
	});

	test('.cppcheck project without <builddir>, with broken XML, or missing', async () => {
		const without = writeProject('    <paths><dir name="."/></paths>', 'a.cppcheck');
		const broken = path.join(dir, 'b.cppcheck');
		fs.writeFileSync(broken, '<project><builddir>build');
		assert.strictEqual(await getBuildDirectory([], without), undefined);
		assert.strictEqual(await getBuildDirectory([], broken), undefined);
		assert.strictEqual(await getBuildDirectory([], path.join(dir, 'missing.cppcheck')), undefined);
	});

	test('The command line option wins over the project file', async () => {
		const project = writeProject('    <builddir>from-project</builddir>');
		const build = path.join(dir, 'from-option');
		assert.strictEqual(await getBuildDirectory([`--cppcheck-build-dir=${build}`], project), normalized(build));
	});

	test('Quoted Windows paths that end in a backslash keep it, one or several', () => {
		assert.deepStrictEqual(parseArgumentList('["-IC:\\inc\\"]'), ['-IC:\\inc\\']);
		assert.deepStrictEqual(parseArgumentList('["-IC:\\inc\\", "-IC:\\lib\\"]'), ['-IC:\\inc\\', '-IC:\\lib\\']);
		// Items separated by spaces, which has always worked
		assert.deepStrictEqual(parseArgumentList('["-IC:\\inc\\" "-IC:\\lib\\"]'), ['-IC:\\inc\\', '-IC:\\lib\\']);
		assert.deepStrictEqual(
			parseArgumentList('["-IC:\\inc\\", "-IC:\\lib\\", --inline-suppr]'),
			['-IC:\\inc\\', '-IC:\\lib\\', '--inline-suppr']
		);
		// A quote that starts in the middle of an item
		assert.deepStrictEqual(parseArgumentList('[-I"C:\\my inc\\"]'), ['-IC:\\my inc\\']);
		// Without quotes
		assert.deepStrictEqual(parseArgumentList('[-IC:\\inc\\, -IC:\\lib\\]'), ['-IC:\\inc\\', '-IC:\\lib\\']);
	});

	test('A path that ends in a backslash together with an escaped quote', () => {
		assert.deepStrictEqual(parseArgumentList(String.raw`["-IC:\inc\", "-DX=\"1\""]`.replace('\\inc\\"', '\\inc\\\\"').replace('\\\\"', '\\"')), ['-IC:\\inc\\', '-DX="1"']);
	});
});

suite('isReportedFile', () => {
	const base = '/w';
	const doc = '/w/src/foobar.c';

	test('A path that only ends in the same characters is a different file', () => {
		assert.strictEqual(isReportedFile('bar.c', doc, base), false);
		assert.strictEqual(isReportedFile('src/bar.c', doc, base), false);
		assert.strictEqual(isReportedFile('oobar.c', doc, base), false);
		assert.strictEqual(isReportedFile('rc/foobar.c', doc, base), false);
	});

	test('The same file in every form cppcheck can print it', () => {
		assert.strictEqual(isReportedFile('/w/src/foobar.c', doc, base), true);
		assert.strictEqual(isReportedFile('src/foobar.c', doc, base), true);
		assert.strictEqual(isReportedFile('./src/foobar.c', doc, base), true);
		assert.strictEqual(isReportedFile('src/../src/foobar.c', doc, base), true);
		assert.strictEqual(isReportedFile('src\\foobar.c', doc, base), true);
		assert.strictEqual(isReportedFile('/w/src/foobar.c/', doc, base), true);
		// Only the name of the file
		assert.strictEqual(isReportedFile('foobar.c', doc, base), true);
	});

	test('A different absolute path is a different file', () => {
		assert.strictEqual(isReportedFile('/w/src/bar.c', doc, base), false);
		assert.strictEqual(isReportedFile('/other/src/foobar.c', doc, base), false);
	});

	test('A relative path that ends the same way, whatever it is relative to', () => {
		assert.strictEqual(isReportedFile('src/foobar.c', '/other/src/foobar.c', base), true);
	});

	test('Nothing useful to compare', () => {
		assert.strictEqual(isReportedFile('', doc, base), false);
		assert.strictEqual(isReportedFile('  ', doc, base), false);
		assert.strictEqual(isReportedFile('0', doc, base), false);
	});

	test('Windows paths: backslashes and forward slashes are the same', () => {
		assert.strictEqual(isReportedFile('C:/w/src/a.c', 'C:\\w\\src\\a.c', 'C:\\w'), true);
		assert.strictEqual(isReportedFile('src/a.c', 'C:\\w\\src\\a.c', 'C:\\w'), true);
		assert.strictEqual(isReportedFile('C:/w/src/b.c', 'C:\\w\\src\\a.c', 'C:\\w'), false);
	});

	test('Case only counts where the file system is case sensitive', () => {
		const sameOnThisPlatform = process.platform === 'win32';
		assert.strictEqual(isReportedFile('/w/src/Foobar.c', doc, base), sameOnThisPlatform);
		assert.strictEqual(isReportedFile('c:/w/src/a.c', 'C:\\w\\src\\a.c', 'C:\\w'), sameOnThisPlatform);
	});

	test('normalizePathForComparison', () => {
		assert.strictEqual(normalizePathForComparison('a\\b\\..\\c/./d'), 'a/c/d');
	});
});