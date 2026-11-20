import { Logger } from '@n8n/backend-common';
import { LeasesConfig } from '@n8n/config';
import { LeaseKindRepository, LeaseSessionRepository } from '@n8n/db';
import type { ModuleInterface } from '@n8n/decorators';
import { BackendModule, OnShutdown } from '@n8n/decorators';
import { Container } from '@n8n/di';
import { randomUUID } from 'node:crypto';
import { InstanceSettings } from 'n8n-core';

@BackendModule({ name: 'leases', instanceTypes: ['main'] })
export class LeasesModule implements ModuleInterface {
	private provider?: { stop(): Promise<void> };

	async init(): Promise<void> {
		const config = Container.get(LeasesConfig);
		const { assertLeaseTimings } = await import('./lease-timings.js');
		assertLeaseTimings(config, 'N8N_LEASES_*');

		const { DatabaseLeaseProvider } = await import('./database-lease-provider.js');
		const { systemClock } = await import('./kind-session.js');
		const { DurableLeaseService } = await import('@/services/durable-lease.service.js');

		const provider = new DatabaseLeaseProvider({
			config,
			kinds: Container.get(LeaseKindRepository),
			sessions: Container.get(LeaseSessionRepository),
			hostId: Container.get(InstanceSettings).hostId,
			bootId: randomUUID(),
			clock: systemClock,
			logger: Container.get(Logger),
		});
		this.provider = provider;
		Container.get(DurableLeaseService).registerProvider(provider);
	}

	// Can run twice, as a hook and as the module shutdown; stop() is idempotent.
	@OnShutdown()
	async shutdown(): Promise<void> {
		await this.provider?.stop();
	}
}
