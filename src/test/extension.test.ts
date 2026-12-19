import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { extractRelatedInformation, decodeCppcheckEscapes } from '../helpers/diagnosticHelpers';
import { getPremiumCertLink } from '../util/documentation';
import { splitArgsAndResolvePaths } from '../util/path';
import { writeSuppressionToProjectFile } from '../util/files';

suite('Related information', () => {
	let dir: string;
	let sourceFile: string;

	setup(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cppcheck-related-'));
		sourceFile = path.join(dir, 'a.cpp');
		fs.writeFileSync(sourceFile, 'int main() {\n    int x;\n return x/0;\n}\n');
	});

	teardown(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	test('Extraction of related information from locations array', async () => {
		const locations = [
			{ $: { info: 'Variable x', line: '2', column: '9', file: sourceFile } },
			{ $: { info: 'Additional info', line: '3', column: '5', file: sourceFile } },
		];
		const infos = await extractRelatedInformation(locations as any);
		// Only locations beyond the 0:th location are counted as related information
		assert.strictEqual(infos.length, 2);
		// 0-indexing vs 1-indexing -> line: 3 becomes 2
		assert.strictEqual(infos[0].location.range.start.line, 2);
		// 0-indexing vs 1-indexing -> column: 5 becomes 4
		assert.strictEqual(infos[0].location.range.start.character, 4);
	});

	test('Location with column 0 is clamped to character 0', async () => {
		const locations = [
			{ $: { info: 'Primary', line: '1', column: '1', file: sourceFile } },
			{ $: { info: 'Column zero', line: '3', column: '0', file: sourceFile } },
		];
		const infos = await extractRelatedInformation(locations as any);
		assert.strictEqual(infos.length, 2);
		assert.strictEqual(infos[0].message, 'Column zero');
		assert.strictEqual(infos[0].location.range.start.line, 2);
		assert.strictEqual(infos[0].location.range.start.character, 0);
		// Range spans to end of line ' return x/0;'
		assert.strictEqual(infos[0].location.range.end.character, 12);
	});

	test('Location with missing column is clamped to character 0', async () => {
		const locations = [
			{ $: { info: 'Primary', line: '1', column: '1', file: sourceFile } },
			{ $: { info: 'No column', line: '2', file: sourceFile } },
		];
		const infos = await extractRelatedInformation(locations as any);
		assert.strictEqual(infos.length, 2);
		assert.strictEqual(infos[0].message, 'No column');
		assert.strictEqual(infos[0].location.range.start.character, 0);
	});

	test('Location with column 0 in a file that cannot be opened', async () => {
		const locations = [
			{ $: { info: 'Primary', line: '1', column: '1', file: sourceFile } },
			{ $: { info: 'Missing file', line: '1', column: '0', file: path.join(dir, 'does-not-exist.c') } },
		];
		const infos = await extractRelatedInformation(locations as any);
		assert.strictEqual(infos.length, 2);
		assert.strictEqual(infos[0].message, 'Missing file');
		assert.strictEqual(infos[0].location.range.start.character, 0);
		assert.strictEqual(infos[0].location.range.end.character, 0);
	});
 });

suite('Argument parsing', () => {
	test('Parsing paths with blank spaces correctly', () => {
		// splitArgsAndResolvePaths does args.split(" "), so a quoted path with spaces is cut into pieces.
		const result = splitArgsAndResolvePaths('--project="/tmp/my dir/compile_commands.json" --enable=all');
		assert.deepStrictEqual(result, [
			'--project=/tmp/my dir/compile_commands.json',
			'--enable=all',
		]);
	});
});

