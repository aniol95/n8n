import type { Logger } from '@n8n/backend-common';
import type { LeasesConfig } from '@n8n/config';
import type { LeaseKindRepository, LeaseSessionRepository, NewLeaseSession } from '@n8n/db';
import { UnexpectedError, UserError } from '@n8n/errors';
import type { LeaseKindOptions } from '@n8n/leases';
import { mock } from 'vitest-mock-extended';

import { DatabaseLeaseProvider } from '../database-lease-provider';
import type { SessionClock } from '../kind-session';

describe('DatabaseLeaseProvider', () => {
	const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
	const config = mock<LeasesConfig>({ leaseSeconds: 20, renewSeconds: 5, marginSeconds: 5 });
	const options: LeaseKindOptions = { startTimeoutSeconds: 60, maxFailedStarts: 5 };
	const hold = async () => {};

	let kinds: ReturnType<typeof mock<LeaseKindRepository>>;
	let sessions: ReturnType<typeof mock<LeaseSessionRepository>>;
	let provider: DatabaseLeaseProvider;

	const insertedSessions = () =>
		sessions.insertSession.mock.calls.map(([inserted]: [NewLeaseSession, unknown]) => inserted);

	beforeEach(() => {
		vi.useFakeTimers();
		const clock: SessionClock = { monotonicMs: () => 0, wallMs: () => 1_800_000_000_000 };
		kinds = mock<LeaseKindRepository>();
		kinds.insertIfMissing.mockResolvedValue();
		sessions = mock<LeaseSessionRepository>();
		sessions.insertSession.mockResolvedValue();
		sessions.renewLive.mockResolvedValue(true);
		sessions.deleteSession.mockResolvedValue();
		provider = new DatabaseLeaseProvider({
			config,
			kinds,
			sessions,
			hostId: 'host-1',
			bootId: 'boot-1',
			clock,
			logger: mock<Logger>(),
		});
	});

	afterEach(async () => {
		await provider.stop().catch(() => {});
		vi.restoreAllMocks();
		vi.clearAllTimers();
		vi.useRealTimers();
	});

	it.each([7, 19, 20.5])(
		'rejects a kind whose lease length of %s seconds breaks a timing rule',
		async (leaseSeconds) => {
			await expect(
				provider.registerHolder('test-kind', { ...options, leaseSeconds }, hold),
			).rejects.toThrow(UserError);
		},
	);

	it('rejects the registration when the first session insert fails, and inserts on the next beat', async () => {
		vi.spyOn(Math, 'random').mockReturnValue(1);
		sessions.insertSession.mockRejectedValueOnce(new Error('database unavailable'));

		await expect(provider.registerHolder('test-kind', options, hold)).rejects.toThrow(
			'database unavailable',
		);
		await vi.advanceTimersByTimeAsync(5 * 1000 * 1.1);

		expect(sessions.insertSession).toHaveBeenCalledTimes(2);
	});

	it('keeps one session with its inserted lease length when a failed registration is retried with another length', async () => {
		vi.spyOn(Math, 'random').mockReturnValue(0.5);
		sessions.insertSession.mockRejectedValueOnce(new Error('database unavailable'));
		await expect(provider.registerHolder('test-kind', options, hold)).rejects.toThrow(
			'database unavailable',
		);
		await vi.advanceTimersByTimeAsync(5 * 1000);
		const [, inserted] = insertedSessions();

		await expect(
			provider.registerHolder('test-kind', { ...options, leaseSeconds: 30 }, hold),
		).resolves.toBeUndefined();
		await vi.advanceTimersByTimeAsync(2 * 5 * 1000);

		expect(sessions.insertSession).toHaveBeenCalledTimes(2);
		expect(inserted.leaseDurationSeconds).toBe(20);
		expect(sessions.renewLive).toHaveBeenCalledTimes(2);
		for (const [id, leaseSeconds] of sessions.renewLive.mock.calls) {
			expect(id).toBe(inserted.id);
			expect(leaseSeconds).toBe(20);
		}
	});

	it('rejects sync with an unexpected error', async () => {
		await expect(provider.sync('test-kind')).rejects.toThrow(UnexpectedError);
	});

	it('rejects status with an unexpected error', async () => {
		await expect(provider.status('test-kind', ['a'])).rejects.toThrow(UnexpectedError);
	});

	it('inserts each session with a new id, the kind, the host, the boot and the lease length', async () => {
		await provider.registerHolder('kind-a', { ...options, leaseSeconds: 30 }, hold);
		await provider.registerHolder('kind-b', options, hold);

		const [first, second] = insertedSessions();
		expect(first).toEqual({
			id: expect.stringMatching(UUID_PATTERN),
			leaseKind: 'kind-a',
			hostId: 'host-1',
			bootId: 'boot-1',
			leaseDurationSeconds: 30,
		});
		expect(second).toEqual({
			id: expect.stringMatching(UUID_PATTERN),
			leaseKind: 'kind-b',
			hostId: 'host-1',
			bootId: 'boot-1',
			leaseDurationSeconds: 20,
		});
		expect(second.id).not.toBe(first.id);
	});
});
