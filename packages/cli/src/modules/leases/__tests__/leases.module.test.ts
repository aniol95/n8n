import { mockInstance } from '@n8n/backend-test-utils';
import { Container } from '@n8n/di';

import { DurableLeaseService } from '@/leases/durable-lease.service';

import { LeasesModule } from '../leases.module';

describe('LeasesModule', () => {
	beforeEach(() => {
		Container.reset();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('builds the lease service at startup', async () => {
		const get = vi.spyOn(Container, 'get');
		mockInstance(DurableLeaseService);

		await new LeasesModule().init();

		expect(get).toHaveBeenCalledWith(DurableLeaseService);
	});
});