suite('Suspected bugs: writeSuppressionToProjectFile', () => {
	let dir: string;

	function writeProject(content: string): vscode.Uri {
		const file = path.join(dir, 'test.cppcheck');
		fs.writeFileSync(file, content);
		return vscode.Uri.file(file);
	}

	setup(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cppcheck-project-'));
	});

	teardown(async () => {
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
		try {
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		} catch (err) {
			// A leftover temp directory says nothing about the code under test
			console.warn(`Could not remove ${dir}:`, err);
		}
	});

	test('XML special characters in file name are escaped', async () => {
		const uri = writeProject('<?xml version="1.0"?>\n<project>\n    <paths/>\n</project>\n');
		await writeSuppressionToProjectFile(uri, 'nullPointer', 'src/a&b "c".cpp');
		const text = fs.readFileSync(uri.fsPath, 'utf8');
		assert.ok(text.includes('file="src/a&amp;b &quot;c&quot;.cpp"'), text);
	});

	for (const tag of ['<suppressions/>', '<suppressions />']) {
		test('Expands ' + tag + ' in place', async () => {
			const uri = writeProject(`<project>\n    ${tag}\n    <paths/>\n</project>\n`);
			assert.ok(await writeSuppressionToProjectFile(uri, 'nullPointer', 'a.cpp'));
			const text = fs.readFileSync(uri.fsPath, 'utf8');
			assert.strictEqual(text.match(/<suppressions\b/g)?.length, 1);
			assert.match(text, /<suppressions>\s*<suppression file="a\.cpp">nullPointer<\/suppression>\s*<\/suppressions>\s*<paths\/>/);
		});
	}

	test('Ignores a self-closing example in a comment', async () => {
		const uri = writeProject('<project>\n    <!-- <suppressions/> -->\n</project>');
		assert.ok(await writeSuppressionToProjectFile(uri, 'uninitvar'));
		const text = fs.readFileSync(uri.fsPath, 'utf8');
		assert.ok(text.includes('<!-- <suppressions/> -->'));
		assert.ok(text.includes('<suppression>uninitvar</suppression>'));
	});

	test('Adds suppressions to a single-line project', async () => {
		const uri = writeProject('<project version="1"><paths/></project>');
		assert.ok(await writeSuppressionToProjectFile(uri, 'uninitvar'));
		const text = fs.readFileSync(uri.fsPath, 'utf8');
		assert.match(text, /<paths\/>\s*<suppressions>\s*<suppression>uninitvar<\/suppression>\s*<\/suppressions>\s*<\/project>/);
	});

	test('Writing to broken project file returns false', async () => {
		const uri = writeProject('not a project file');
		const success = await writeSuppressionToProjectFile(uri, 'nullPointer');
		assert.strictEqual(success, false);
	});
});

suite('getPremiumCertLink', () => {
	const baseUrl = 'https://cmu-sei.github.io/secure-coding-standards/sei-cert-c-coding-standard/rules/';

	test('Builds the link for a typical rule', () => {
		assert.strictEqual(
			getPremiumCertLink('premium-cert-arr37-c'),
			`${baseUrl}arrays-arr/arr37-c`
		);
	});

	// One case per entry in the category map, so a typo in any slug is caught
	const categories: Array<[prefix: string, slug: string]> = [
		['arr', 'arrays-arr'],
		['str', 'characters-and-strings-str'],
		['con', 'concurrency-con'],
		['dcl', 'declarations-and-initialization-dcl'],
		['env', 'environment-env'],
		['err', 'error-handling-err'],
		['exp', 'expressions-exp'],
		['flp', 'floating-point-flp'],
		['fio', 'input-output-fio'],
		['int', 'integers-int'],
		['mem', 'memory-management-mem'],
		['win', 'microsoft-windows-win'],
		['msc', 'miscellaneous-msc'],
		['pos', 'posix-pos'],
		['pre', 'preprocessor-pre'],
		['sig', 'signals-sig'],
	];

	for (const [prefix, slug] of categories) {
		test(`Category ${prefix} maps to ${slug}`, () => {
			const rule = `${prefix}30-c`;
			assert.strictEqual(getPremiumCertLink(`premium-cert-${rule}`), `${baseUrl}${slug}/${rule}`);
		});
	}

	test('Returns an empty string for codes that are not premium CERT codes', () => {
		assert.strictEqual(getPremiumCertLink('nullPointer'), '');
		assert.strictEqual(getPremiumCertLink('premium-misra-c-2012-1.1'), '');
		assert.strictEqual(getPremiumCertLink('arr37-c'), '');
		assert.strictEqual(getPremiumCertLink(''), '');
	});

	test('Returns an empty string for an unknown category', () => {
		assert.strictEqual(getPremiumCertLink('premium-cert-xyz12-c'), '');
	});

	test('Returns an empty string when nothing follows the prefix', () => {
		assert.strictEqual(getPremiumCertLink('premium-cert-'), '');
	});

	test('Returns an empty string when the rule is too short to contain a category', () => {
		assert.strictEqual(getPremiumCertLink('premium-cert-ar'), '');
	});

	test('Category matching is case sensitive', () => {
		// Pins current behavior: cppcheck uses lower case ids, so upper case is treated as unknown
		assert.strictEqual(getPremiumCertLink('premium-cert-ARR37-C'), '');
	});

	test('CERT C++ rules do not get a link', () => {
		// The links point at the CERT C standard, and the C++ categories (e.g. ctr, oop) are not in the map
		assert.strictEqual(getPremiumCertLink('premium-cert-ctr50-cpp'), '');
	});
});

