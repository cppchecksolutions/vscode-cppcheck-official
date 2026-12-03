import * as assert from 'assert';
import { AnalysisScheduler } from '../util/analysisScheduler';

suite('AnalysisScheduler', () => {
	// Lets the scheduler start whatever it can start
	const settle = () => new Promise(resolve => setImmediate(resolve));

	function controlledJob(log: string[], name: string) {
		let finish!: () => void;
		let fail!: (error: Error) => void;
		const gate = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
		return {
			job: async () => { log.push(`start ${name}`); await gate; log.push(`end ${name}`); },
			finish,
			fail,
		};
	}

	test('Different keys run in parallel up to the limit', async () => {
		const log: string[] = [];
		const scheduler = new AnalysisScheduler(2);
		const [a, b, c] = ['a', 'b', 'c'].map(name => controlledJob(log, name));
		const pending = [scheduler.run('a', a.job), scheduler.run('b', b.job), scheduler.run('c', c.job)];
		await settle();
		assert.deepStrictEqual(log, ['start a', 'start b']);

		a.finish();
		await settle();
		assert.deepStrictEqual(log, ['start a', 'start b', 'end a', 'start c']);

		b.finish();
		c.finish();
		await Promise.all(pending);
	});

	test('The same key never runs twice at once', async () => {
		const log: string[] = [];
		const scheduler = new AnalysisScheduler(4);
		const first = controlledJob(log, 'first');
		const second = controlledJob(log, 'second');
		const pending = [scheduler.run('file', first.job), scheduler.run('file', second.job)];
		await settle();
		assert.deepStrictEqual(log, ['start first']);

		first.finish();
		await settle();
		assert.deepStrictEqual(log, ['start first', 'end first', 'start second']);
		second.finish();
		await Promise.all(pending);
	});

	test('Requests for a busy key are coalesced and the newest one wins', async () => {
		const log: string[] = [];
		const scheduler = new AnalysisScheduler(2);
		const first = controlledJob(log, 'first');
		const second = controlledJob(log, 'second');
		const third = controlledJob(log, 'third');
		const p1 = scheduler.run('file', first.job);
		await settle();
		const p2 = scheduler.run('file', second.job);
		const p3 = scheduler.run('file', third.job);
		assert.strictEqual(p2, p3, 'callers of coalesced requests share the result');

		first.finish();
		await settle();
		assert.deepStrictEqual(log, ['start first', 'end first', 'start third']);
		third.finish();
		await Promise.all([p1, p2, p3]);
		assert.ok(!log.includes('start second'));
	});

	test('A slow job does not hold up other keys', async () => {
		const log: string[] = [];
		const scheduler = new AnalysisScheduler(2);
		const slow = controlledJob(log, 'slow');
		const quick = controlledJob(log, 'quick');
		const pSlow = scheduler.run('slow', slow.job);
		const pQuick = scheduler.run('quick', quick.job);
		quick.finish();
		await pQuick;
		assert.ok(!log.includes('end slow'));
		slow.finish();
		await pSlow;
	});

	test('A failing job rejects its callers and frees its slot', async () => {
		const log: string[] = [];
		const scheduler = new AnalysisScheduler(1);
		const failing = controlledJob(log, 'failing');
		const next = controlledJob(log, 'next');
		const pFailing = scheduler.run('a', failing.job);
		const pNext = scheduler.run('b', next.job);
		await settle();
		failing.fail(new Error('boom'));
		await assert.rejects(pFailing, /boom/);
		await settle();
		assert.ok(log.includes('start next'));
		next.finish();
		await pNext;
	});

	test('A job that throws immediately also frees its slot', async () => {
		const scheduler = new AnalysisScheduler(1);
		await assert.rejects(scheduler.run('a', () => { throw new Error('sync'); }), /sync/);
		let ran = false;
		await scheduler.run('b', async () => { ran = true; });
		assert.ok(ran);
	});

	test('The file requested last goes first when all slots are busy', async () => {
		const log: string[] = [];
		const scheduler = new AnalysisScheduler(1);
		const running = controlledJob(log, 'running');
		const [a, b, c] = ['a', 'b', 'c'].map(name => controlledJob(log, name));
		const pending = [scheduler.run('x', running.job)];
		await settle();
		pending.push(scheduler.run('a', a.job), scheduler.run('b', b.job), scheduler.run('c', c.job));
		// Asking for a again moves it to the front
		scheduler.run('a', a.job);

		running.finish();
		for (const job of [a, c, b]) {
			await settle();
			job.finish();
		}
		await Promise.all(pending);
		assert.deepStrictEqual(log.filter(line => line.startsWith('start')), ['start running', 'start a', 'start c', 'start b']);
	});
});