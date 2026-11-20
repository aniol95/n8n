import { mockInstance } from '@n8n/backend-test-utils';
import { Logger } from '@n8n/backend-common';
import { LeasesConfig } from '@n8n/config';
import type { NewLeaseSession } from '@n8n/db';
import { LeaseKindRepository, LeaseSessionRepository } from '@n8n/db';
import { Container } from '@n8n/di';
import { UserError } from '@n8n/errors';
import { InstanceSettings } from 'n8n-core';

import { DurableLeaseService } from '@/services/durable-lease.service';

import { DatabaseLeaseProvider } from '../database-lease-provider';
import { LeasesModule } from '../leases.module';

describe('LeasesModule', () => {
	const validTimings = { leaseSeconds: 20, renewSeconds: 5, marginSeconds: 5 };

	let durableLeaseService: ReturnType<typeof mockInstance<DurableLeaseService>>;
	let sessions: ReturnType<typeof mockInstance<LeaseSessionRepository>>;

	const setTimings = (timings: Partial<typeof validTimings>) =>
		mockInstance(LeasesConfig, { ...validTimings, ...timings });

	beforeEach(() => {
		vi.useFakeTimers();
		Container.reset();
		setTimings({});
		mockInstance(Logger);
		mockInstance(InstanceSettings, { hostId: 'host-1' });
		const kinds = mockInstance(LeaseKindRepository);
		kinds.insertIfMissing.mockResolvedValue();
		sessions = mockInstance(LeaseSessionRepository);
		sessions.insertSession.mockResolvedValue();
		sessions.renewLive.mockResolvedValue(true);
		sessions.deleteSession.mockResolvedValue();
		durableLeaseService = mockInstance(DurableLeaseService);
	});

	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
	});

	it('registers the database provider and does not sync', async () => {
		await new LeasesModule().init();

		expect(durableLeaseService.registerProvider).toHaveBeenCalledWith(
			expect.any(DatabaseLeaseProvider),
		);
		expect(durableLeaseService.syncAll).not.toHaveBeenCalled();
	});

	it('inserts each session with the instance host and one boot id for the process', async () => {
		await new LeasesModule().init();
		const [provider] = durableLeaseService.registerProvider.mock.calls[0] as [
			DatabaseLeaseProvider,
		];
		const options = { startTimeoutSeconds: 60, maxFailedStarts: 5 };
		await provider.registerHolder('kind-a', options, async () => {});
		await provider.registerHolder('kind-b', options, async () => {});
		await provider.stop();

		const [first, second] = sessions.insertSession.mock.calls.map(
			([inserted]: [NewLeaseSession, unknown]) => inserted,
		);
		expect(first.hostId).toBe('host-1');
		expect(second.hostId).toBe('host-1');
		expect(first.bootId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
		expect(second.bootId).toBe(first.bootId);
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
	])('refuses to start with a $rule', async ({ timings }) => {
		setTimings(timings);

		await expect(new LeasesModule().init()).rejects.toThrow(UserError);
		expect(durableLeaseService.registerProvider).not.toHaveBeenCalled();
	});

	it('stops the provider on shutdown, which deletes the session row of each kind', async () => {
		const module = new LeasesModule();
		await module.init();
		const [provider] = durableLeaseService.registerProvider.mock.calls[0] as [
			DatabaseLeaseProvider,
		];
		const options = { startTimeoutSeconds: 60, maxFailedStarts: 5 };
		await provider.registerHolder('kind-a', options, async () => {});
		await provider.registerHolder('kind-b', options, async () => {});
		const insertedIds = sessions.insertSession.mock.calls.map(
			([inserted]: [NewLeaseSession, unknown]) => inserted.id,
		);

		await module.shutdown();

		expect(insertedIds).toHaveLength(2);
		for (const id of insertedIds) {
			expect(sessions.deleteSession).toHaveBeenCalledWith(id, expect.anything());
		}
	});
});