suite('decodeCppcheckEscapes', () => {
	// What cppcheck does: every byte that is not printable ASCII becomes a backslash and three octal digits
	function encodeLikeCppcheck(text: string): string {
		let encoded = '';
		for (const byte of Buffer.from(text, 'utf8')) {
			encoded += byte >= 0x20 && byte < 0x7f ? String.fromCharCode(byte) : '\\' + byte.toString(8).padStart(3, '0');
		}
		return encoded;
	}

	suite('escaped text', () => {
		test('Two, three and four byte UTF-8 sequences', () => {
			assert.strictEqual(decodeCppcheckEscapes('\\303\\244'), 'ä');
			assert.strictEqual(decodeCppcheckEscapes('\\342\\202\\254'), '€');
			assert.strictEqual(decodeCppcheckEscapes('\\360\\237\\230\\200'), '😀');
		});

		test('Escapes between ordinary text', () => {
			assert.strictEqual(decodeCppcheckEscapes('Variable \\303\\244 is not used'), 'Variable ä is not used');
		});

		test('Tab, line feed and carriage return', () => {
			assert.strictEqual(decodeCppcheckEscapes('a\\011b\\012c\\015d'), 'a\tb\nc\rd');
		});

		test('Text without escapes is returned unchanged', () => {
			assert.strictEqual(decodeCppcheckEscapes(''), '');
			assert.strictEqual(decodeCppcheckEscapes('Null pointer dereference'), 'Null pointer dereference');
		});

		test('Text that is already Unicode is not altered', () => {
			assert.strictEqual(decodeCppcheckEscapes('Größe 😀 ok'), 'Größe 😀 ok');
		});

		test('Whatever cppcheck encodes is decoded again', () => {
			for (const text of ['Größe', '日本語 path', 'emoji 😀 and €', 'tab\there', 'line1\nline2', 'C:\\dir\\ä.py']) {
				assert.strictEqual(decodeCppcheckEscapes(encodeLikeCppcheck(text)), text, text);
			}
		});
	});

	suite('literal backslashes followed by digits are kept', () => {
		test('Windows path with a year (a lone continuation byte)', () => {
			assert.strictEqual(decodeCppcheckEscapes('C:\\work\\2024\\src\\misra.py'), 'C:\\work\\2024\\src\\misra.py');
		});

		test('Windows path with digits that are printable ASCII', () => {
			assert.strictEqual(decodeCppcheckEscapes('C:\\100files'), 'C:\\100files');
			assert.strictEqual(decodeCppcheckEscapes('C:\\101\\102'), 'C:\\101\\102');
		});

		test('Digits that cannot be a byte (first digit above 3)', () => {
			assert.strictEqual(decodeCppcheckEscapes('C:\\500\\777'), 'C:\\500\\777');
		});

		test('Numbered folders that look like control characters', () => {
			assert.strictEqual(decodeCppcheckEscapes('C:\\project\\001\\src'), 'C:\\project\\001\\src');
			assert.strictEqual(decodeCppcheckEscapes('C:\\project\\033\\177'), 'C:\\project\\033\\177');
		});

		test('Incomplete or invalid UTF-8 is left as it is', () => {
			assert.strictEqual(decodeCppcheckEscapes('abc\\303'), 'abc\\303');       // truncated
			assert.strictEqual(decodeCppcheckEscapes('\\303x'), '\\303x');           // not followed by a continuation byte
			assert.strictEqual(decodeCppcheckEscapes('\\300\\200'), '\\300\\200');   // overlong encoding
			assert.strictEqual(decodeCppcheckEscapes('\\355\\240\\200'), '\\355\\240\\200'); // surrogate
		});

		test('A path with a year followed by a real escape', () => {
			assert.strictEqual(decodeCppcheckEscapes('C:\\2024\\x \\303\\244'), 'C:\\2024\\x ä');
		});
	});

	test('Known limitation: components that spell out a valid UTF-8 sequence cannot be told apart from an escape', () => {
		// C:\303\244 is both a path with the folders 303 and 244 and the escaped form of ä
		assert.strictEqual(decodeCppcheckEscapes('C:\\303\\244'), 'C:ä');
	});
});