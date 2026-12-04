import * as assert from 'assert';
import { BuildDirLocks } from '../util/buildDirLocks';

suite('BuildDirLocks', () => {
	const settle = () => new Promise(resolve => setImmediate(resolve));

	test('A second holder waits until the first one releases', async () => {
		const locks = new BuildDirLocks();
		const log: string[] = [];
		const releaseFirst = await locks.acquire('build');
		const second = locks.acquire('build').then(release => { log.push('second'); return release; });
		await settle();
		assert.deepStrictEqual(log, []);

		releaseFirst();
		const releaseSecond = await second;
		assert.deepStrictEqual(log, ['second']);
		releaseSecond();
	});

	test('Holders are served in the order they asked', async () => {
		const locks = new BuildDirLocks();
		const order: number[] = [];
		const release0 = await locks.acquire('build');
		const holders = [1, 2, 3].map(n => locks.acquire('build').then(release => { order.push(n); release(); }));
		release0();
		await Promise.all(holders);
		assert.deepStrictEqual(order, [1, 2, 3]);
	});

	test('Different build directories do not wait for each other', async () => {
		const locks = new BuildDirLocks();
		const a = await locks.acquire('a');
		const b = await locks.acquire('b');
		a();
		b();
	});

	test('Without a build directory nothing is waited for', async () => {
		const locks = new BuildDirLocks();
		const first = await locks.acquire(undefined);
		const second = await locks.acquire(undefined);
		first();
		second();
	});

	test('Releasing twice does not release the next holder', async () => {
		const locks = new BuildDirLocks();
		const first = await locks.acquire('build');
		let secondHeld = false;
		let thirdHeld = false;
		const second = locks.acquire('build').then(release => { secondHeld = true; return release; });
		const third = locks.acquire('build').then(release => { thirdHeld = true; return release; });
		first();
		first();
		const releaseSecond = await second;
		await settle();
		assert.ok(secondHeld);
		assert.ok(!thirdHeld);
		releaseSecond();
		(await third)();
	});
});