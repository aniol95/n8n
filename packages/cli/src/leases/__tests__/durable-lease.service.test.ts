import { mockInstance } from '@n8n/backend-test-utils';
import { Logger, ModuleRegistry } from '@n8n/backend-common';
import type { ModuleName } from '@n8n/backend-common';
import { LeasesConfig } from '@n8n/config';
import type { NewLeaseSession } from '@n8n/db';
import { LeaseKindRepository, LeaseSessionRepository } from '@n8n/db';
import { Container } from '@n8n/di';
import { UnexpectedError, UserError } from '@n8n/errors';
import type { LeaseKind } from '@n8n/leases';
import type { InstanceType } from '@n8n/constants';
import { InstanceSettings } from 'n8n-core';

import type { LeaseTransaction } from '../durable-lease.service';
import { DurableLeaseService } from '../durable-lease.service';

describe('DurableLeaseService', () => {
	const validTimings = { leaseSeconds: 20, renewSeconds: 5, marginSeconds: 5 };
	const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

	const kindNamed = (name: string): LeaseKind<LeaseTransaction> => ({
		name,
		handler: { hold: vi.fn() },
		source: { listDesired: vi.fn(), pageDesired: vi.fn() },
	});

	let logger: ReturnType<typeof mockInstance<Logger>>;
	let sessions: ReturnType<typeof mockInstance<LeaseSessionRepository>>;

	const setUp = ({
		eligibleModules = ['leases'],
		instanceType = 'main',
		timings = {},
	}: {
		eligibleModules?: ModuleName[];
		instanceType?: InstanceType;
		timings?: Partial<typeof validTimings>;
	} = {}) => {
		mockInstance(ModuleRegistry, { eligibleModules });
		mockInstance(InstanceSettings, { hostId: 'host-1', instanceType });
		mockInstance(LeasesConfig, { ...validTimings, ...timings });
		return () => Container.get(DurableLeaseService);
	};

	const insertedSessions = () =>
		sessions.insertSession.mock.calls.map(([inserted]: [NewLeaseSession, unknown]) => inserted);

	beforeEach(() => {
		vi.useFakeTimers();
		Container.reset();
		logger = mockInstance(Logger);
		const kinds = mockInstance(LeaseKindRepository);
		kinds.insertIfMissing.mockResolvedValue();
		sessions = mockInstance(LeaseSessionRepository);
		sessions.insertSession.mockResolvedValue();
		sessions.renewLive.mockResolvedValue(true);
		sessions.deleteSession.mockResolvedValue();
	});

	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
	});

	describe.each([
		{ state: 'the leases module is not enabled', eligibleModules: [], instanceType: 'main' },
		{ state: 'the instance is a worker', eligibleModules: ['leases'], instanceType: 'worker' },
	] as const)('when $state', ({ eligibleModules, instanceType }) => {
		let service: DurableLeaseService;

		beforeEach(() => {
			service = setUp({ eligibleModules: [...eligibleModules], instanceType })();
		});

		it('is inactive', () => {
			expect(service.isActive()).toBe(false);
		});

		it('logs at debug and resolves for registration, changes and sync', async () => {
			await expect(service.registerKind(kindNamed('kind-a'))).resolves.toBeUndefined();
			await expect(service.changed('kind-a', ['a'])).resolves.toBeUndefined();
			await expect(service.syncAll()).resolves.toBeUndefined();

			expect(logger.debug).toHaveBeenCalledTimes(3);
			expect(sessions.insertSession).not.toHaveBeenCalled();
		});

		it('rejects a status request with an unexpected error', async () => {
			await expect(service.status('kind-a', ['a'])).rejects.toThrow(UnexpectedError);
		});

		it('ignores invalid lease timings', () => {
			expect(
				setUp({
					eligibleModules: [...eligibleModules],
					instanceType,
					timings: { leaseSeconds: 7 },
				}),
			).not.toThrow();
		});
	});

	describe('when the leases module is enabled on a main instance', () => {
		it('is active', () => {
			expect(setUp()().isActive()).toBe(true);
		});

		it('inserts each session with the instance host and one boot id for the process', async () => {
			const service = setUp()();

			await service.registerKind(kindNamed('kind-a'));
			await service.registerKind(kindNamed('kind-b'));
			await service.stop();

			const [first, second] = insertedSessions();
			expect(first.hostId).toBe('host-1');
			expect(second.hostId).toBe('host-1');
			expect(first.bootId).toMatch(UUID_PATTERN);
			expect(second.bootId).toBe(first.bootId);
		});

		it('deletes the session row of each kind on stop', async () => {
			const service = setUp()();
			await service.registerKind(kindNamed('kind-a'));
			await service.registerKind(kindNamed('kind-b'));
			const insertedIds = insertedSessions().map((inserted) => inserted.id);

			await service.stop();

			expect(insertedIds).toHaveLength(2);
			for (const id of insertedIds) {
				expect(sessions.deleteSession).toHaveBeenCalledWith(id, expect.anything());
			}
		});

		it.each([
			{
				rule: 'lease shorter than 8 seconds',
				timings: { leaseSeconds: 7, renewSeconds: 1, marginSeconds: 1 },
			},
			{ rule: 'margin shorter than 1 second', timings: { marginSeconds: 0 } },
			{ rule: 'renewal shorter than 1 second', timings: { renewSeconds: 0 } },
			{ rule: 'renewal longer than a third of lease minus margin', timings: { renewSeconds: 6 } },
			{ rule: 'non-integer lease', timings: { leaseSeconds: 20.5 } },
			{ rule: 'non-integer renewal', timings: { renewSeconds: 4.5 } },
			{ rule: 'non-integer margin', timings: { marginSeconds: 5.5, renewSeconds: 4 } },
		])('refuses to build with a $rule', ({ timings }) => {
			expect(setUp({ timings })).toThrow(UserError);
		});
	});
});
