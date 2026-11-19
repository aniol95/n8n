import type { Logger } from '@n8n/backend-common';
import type { LeaseKindRepository, LeaseSessionRepository, NewLeaseSession } from '@n8n/db';
import { mock } from 'vitest-mock-extended';

import type { SessionClock } from '../kind-session';
import { KindSession } from '../kind-session';

describe('KindSession', () => {
	const START_WALL_MS = 1_800_000_000_000;
	const LEASE_SECONDS = 20;
	const RENEW_SECONDS = 5;
	const MARGIN_SECONDS = 5;
	const DEADLINE_MS = (LEASE_SECONDS - MARGIN_SECONDS) * 1000;

	let now: { mono: number; wall: number };
	let clock: SessionClock;
	let kinds: ReturnType<typeof mock<LeaseKindRepository>>;
	let sessions: ReturnType<typeof mock<LeaseSessionRepository>>;
	let session: KindSession;
	let logger: ReturnType<typeof mock<Logger>>;

	const insertedSessions = () =>
		sessions.insertSession.mock.calls.map(([inserted]: [NewLeaseSession, unknown]) => inserted);

	const setClock = (elapsedMs: number) => {
		now = { mono: elapsedMs, wall: START_WALL_MS + elapsedMs };
	};

	beforeEach(() => {
		vi.useFakeTimers();
		now = { mono: 0, wall: START_WALL_MS };
		clock = { monotonicMs: () => now.mono, wallMs: () => now.wall };
		kinds = mock<LeaseKindRepository>();
		kinds.insertIfMissing.mockResolvedValue();
		sessions = mock<LeaseSessionRepository>();
		sessions.insertSession.mockResolvedValue();
		sessions.renewLive.mockResolvedValue(true);
		sessions.deleteSession.mockResolvedValue();
		logger = mock<Logger>();
		session = new KindSession({
			kind: 'test-kind',
			leaseSeconds: LEASE_SECONDS,
			renewSeconds: RENEW_SECONDS,
			marginSeconds: MARGIN_SECONDS,
			hostId: 'host-1',
			bootId: 'boot-1',
			kinds,
			sessions,
			clock,
			logger,
		});
	});

	afterEach(async () => {
		await session.stop().catch(() => {});
		vi.restoreAllMocks();
		vi.clearAllTimers();
		vi.useRealTimers();
	});

	it('loses the session and deletes its row when the monotonic clock passes the deadline', async () => {
		await session.start();
		const [first] = insertedSessions();

		now.mono += DEADLINE_MS + 1;
		await vi.advanceTimersByTimeAsync(100);

		expect(session.sessionId).toBeUndefined();
		expect(sessions.deleteSession).toHaveBeenCalledWith(first.id, expect.anything());
	});

	it('loses the session and deletes its row when the wall clock passes the deadline', async () => {
		await session.start();
		const [first] = insertedSessions();

		now.wall += DEADLINE_MS + 1;
		await vi.advanceTimersByTimeAsync(100);

		expect(session.sessionId).toBeUndefined();
		expect(sessions.deleteSession).toHaveBeenCalledWith(first.id, expect.anything());
	});

	it('inserts a session with a new id on the next beat after a loss', async () => {
		await session.start();
		const [first] = insertedSessions();
		now.mono += DEADLINE_MS + 1;
		await vi.advanceTimersByTimeAsync(100);

		await vi.advanceTimersByTimeAsync(RENEW_SECONDS * 1000 * 1.1);

		const [, second] = insertedSessions();
		expect(second.id).not.toBe(first.id);
		expect(session.sessionId).toBe(second.id);
	});

	it('inserts a session on the next beat when the first insert fails', async () => {
		vi.spyOn(Math, 'random').mockReturnValue(0.5);
		sessions.insertSession.mockRejectedValueOnce(new Error('database unavailable'));

		await expect(session.start()).rejects.toThrow('database unavailable');
		expect(session.sessionId).toBeUndefined();

		await vi.advanceTimersByTimeAsync(RENEW_SECONDS * 1000);

		const [first, second] = insertedSessions();
		expect(sessions.insertSession).toHaveBeenCalledTimes(2);
		expect(second.id).not.toBe(first.id);
		expect(session.sessionId).toBe(second.id);
	});

	it.each([
		{ random: 0, delayMs: RENEW_SECONDS * 1000 * 0.9 },
		{ random: 1, delayMs: RENEW_SECONDS * 1000 * 1.1 },
	])(
		'renews once per beat after $delayMs ms when the jitter source returns $random',
		async ({ random, delayMs }) => {
			vi.spyOn(Math, 'random').mockReturnValue(random);
			await session.start();
			const [first] = insertedSessions();

			await vi.advanceTimersByTimeAsync(delayMs - 1);
			expect(sessions.renewLive).not.toHaveBeenCalled();

			await vi.advanceTimersByTimeAsync(1);
			expect(sessions.renewLive).toHaveBeenCalledTimes(1);
			expect(sessions.renewLive).toHaveBeenCalledWith(first.id, LEASE_SECONDS, expect.anything());

			await vi.advanceTimersByTimeAsync(delayMs);
			expect(sessions.renewLive).toHaveBeenCalledTimes(2);
		},
	);

	it('loses the session and deletes its row when a renewal finds it expired', async () => {
		sessions.renewLive.mockResolvedValue(false);
		await session.start();
		const [first] = insertedSessions();

		await vi.advanceTimersByTimeAsync(RENEW_SECONDS * 1000 * 1.1);

		expect(session.sessionId).toBeUndefined();
		expect(sessions.deleteSession).toHaveBeenCalledWith(first.id, expect.anything());
	});

	it('keeps the session and renews again when a renewal fails with a database error', async () => {
		vi.spyOn(Math, 'random').mockReturnValue(0.5);
		sessions.renewLive.mockRejectedValueOnce(new Error('database unavailable'));
		await session.start();
		const [first] = insertedSessions();

		await vi.advanceTimersByTimeAsync(RENEW_SECONDS * 1000);
		expect(session.sessionId).toBe(first.id);
		expect(sessions.deleteSession).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(RENEW_SECONDS * 1000);
		expect(sessions.renewLive).toHaveBeenCalledTimes(2);
		expect(session.sessionId).toBe(first.id);
	});

	it('moves the deadline forward when a renewal succeeds', async () => {
		vi.spyOn(Math, 'random').mockReturnValue(0.5);
		await session.start();
		const [first] = insertedSessions();

		now.mono = 10_000;
		await vi.advanceTimersByTimeAsync(RENEW_SECONDS * 1000);
		expect(sessions.renewLive).toHaveBeenCalledTimes(1);

		now.mono = DEADLINE_MS + 1_000;
		await vi.advanceTimersByTimeAsync(100);

		expect(session.sessionId).toBe(first.id);
	});

	it('measures the deadline of a new session from the clock before the insert was sent', async () => {
		sessions.insertSession.mockImplementationOnce(async () => {
			setClock(4_000);
		});
		await session.start();
		const [first] = insertedSessions();

		setClock(DEADLINE_MS + 1);
		await vi.advanceTimersByTimeAsync(100);

		expect(session.sessionId).toBeUndefined();
		expect(sessions.deleteSession).toHaveBeenCalledWith(first.id, expect.anything());
	});

	it('measures a renewed deadline from the clock before the renewal was sent', async () => {
		vi.spyOn(Math, 'random').mockReturnValue(0.5);
		sessions.renewLive.mockImplementationOnce(async () => {
			setClock(14_000);
			return true;
		});
		await session.start();
		const [first] = insertedSessions();

		setClock(10_000);
		await vi.advanceTimersByTimeAsync(RENEW_SECONDS * 1000);
		expect(sessions.renewLive).toHaveBeenCalledTimes(1);
		expect(session.sessionId).toBe(first.id);

		setClock(10_000 + DEADLINE_MS + 1);
		await vi.advanceTimersByTimeAsync(100);

		expect(session.sessionId).toBeUndefined();
		expect(sessions.deleteSession).toHaveBeenCalledWith(first.id, expect.anything());
	});

	it('deletes the row and keeps no session when stopped during the first insert', async () => {
		let finishInsert: () => void = () => {};
		sessions.insertSession.mockImplementationOnce(
			async () =>
				await new Promise<void>((resolve) => {
					finishInsert = resolve;
				}),
		);
		const starting = session.start();
		await vi.advanceTimersByTimeAsync(0);

		const stopping = session.stop();
		finishInsert();
		await Promise.all([starting, stopping]);

		const [first] = insertedSessions();
		expect(session.sessionId).toBeUndefined();
		expect(sessions.deleteSession).toHaveBeenCalledWith(first.id, expect.anything());
	});

	it('keeps a newer session when a renewal of a lost session finds it expired', async () => {
		vi.spyOn(Math, 'random').mockReturnValue(0.5);
		let finishRenewal: (renewed: boolean) => void = () => {};
		sessions.renewLive.mockImplementationOnce(
			async () =>
				await new Promise<boolean>((resolve) => {
					finishRenewal = resolve;
				}),
		);
		await session.start();
		await vi.advanceTimersByTimeAsync(RENEW_SECONDS * 1000);
		now.mono += DEADLINE_MS + 1;
		await vi.advanceTimersByTimeAsync(100);
		expect(session.sessionId).toBeUndefined();
		await session.ensureSession();
		const [, second] = insertedSessions();

		finishRenewal(false);
		await vi.advanceTimersByTimeAsync(0);

		expect(session.sessionId).toBe(second.id);
		expect(sessions.deleteSession).not.toHaveBeenCalledWith(second.id, expect.anything());
	});

	it('deletes the old row and keeps the newer session when a renewal of a lost session succeeds', async () => {
		vi.spyOn(Math, 'random').mockReturnValue(0.5);
		let finishRenewal: (renewed: boolean) => void = () => {};
		sessions.renewLive.mockImplementationOnce(
			async () =>
				await new Promise<boolean>((resolve) => {
					finishRenewal = resolve;
				}),
		);
		await session.start();
		const [first] = insertedSessions();
		await vi.advanceTimersByTimeAsync(RENEW_SECONDS * 1000);
		now.mono += DEADLINE_MS + 1;
		await vi.advanceTimersByTimeAsync(100);
		await session.ensureSession();
		const [, second] = insertedSessions();
		sessions.deleteSession.mockClear();

		finishRenewal(true);
		await vi.advanceTimersByTimeAsync(0);

		expect(session.sessionId).toBe(second.id);
		expect(sessions.deleteSession).toHaveBeenCalledTimes(1);
		expect(sessions.deleteSession).toHaveBeenCalledWith(first.id, expect.anything());
	});

	it('inserts a new session on the next beat and stops when a renewal never finishes', async () => {
		vi.spyOn(Math, 'random').mockReturnValue(0.5);
		sessions.renewLive.mockImplementation(async () => await new Promise<boolean>(() => {}));
		await session.start();
		const [first] = insertedSessions();
		await vi.advanceTimersByTimeAsync(RENEW_SECONDS * 1000);
		expect(sessions.renewLive).toHaveBeenCalledTimes(1);

		now.mono += DEADLINE_MS + 1;
		await vi.advanceTimersByTimeAsync(100);
		expect(session.sessionId).toBeUndefined();
		expect(sessions.deleteSession).toHaveBeenCalledWith(first.id, expect.anything());

		await vi.advanceTimersByTimeAsync(RENEW_SECONDS * 1000);

		const [, second] = insertedSessions();
		expect(second.id).not.toBe(first.id);
		expect(session.sessionId).toBe(second.id);
		await expect(session.stop()).resolves.toBeUndefined();
	});

	it('clears its timers and deletes its session row when stopped', async () => {
		await session.start();
		const [first] = insertedSessions();

		await session.stop();

		expect(vi.getTimerCount()).toBe(0);
		expect(sessions.deleteSession).toHaveBeenCalledWith(first.id, expect.anything());
	});

	it('waits for the delete of a lost session row when stopped', async () => {
		let finishDelete: () => void = () => {};
		sessions.deleteSession.mockImplementationOnce(
			async () =>
				await new Promise<void>((resolve) => {
					finishDelete = resolve;
				}),
		);
		await session.start();
		now.mono += DEADLINE_MS + 1;
		await vi.advanceTimersByTimeAsync(100);
		expect(session.sessionId).toBeUndefined();

		let stopped = false;
		const stopping = session.stop().then(() => {
			stopped = true;
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(stopped).toBe(false);

		finishDelete();
		await stopping;
		expect(stopped).toBe(true);
	});

	it('logs a failed delete of its session row and resolves when stopped', async () => {
		await session.start();
		sessions.deleteSession.mockRejectedValueOnce(new Error('database unavailable'));

		await expect(session.stop()).resolves.toBeUndefined();

		expect(logger.warn).toHaveBeenCalledWith(
			'Failed to delete lease session',
			expect.objectContaining({ kind: 'test-kind' }),
		);
	});
});
