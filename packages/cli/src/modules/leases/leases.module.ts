import type { ModuleInterface } from '@n8n/decorators';
import { BackendModule } from '@n8n/decorators';
import { Container } from '@n8n/di';

@BackendModule({ name: 'leases', instanceTypes: ['main'] })
export class LeasesModule implements ModuleInterface {
	async init(): Promise<void> {
		const { DurableLeaseService } = await import('@/leases/durable-lease.service.js');
		// Builds the service at startup, so invalid lease timings stop n8n before any kind registers.
		Container.get(DurableLeaseService);
	}
}
